import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { createApp } from "../src/app.ts"
import { migrate, openDb, type Db } from "../src/db.ts"
import { listAudit } from "../src/events.ts"
import { addGroupMember, createGroup, createMember, issueKey } from "../src/identity.ts"
import { writePolicy } from "../src/policy.ts"
import { OPENAI_RETENTION, retentionLabel } from "../src/provider-retention.ts"
import { createProvider, listProviders, updateProvider } from "../src/providers.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { labelProviderRetention } from "../src/retention-migrations.ts"
import { updateSettings } from "../src/settings.ts"
import { fakeNetwork, UPSTREAM } from "./helpers.ts"
import { get, items, platformSetup, type PlatformSetup } from "./platform-helpers.ts"

const PRE_ENFORCEMENT_SCHEMA_VERSION = 13
const KEPT = (model: string, label: string) => `${model} isn't available with zero data retention, because ${label} keeps requests. Ask your administrator.`

function captureStderr<T>(work: () => T) {
  const write = process.stderr.write.bind(process.stderr)
  let out = ""
  process.stderr.write = (chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  }
  try {
    return { result: work(), out }
  } finally {
    process.stderr.write = write
  }
}

function legacyDb(file: string) {
  const raw = new DatabaseSync(file)
  raw.exec("PRAGMA foreign_keys = ON")
  migrate(raw, PRE_ENFORCEMENT_SCHEMA_VERSION)
  return raw
}

function insertLegacyProvider(db: DatabaseSync, id: string, name: string, baseURL: string) {
  db.prepare("INSERT INTO providers (id, position, config, created_at, updated_at) VALUES (?, 0, ?, 1, 1)").run(id, JSON.stringify({ name, kind: "openai", baseURL, apiKey: "k", models: [] }))
}

function internalApp(db: Db) {
  const network = fakeNetwork()
  const app = createApp(db, { fetcher: network.fetcher, services: createServices(db) })
  const env = { incoming: { socket: { remoteAddress: "10.0.0.1" } } }
  const call = async (key: string, method: string, url: string, body?: unknown) => {
    const response = await app.request(url, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env)
    const text = await response.text()
    return { status: response.status, text, body: text ? JSON.parse(text) : null }
  }
  return { network, call }
}

test("the migration labels existing providers: loopback keeps nothing, OpenAI keeps 30 days, anything else is unknown", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "seyali-retention-"))
  const file = path.join(dir, "seyali-admin.db")
  const raw = legacyDb(file)
  insertLegacyProvider(raw, "prv_local", "ParaFrames", "http://127.0.0.1:8000/v1")
  insertLegacyProvider(raw, "prv_cyber", "ParaFrames Cyber", "http://localhost:8766/v1")
  insertLegacyProvider(raw, "prv_v6", "IPv6 local", "http://[::1]:9000/v1")
  insertLegacyProvider(raw, "prv_openai", "OpenAI", "https://api.openai.com/v1")
  insertLegacyProvider(raw, "prv_other", "Elsewhere", "https://models.example.com/v1")
  raw.close()
  const db = captureStderr(() => openDb(file)).result
  const byId = new Map(listProviders(db).map((provider) => [provider.id, provider.retention]))
  assert.deepEqual(byId.get("prv_local"), { kind: "none" })
  assert.deepEqual(byId.get("prv_cyber"), { kind: "none" })
  assert.deepEqual(byId.get("prv_v6"), { kind: "none" })
  assert.deepEqual(byId.get("prv_openai"), { kind: "provider", days: 30, note: "OpenAI keeps API requests for abuse monitoring" })
  assert.deepEqual(byId.get("prv_other"), { kind: "provider", days: null })
  const created = createProvider(db, { name: "New", kind: "openai", baseURL: "http://127.0.0.1:9100/v1" })
  assert.deepEqual(created.retention, { kind: "provider", days: null }, "a new provider starts at the safe default, whatever its address")
  db.close()

  const platformLike = new DatabaseSync(":memory:")
  platformLike.exec("CREATE TABLE providers (id TEXT PRIMARY KEY, position INTEGER, config TEXT, created_at INTEGER, updated_at INTEGER)")
  insertLegacyProvider(platformLike, "prv_platform_local", "Local", "http://127.0.0.1:8000/v1")
  insertLegacyProvider(platformLike, "prv_platform_openai", "OpenAI", "https://api.openai.com/v1")
  labelProviderRetention(platformLike)
  const configs = platformLike.prepare("SELECT id, config FROM providers ORDER BY id").all().map((row) => [String(row.id), JSON.parse(String(row.config)).retention])
  assert.deepEqual(configs, [
    ["prv_platform_local", { kind: "none" }],
    ["prv_platform_openai", { kind: "provider", days: 30, note: "OpenAI keeps API requests for abuse monitoring" }],
  ])
  platformLike.close()
  assert.equal(retentionLabel(OPENAI_RETENTION), "Kept by the model provider for up to 30 days")
  assert.equal(retentionLabel({ kind: "none" }), "Not kept")
  rmSync(dir, { recursive: true, force: true })
})

test("the internal organization's ZDR groups keep OpenAI models through an audited exception the owner can remove, and it stays removed after a restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "seyali-retention-"))
  const file = path.join(dir, "seyali-admin.db")
  const raw = legacyDb(file)
  updateSettings(raw, { domains: ["paraframes.example"] })
  createProvider(raw, { name: "OpenAI", kind: "openai", baseURL: UPSTREAM, apiKey: "k" })
  const owner = createMember(raw, { email: "owner@paraframes.example", role: "owner" }, [])
  const admin = createMember(raw, { email: "admin@paraframes.example", role: "admin" }, [])
  const analyst = createMember(raw, { email: "analyst@paraframes.example" }, [])
  const cyber = createGroup(raw, { name: "Cybersecurity" })
  const other = createGroup(raw, { name: "Everyone else" })
  addGroupMember(raw, cyber.id, analyst.id)
  writePolicy(raw, "retention", { type: "group", id: cyber.id }, { zeroDataRetention: true })
  writePolicy(raw, "retention", { type: "group", id: other.id }, { transcriptDays: 60 })
  const ownerKey = issueKey(raw, { memberId: owner.id, kind: "admin", name: "owner" }).secret
  const adminKey = issueKey(raw, { memberId: admin.id, kind: "admin", name: "admin" }).secret
  const analystKey = issueKey(raw, { memberId: analyst.id, kind: "personal", name: "cli" }).secret
  raw.close()

  const opened = captureStderr(() => openDb(file))
  const db = opened.result
  assert.match(opened.out, /allowed models that keep data for: Cybersecurity \(grp_/, "the start-up log names the group")
  assert.ok(!opened.out.includes("Everyone else"))
  updateProvider(db, listProviders(db)[0]?.id ?? "", { retention: OPENAI_RETENTION })
  const granted = listAudit(db).filter((entry) => entry.action === "zdr.exception_granted")
  assert.equal(granted.length, 1)
  assert.deepEqual(granted[0]?.detail, { via: "migration", organization: false, groupIds: [cyber.id] })

  const first = internalApp(db)
  const ask = (key: string) => first.call(key, "POST", "/v1/chat/completions", { model: "gpt-5", messages: [{ role: "user", content: "triage this alert" }] })
  assert.equal((await ask(analystKey)).status, 200, "the cybersecurity group keeps its OpenAI model")
  const listed = await first.call(analystKey, "GET", "/v1/models")
  assert.deepEqual(get(items(listed.body, "data").find((model) => get(model, "id") === "gpt-5"), "retention"), { kind: "provider", days: 30, label: "Kept by the model provider for up to 30 days" })
  assert.equal((await first.call(analystKey, "GET", "/v1/chat/completions")).status, 404)

  const policy = await first.call(ownerKey, "GET", `/api/v1/groups/${cyber.id}/policies/retention`)
  assert.equal(get(policy.body, "group", "allowRetainingModels"), true)
  const byAdmin = await first.call(adminKey, "PUT", `/api/v1/groups/${cyber.id}/policies/retention`, { zeroDataRetention: true, allowRetainingModels: false })
  assert.equal(byAdmin.status, 403, "only owners change the exception")
  const removed = await first.call(ownerKey, "PUT", `/api/v1/groups/${cyber.id}/policies/retention`, { zeroDataRetention: true, allowRetainingModels: false })
  assert.equal(removed.status, 200, removed.text)
  assert.ok(listAudit(db).some((entry) => entry.action === "zdr.exception_removed" && entry.target === cyber.id && entry.actor === owner.email))
  const refused = await ask(analystKey)
  assert.equal(refused.status, 403)
  assert.equal(get(refused.body, "error", "message"), KEPT("gpt-5", "OpenAI"))
  assert.equal(get(refused.body, "error", "code"), "zero_retention_required")
  assert.ok(!items((await first.call(analystKey, "GET", "/v1/models")).body, "data").some((model) => get(model, "id") === "gpt-5"), "the engines are not offered it")
  db.close()

  const again = captureStderr(() => openDb(file))
  assert.equal(again.out, "", "a later start grants nothing")
  const second = internalApp(again.result)
  const stillRefused = await second.call(analystKey, "POST", "/v1/chat/completions", { model: "gpt-5", messages: [{ role: "user", content: "again" }] })
  assert.equal(stillRefused.status, 403, "the owner's removal survives a restart")
  assert.equal(listAudit(again.result).filter((entry) => entry.action === "zdr.exception_granted").length, 1)
  again.result.close()
  rmSync(dir, { recursive: true, force: true })
})

function keptPlatformModels(t: PlatformSetup) {
  const provider = listProviders(t.platform.platformDb)[0]
  assert.ok(provider)
  updateProvider(t.platform.platformDb, provider.id, { retention: OPENAI_RETENTION })
}

test("a customer organization with zero data retention gets no exception from the update and loses models that keep data", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  keptPlatformModels(t)
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: team.credentials.admin, body: { zeroDataRetention: true } })).status, 200)
  assert.equal(listAudit(team.db).filter((entry) => entry.action === "zdr.exception_granted").length, 0)
  const refused = await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(refused.status, 403)
  assert.equal(get(refused.body, "error", "message"), KEPT("qwen3-coder-30b", "the model provider"))
  assert.ok(!refused.text.includes("OpenAI keeps") && !refused.text.includes("ParaFrames models"), "no provider name reaches the customer")
  assert.deepEqual(items((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).body, "data"), [])
  assert.deepEqual(items((await t.publicCall("GET", "/api/den/v1/llm-providers", { bearer: team.colleagueKey })).body, "llmProviders", 0, "models"), [])

  const colleagueAdmin = await t.publicCall("PATCH", `/api/v1/members/${team.colleague.id}`, { bearer: team.credentials.admin, body: { role: "admin" } })
  assert.equal(colleagueAdmin.status, 200)
  const adminKey = issueKey(team.db, { memberId: team.colleague.id, kind: "admin", name: "admin" }).secret
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: adminKey, body: { zdrAllowRetainingModels: true } })).status, 403, "an admin cannot grant the exception")
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: team.credentials.admin, body: { zdrAllowRetainingModels: true } })).status, 200)
  assert.ok(listAudit(team.db).some((entry) => entry.action === "zdr.exception_granted" && entry.target === "org"))
  const allowed = await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(allowed.status, 200, allowed.text)
  const listed = items((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).body, "data")
  assert.deepEqual(get(listed[0], "retention"), { kind: "provider", days: 30, label: "Kept by the model provider for up to 30 days" })
  const desktop = items((await t.publicCall("GET", "/api/den/v1/llm-providers", { bearer: team.colleagueKey })).body, "llmProviders", 0, "models")
  assert.deepEqual(get(desktop[0], "retention"), { kind: "provider", days: 30, label: "Kept by the model provider for up to 30 days" })
  t.platform.close()
})

test("customer admins can use only models that keep nothing for the whole organization, without zero data retention", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  keptPlatformModels(t)
  const colleagueAdmin = await t.publicCall("PATCH", `/api/v1/members/${team.colleague.id}`, { bearer: team.credentials.admin, body: { role: "admin" } })
  assert.equal(colleagueAdmin.status, 200)
  const adminKey = issueKey(team.db, { memberId: team.colleague.id, kind: "admin", name: "admin" }).secret
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: adminKey, body: { onlyZeroRetentionModels: true } })).status, 200, "an admin sets the switch")
  const refused = await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "seyali-lite-1", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(refused.status, 403)
  assert.equal(get(refused.body, "error", "message"), "seyali-lite-1 isn't available, because your organization uses only models that keep no data and the model provider keeps requests. Ask your administrator.")
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: team.credentials.admin, body: { zdrAllowRetainingModels: true } })).status, 200)
  assert.equal((await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "seyali-lite-1", messages: [{ role: "user", content: "hi" }] } })).status, 403, "the ZDR exception does not lift the organization's own switch")
  t.platform.close()
})

test("platform requests to OpenAI carry a stable anonymous safety identifier, and client identifiers are stripped everywhere", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  const other = t.customer("other")
  createProvider(t.platform.platformDb, { name: "OpenAI", kind: "openai", baseURL: "https://api.openai.com/v1", apiKey: "sk-platform", prefix: "openai", models: ["gpt-5-nano"], retention: OPENAI_RETENTION, credits: { "gpt-5-nano": { input: 1, output: 1 } } })
  const ask = (key: string, model: string) => t.publicCall("POST", "/v1/chat/completions", { bearer: key, body: { model, user: "alice@example.com", safety_identifier: "client-chosen", messages: [{ role: "user", content: "hi" }] } })
  await ask(team.colleagueKey, "openai/gpt-5-nano")
  await ask(team.colleagueKey, "openai/gpt-5-nano")
  await ask(other.colleagueKey, "openai/gpt-5-nano")
  await ask(team.colleagueKey, "qwen3-coder-30b")
  const sent = t.network.calls.filter((call) => call.url.startsWith("https://api.openai.com/v1/responses")).map((call) => call.body)
  assert.equal(sent.length, 3)
  const ids = sent.map((body) => String(get(body, "safety_identifier")))
  assert.match(ids[0] ?? "", /^[0-9a-f]{64}$/)
  assert.equal(ids[0], ids[1], "stable for one member")
  assert.notEqual(ids[0], ids[2], "different for another organization's member")
  assert.ok(sent.every((body) => get(body, "user") === undefined), "the client's user field is not sent")
  const local = t.network.calls.filter((call) => call.url.endsWith("/chat/completions")).map((call) => call.body)
  assert.ok(local.length >= 1)
  assert.ok(local.every((body) => get(body, "user") === undefined && get(body, "safety_identifier") === undefined), "no identifier for a self-hosted provider")
  t.platform.close()
})
