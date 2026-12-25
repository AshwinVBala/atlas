import assert from "node:assert/strict"
import { test } from "node:test"
import { admitScan, handoffRefusal, monthKey, orgAllowance, recordHandoffTime, resetDate } from "../src/credits.ts"
import { PLAN_RULES } from "../src/plans.ts"
import { createProvider, listProviders, updateProvider } from "../src/providers.ts"
import { get, items, PLATFORM_UPSTREAM, platformSetup, type CustomerSetup, type PlatformSetup } from "./platform-helpers.ts"

const PER_REQUEST = 2
const ask = (t: PlatformSetup, key: string, model = "qwen3-coder-30b") => t.publicCall("POST", "/v1/chat/completions", { bearer: key, body: { model, messages: [{ role: "user", content: "hi" }] } })

function priced(t: PlatformSetup) {
  const provider = listProviders(t.platform.platformDb)[0]
  assert.ok(provider)
  updateProvider(t.platform.platformDb, provider.id, {
    credits: { ...provider.credits, "qwen3-coder-30b": { input: 100_000, output: 200_000 } },
    modelLimits: { "qwen3-coder-30b": { context: null, output: 10 } },
  })
}

function ledger(org: CustomerSetup) {
  const rows = org.db.prepare("SELECT kind, credits FROM credit_ledger").all()
  return { charges: rows.filter((row) => row.kind === "charge").map((row) => Number(row.credits)), holds: rows.filter((row) => row.kind === "hold").length }
}

test("plans carry the owner's draft allowances", () => {
  assert.deepEqual(PLAN_RULES.free.allowance, { monthlyCredits: 50, requestsPerMinute: 10, handoffHours: 0, securityScans: 0, perMember: false })
  assert.deepEqual(PLAN_RULES.plus.allowance, { monthlyCredits: 1_000, requestsPerMinute: 30, handoffHours: 10, securityScans: 5, perMember: false })
  assert.deepEqual(PLAN_RULES.pro.allowance, { monthlyCredits: 5_000, requestsPerMinute: 60, handoffHours: 50, securityScans: 25, perMember: false })
  assert.deepEqual(PLAN_RULES.team.allowance, { monthlyCredits: 3_000, requestsPerMinute: 60, handoffHours: 40, securityScans: 20, perMember: true })
  assert.equal(PLAN_RULES.enterprise.allowance.perMember, true)
})

test("Guard charges customers from recorded usage, streaming included, warns at 80%, and refuses with 402 when the month's credits are used", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  priced(t)
  assert.equal(orgAllowance(team.db)?.monthlyCredits, 6_000, "Team pools 3,000 credits for each of its two members")
  const set = await t.internalCall("PUT", `/staff/api/orgs/${team.org.id}/allowance`, { bearer: t.staffKey, body: { override: { monthlyCredits: 5 } } })
  assert.equal(set.status, 200, set.text)
  assert.equal(get(set.body, "usage", "credits", "allowance"), 10)

  const first = await ask(t, team.colleagueKey)
  assert.equal(first.status, 200, first.text)
  assert.deepEqual(ledger(team), { charges: [PER_REQUEST], holds: 0 })
  t.network.handlers.unshift((url, _init, body) => {
    if (url !== `${PLATFORM_UPSTREAM}/chat/completions` || get(body, "stream") !== true) return undefined
    const chunks = [{ choices: [{ index: 0, delta: { content: "streamed" } }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }]
    return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  })
  const streamed = await t.request("seyali.example", "POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "qwen3-coder-30b", stream: true, messages: [{ role: "user", content: "hi" }] } })
  assert.equal(streamed.status, 200)
  await streamed.text()
  assert.deepEqual(ledger(team), { charges: [PER_REQUEST, PER_REQUEST], holds: 0 }, "a stream is charged from its usage chunk")

  await ask(t, team.colleagueKey)
  const warned = await t.request("seyali.example", "POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(warned.status, 200)
  assert.ok(Number(warned.headers.get("x-seyali-credits-warning")) >= 80, "a warning header from 80%")
  assert.ok(warned.headers.get("x-seyali-credits-reset"))
  await warned.text()
  await ask(t, team.colleagueKey)
  const refused = await ask(t, team.colleagueKey)
  assert.equal(refused.status, 402)
  assert.equal(get(refused.body, "error", "code"), "credits_exhausted")
  assert.equal(get(refused.body, "error", "message"), `Your organization has used this month's credits. They reset on ${resetDate()}.`)

  const usage = await t.publicCall("GET", "/api/v1/usage", { bearer: team.credentials.admin })
  assert.equal(usage.status, 200)
  assert.equal(get(usage.body, "credits", "used"), 10)
  assert.equal(get(usage.body, "credits", "left"), 0)
  assert.deepEqual(items(usage.body, "topModels"), [{ model: "qwen3-coder-30b", credits: 10, requests: 5 }])
  const mine = await t.publicCall("GET", "/api/den/v1/gateway/usage-limits/me", { bearer: team.colleagueKey })
  assert.equal(get(mine.body, "credits", "usedByYou"), 10)
  assert.equal(get(mine.body, "credits", "percent"), 100)

  const grant = await t.internalCall("POST", `/staff/api/orgs/${team.org.id}/credits`, { bearer: t.staffKey, body: { credits: 4, reason: "Launch week" } })
  assert.equal(grant.status, 201, grant.text)
  assert.equal(get(grant.body, "usage", "credits", "allowance"), 14)
  assert.equal((await ask(t, team.colleagueKey)).status, 200, "extra credits let requests through again")
  const audit = items((await t.internalCall("GET", "/staff/api/audit", { bearer: t.staffKey })).body, "events").map((event) => get(event, "action"))
  assert.ok(audit.includes("organization.allowance_set") && audit.includes("organization.credits_granted"))
  const staffUsage = await t.internalCall("GET", "/staff/api/usage", { bearer: t.staffKey })
  assert.equal(get(items(staffUsage.body, "organizations").find((org) => get(org, "id") === team.org.id), "usage", "credits", "used"), 12)
  t.platform.close()
})

test("credit accounting holds under parallel requests: never more than one request past the allowance, and every charge recorded once", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  priced(t)
  const slowReply = () => Response.json({ id: "p", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
  t.network.handlers.unshift((url) => (url === `${PLATFORM_UPSTREAM}/chat/completions` ? new Promise<Response>((resolve) => setTimeout(() => resolve(slowReply()), 30)) : undefined))
  await t.internalCall("PUT", `/staff/api/orgs/${team.org.id}/allowance`, { bearer: t.staffKey, body: { override: { monthlyCredits: 5, requestsPerMinute: 1_000 } } })
  const replies = await Promise.all(Array.from({ length: 20 }, () => ask(t, team.colleagueKey)))
  const ok = replies.filter((reply) => reply.status === 200).length
  const paid = replies.filter((reply) => reply.status === 402).length
  assert.equal(ok + paid, 20)
  assert.ok(ok >= 1 && ok <= 3, `holds admitted ${ok} in parallel`)
  const { charges, holds } = ledger(team)
  assert.equal(holds, 0, "every hold was settled")
  assert.equal(charges.length, ok, "one charge for each answered request")
  assert.ok(charges.reduce((sum, value) => sum + value, 0) <= 10, "never past the allowance")
  t.platform.close()
})

test("per-member rate limits, failed requests cost nothing, and the internal organization is never charged", async () => {
  const t = platformSetup()
  const free = t.customer("solo", "free")
  for (let index = 0; index < 10; index++) assert.equal((await ask(t, free.colleagueKey)).status, 200)
  const limited = await t.request("seyali.example", "POST", "/v1/chat/completions", { bearer: free.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get("retry-after")) >= 1)
  assert.match((await limited.text()), /10 requests a minute/)
  assert.equal((await ask(t, free.credentials.personal)).status, 200, "the limit is per member")

  const team = t.customer("team")
  t.network.handlers.unshift((url) => (url === `${PLATFORM_UPSTREAM}/chat/completions` ? new Response("{}", { status: 500 }) : undefined))
  assert.equal((await ask(t, team.colleagueKey)).status, 500)
  assert.deepEqual(ledger(team), { charges: [], holds: 0 }, "a failed request with no usage is not charged")

  const internalKey = (await t.internalCall("POST", "/api/v1/me/keys", { bearer: t.staffKey, body: { name: "cli" } })).body
  assert.equal((await t.internalCall("POST", "/v1/chat/completions", { bearer: String(get(internalKey, "secret")), body: { model: "qwen-coder", messages: [{ role: "user", content: "hi" }] } })).status, 200)
  assert.equal(t.internalDb.prepare("SELECT count(*) AS n FROM credit_ledger").get()?.n, 0)
  assert.equal((await t.internalCall("PUT", "/staff/api/orgs/org_seyali/allowance", { bearer: t.staffKey, body: { override: { monthlyCredits: 1 } } })).status, 400, "plan rules don't apply to the internal organization")
  t.platform.close()
})

test("unpriced external platform models are refused for customers and flagged for staff; self-hosted ones cost nothing by default", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  createProvider(t.platform.platformDb, { name: "External", kind: "openai", baseURL: "https://models.example.com/v1", apiKey: "k", models: ["ext-coder"], retention: { kind: "provider", days: null } })
  createProvider(t.platform.platformDb, { name: "Local", kind: "openai", baseURL: "http://127.0.0.1:8000/v1", models: ["local-coder"] })
  const listed = items((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).body, "data").map((model) => get(model, "id"))
  assert.ok(!listed.includes("ext-coder") && listed.includes("local-coder"))
  const refused = await ask(t, team.colleagueKey, "ext-coder")
  assert.equal(refused.status, 403)
  assert.equal(get(refused.body, "error", "message"), "ext-coder isn't available yet. Contact support if you need it.")
  const staff = items((await t.internalCall("GET", "/staff/api/providers/catalog", { bearer: t.staffKey })).body, "models")
  const external = staff.find((model) => get(model, "id") === "ext-coder")
  assert.equal(get(external, "price"), null)
  assert.deepEqual(get(staff.find((model) => get(model, "id") === "local-coder"), "price"), { input: 0, output: 0 })
  t.platform.close()
})

test("security scans and cloud handoff hours are counted per organization and refused past the plan", () => {
  const t = platformSetup()
  const free = t.customer("free", "free")
  assert.deepEqual(admitScan(free.db, free.owner, "scan-free"), { ok: false, message: "Security scans aren't part of the Free plan." })
  assert.equal(handoffRefusal(free.db)?.code, "plan_no_handoff")
  const plus = t.customer("plus", "plus")
  for (let index = 0; index < 5; index++) assert.deepEqual(admitScan(plus.db, plus.owner, `scan-${index}`), { ok: true })
  const sixth = admitScan(plus.db, plus.owner, "scan-6")
  assert.equal(sixth.ok, false)
  assert.equal(handoffRefusal(plus.db), null)
  const now = Date.now()
  recordHandoffTime(plus.db, plus.owner.id, now - 11 * 3_600_000, now, "handoff-1")
  assert.equal(handoffRefusal(plus.db)?.code, "handoff_hours_used")
  assert.equal(plus.db.prepare("SELECT count(*) AS n FROM metered_use WHERE month = ?").get(monthKey())?.n, 6)
  const internalOwner = t.owner
  assert.ok(internalOwner)
  assert.deepEqual(admitScan(t.internalDb, internalOwner, "internal"), { ok: true }, "the internal organization's scans are not limited")
  t.platform.close()
})
