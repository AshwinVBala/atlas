import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { audit, listAudit } from "../src/events.ts"
import { migrate, openDb } from "../src/db.ts"
import { ORG_ID } from "../src/den.ts"
import { addGroupMember, assignRole, createGroup, createMember, issueKey, listMembers } from "../src/identity.ts"
import { hashSecret } from "../src/ids.ts"
import { orgsCommand, platformCommand, staffMembers } from "../src/platform-cli.ts"
import { openPlatform, ORG_STAMP, orgScopedTables, PlatformError, PURGE_AFTER_MS, unstampedTables } from "../src/platform.ts"
import { writePolicy } from "../src/policy.ts"
import { createProvider } from "../src/providers.ts"
import { readSettings, updateSettings } from "../src/settings.ts"
import { fakeNetwork, UPSTREAM } from "./helpers.ts"
import { applicationForm, dump, INTERNAL_HOST, platformSetup, PUBLIC_HOST, get, items } from "./platform-helpers.ts"

const PRE_TENANCY_SCHEMA_VERSION = 13

function fillEveryTable(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys = OFF")
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => String(row.name))
  for (const table of tables) {
    if (Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n)) continue
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all()
    const values = new Map(columns.map((column) => [String(column.name), /INT|REAL/i.test(String(column.type)) ? 1 : `${table}-${String(column.name)}-legacy`]))
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        db.prepare(`INSERT INTO "${table}" (${[...values.keys()].map((name) => `"${name}"`).join(", ")}) VALUES (${[...values.keys()].map(() => "?").join(", ")})`).run(...values.values())
        break
      } catch (error) {
        const check = /CHECK constraint failed: (\w+) IN \('([^']+)'/.exec(String(error))
        if (!check?.[1] || !check[2]) throw error
        values.set(check[1], check[2])
      }
    }
  }
  db.exec("PRAGMA foreign_keys = ON")
  return tables.filter((table) => !Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n))
}

function temp() {
  return mkdtempSync(path.join(tmpdir(), "seyali-tenancy-"))
}

function quiet<T>(work: () => T): { result: T; out: string } {
  const write = process.stdout.write.bind(process.stdout)
  const errors = process.stderr.write.bind(process.stderr)
  let out = ""
  process.stdout.write = (chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  }
  process.stderr.write = (chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  }
  try {
    return { result: work(), out }
  } finally {
    process.stdout.write = write
    process.stderr.write = errors
  }
}

test("tenancy migration backs up a database shaped like today's, keeps every row, and old keys, sessions and desktop sign-ins keep working", async () => {
  const dir = temp()
  const file = path.join(dir, "seyali-admin.db")
  const raw = new DatabaseSync(file)
  raw.exec("PRAGMA foreign_keys = ON")
  migrate(raw, PRE_TENANCY_SCHEMA_VERSION)
  raw.close()
  const legacy = new DatabaseSync(file)
  legacy.exec("PRAGMA foreign_keys = ON")
  assert.equal(legacy.prepare("SELECT version FROM schema_version").get()?.version, PRE_TENANCY_SCHEMA_VERSION, "a database from before tenancy")
  updateSettings(legacy, { orgName: "ParaFrames", domains: ["paraframes.example"], vettedAccess: { restrictedModels: ["seyali-cyber"] } })
  createProvider(legacy, { name: "Upstream", kind: "openai", baseURL: UPSTREAM, apiKey: "upstream-secret" })
  const owner = createMember(legacy, { email: "owner@paraframes.example", role: "owner" }, [])
  const analyst = createMember(legacy, { email: "analyst@paraframes.example", source: "sso" }, [])
  const cyber = createGroup(legacy, { name: "Cybersecurity" })
  addGroupMember(legacy, cyber.id, analyst.id)
  writePolicy(legacy, "retention", { type: "group", id: cyber.id }, { zeroDataRetention: true })
  updateSettings(legacy, { vettedAccess: { internalGroups: [{ model: "seyali-cyber", groupIds: [cyber.id] }] } })
  const adminKey = issueKey(legacy, { memberId: owner.id, kind: "admin", name: "bootstrap" }).secret
  const personalKey = issueKey(legacy, { memberId: analyst.id, kind: "personal", name: "desktop" }).secret
  const sessionKey = issueKey(legacy, { memberId: owner.id, kind: "session", name: "console" }).secret
  const grant = "sgr_legacy-grant-from-before-the-migration"
  legacy.prepare("INSERT INTO desktop_grants (hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(hashSecret(grant), analyst.id, Date.now(), Date.now() + 300_000)
  audit(legacy, { actor: owner.email, action: "organization.bootstrapped", target: owner.email })
  assert.deepEqual(fillEveryTable(legacy), [], "every table has a representative row")
  legacy.close()

  const before = dump(openDb(file))
  const internalDb = openDb(file)
  const lines: string[] = []
  const platform = openPlatform({ internalDb, internalPath: file, publicHost: PUBLIC_HOST, internalHost: INTERNAL_HOST, log: (line) => lines.push(line) })
  const backups = readdirSync(dir).filter((name) => /^seyali-admin\.db\.pre-tenancy-.+\.bak$/.test(name))
  assert.equal(backups.length, 1, "one backup, taken before migrating")
  assert.equal(lines.length, 1)
  assert.ok(lines[0]?.includes(path.join(dir, backups[0] ?? "")), "the log says where the backup is")
  const backup = new DatabaseSync(path.join(dir, backups[0] ?? ""))
  assert.equal(backup.prepare("SELECT count(*) AS n FROM members").get()?.n, 2)
  assert.equal(backup.prepare("SELECT count(*) AS n FROM keys").get()?.n, 3)
  backup.close()

  const backupDb = new DatabaseSync(path.join(dir, backups[0] ?? ""), { readOnly: true })
  const backupDump = dump(backupDb)
  backupDb.close()
  for (const table of Object.keys(before)) assert.deepEqual(backupDump[table], before[table], `the backup holds ${table} as it was`)
  const after = dump(internalDb)
  assert.deepEqual(Object.keys(after), Object.keys(before), "no table was added to or removed from the internal database")
  const stamped = orgScopedTables(internalDb)
  assert.deepEqual(stamped, Object.keys(before).filter((table) => table !== "schema_version"), "every table but the schema version belongs to the organization")
  assert.deepEqual(unstampedTables(internalDb), [], "every organization table has an org_id column")
  for (const table of Object.keys(before)) {
    const rows = before[table] ?? []
    const settingsStamp = table === "settings" ? [{ key: ORG_STAMP, value: ORG_ID, org_id: ORG_ID }] : []
    const expected = table === "schema_version" ? rows : [...rows.map((row) => ({ ...row, org_id: ORG_ID })), ...settingsStamp]
    assert.deepEqual(after[table], expected, `${table} keeps every row, now in the internal organization`)
  }
  assert.throws(
    () => internalDb.prepare("INSERT INTO groups (id, name, created_at, org_id) VALUES (?, ?, ?, ?)").run("grp_foreign", "Foreign", 1, "org_other"),
    /CHECK constraint failed/,
    "a row naming another organization is refused",
  )
  const orgs = platform.list()
  assert.deepEqual(orgs.map((org) => [org.id, org.kind, org.status]), [[ORG_ID, "internal", "active"]])
  const users = listMembers(internalDb).map((member) => platform.users.findByEmail(member.email))
  assert.ok(users.every((user) => user && platform.users.memberships(user.id).some((membership) => membership.org_id === ORG_ID)), "each member became a user with a membership")
  platform.close()

  const network = fakeNetwork()
  const again = platformSetup({ internalDb, internalPath: file, orgsDir: path.join(dir, "seyali-orgs"), extra: { fetcher: network.fetcher } })
  assert.deepEqual(lines.length, 1)
  assert.equal(readdirSync(dir).filter((name) => name.includes("pre-tenancy")).length, 1, "migrating twice takes no second backup")
  assert.equal(again.platform.list().filter((org) => org.kind === "internal").length, 1)
  assert.equal((await again.internalCall("GET", "/api/v1/me", { bearer: adminKey })).status, 200, "the bootstrap admin key works")
  assert.equal((await again.internalCall("GET", "/api/v1/me", { cookie: sessionKey })).status, 200, "a console session works")
  assert.equal(get((await again.internalCall("GET", "/seyali/v1/whoami", { bearer: personalKey })).body, "email"), analyst.email, "a desktop key works")
  const exchanged = await again.internalCall("POST", "/api/den/v1/auth/desktop-handoff/exchange", { body: { grant } })
  assert.equal(exchanged.status, 200, exchanged.text)
  assert.equal(get(exchanged.body, "organization", "id"), ORG_ID, "the desktop app sees the same organization id")
  const reply = await again.internalCall("POST", "/v1/chat/completions", { bearer: personalKey, body: { model: "qwen-coder", messages: [{ role: "user", content: "keep nothing" }] } })
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.status, 200)
  assert.equal(internalDb.prepare("SELECT count(*) AS n FROM transcripts WHERE member_id = ?").get(analyst.id)?.n, 0, "the cybersecurity group keeps zero data retention")
  assert.equal(internalDb.prepare("SELECT count(*) AS n FROM usage WHERE member_id = ?").get(analyst.id)?.n, 1, "and its usage is still counted")
  assert.equal(readSettings(internalDb).vettedAccess.internalGroups[0]?.groupIds[0], cyber.id)
  again.platform.close()
  internalDb.close()

  const switchedOff = openDb(file)
  const later = createGroup(switchedOff, { name: "Made with the public host unset" })
  assert.equal(switchedOff.prepare("SELECT org_id FROM groups WHERE id = ?").get(later.id)?.org_id, ORG_ID, "with SEYALI_PUBLIC_HOST unset again, new rows still land in the internal organization")
  switchedOff.close()
  rmSync(dir, { recursive: true, force: true })
})

test("Guard uses each organization's own policies, zero data retention and usage, and offers platform models without their keys", async () => {
  const t = platformSetup()
  const a = t.customer("orga")
  const b = t.customer("orgb", "free")
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: a.credentials.admin, body: { zeroDataRetention: true } })).status, 200)
  for (const org of [a, b]) {
    const reply = await t.publicCall("POST", "/v1/chat/completions", { bearer: org.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: `hello from ${org.domain}` }] } })
    assert.equal(reply.status, 200, reply.text)
  }
  assert.equal(a.db.prepare("SELECT count(*) AS n FROM transcripts").get()?.n, 0, "org A keeps no content")
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM transcripts").get()?.n, 1, "org B keeps its transcript in its own database")
  for (const org of [a, b]) {
    const usage = org.db.prepare("SELECT member_id FROM usage").all().map((row) => row.member_id)
    assert.deepEqual(usage, [org.colleague.id], "usage is recorded where the member belongs")
  }
  const modelsA = items((await t.publicCall("GET", "/v1/models", { bearer: a.colleagueKey })).body, "data").map((model) => String(get(model, "id")))
  const modelsB = items((await t.publicCall("GET", "/v1/models", { bearer: b.colleagueKey })).body, "data").map((model) => String(get(model, "id")))
  assert.deepEqual(modelsA.sort(), ["openai/gpt-6-luna", "openai/gpt-6.2-sol", "qwen3-coder-30b", "seyali-lite-1"], "Team sees every platform model but the vetted one")
  assert.deepEqual(modelsB.sort(), ["openai/gpt-6-luna", "qwen3-coder-30b", "seyali-lite-1"], "Free sees what its plan offers")
  const refused = await t.publicCall("POST", "/v1/chat/completions", { bearer: b.colleagueKey, body: { model: "openai/gpt-6.2-sol", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(refused.status, 404, "a model outside the plan cannot be called")
  assert.ok(t.network.calls.filter((call) => call.url.startsWith("http://platform-models.test")).every((call) => call.headers.authorization === "Bearer platform-upstream-secret"))

  const policy = await t.publicCall("PUT", `/api/v1/groups/${a.group.id}/policies/models`, { bearer: a.credentials.admin, body: { deny: ["qwen3-coder*"] } })
  assert.equal(policy.status, 200, policy.text)
  assert.equal((await t.publicCall("POST", "/v1/chat/completions", { bearer: a.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })).status, 403, "org A's policy applies to org A")
  assert.equal((await t.publicCall("POST", "/v1/chat/completions", { bearer: b.colleagueKey, body: { model: "qwen3-coder-30b", messages: [{ role: "user", content: "hi" }] } })).status, 200, "and not to org B")

  for (const path of ["/api/v1/providers/catalog", "/api/v1/settings"]) {
    const seen = await t.publicCall("GET", path, { bearer: a.credentials.admin })
    assert.equal(seen.status, 200)
    assert.ok(!seen.text.includes("platform-upstream-secret") && !seen.text.includes("platform-models.test"), `${path} shows no platform provider key or address`)
  }
  assert.equal((await t.publicCall("GET", "/api/v1/providers", { bearer: a.credentials.admin })).status, 403, "Team has no providers of its own to list")
  const own = await t.publicCall("POST", "/api/v1/providers", { bearer: a.credentials.admin, body: { name: "Mine", kind: "openai", baseURL: "http://10.0.0.5/v1", apiKey: "x" } })
  assert.equal(own.status, 403, "own endpoints are an Enterprise feature")
  for (const key of ["sandbox", "vettedAccess", "mobileApp", "sso", "autoJoin", "blockPersonalAccounts", "trustedProxyHops", "slack", "dlp", "siem", "collaboration"]) {
    const locked = await t.publicCall("PATCH", "/api/v1/settings", { bearer: a.credentials.admin, body: { [key]: {} } })
    assert.equal(locked.status, 403, `${key} is set by ParaFrames`)
  }
  const me = await t.publicCall("GET", "/api/v1/me", { bearer: a.credentials.admin })
  assert.deepEqual(items(me.body, "organization", "locked").sort(), ["autoJoin", "blockPersonalAccounts", "collaboration", "dlp", "mobileApp", "sandbox", "siem", "slack", "sso", "trustedProxyHops", "vettedAccess"], "the console tells the page which settings to leave out")
  assert.deepEqual(items((await t.internalCall("GET", "/api/v1/me", { bearer: t.staffKey })).body, "organization", "locked"), [], "the internal organization sets everything itself")
  const security = await t.publicCall("PATCH", "/api/v1/settings", { bearer: a.credentials.admin, body: { domains: ["a.example"], ipAllowlist: [], sessionHours: 8, keyLifetimeDays: 30 } })
  assert.equal(security.status, 200, `the security page saves what a customer may change: ${security.text}`)
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: a.credentials.admin, body: { remoteSessions: { ceiling: "created", optIn: true } } })).status, 200, "and the phone settings without the APNs key")
  assert.equal((await t.publicCall("POST", "/api/v1/roles", { bearer: a.credentials.admin, body: { name: "Reviewers", permissions: ["cyber.review"] } })).status, 400)
  assert.equal((await t.publicCall("POST", "/api/v1/roles", { bearer: a.credentials.admin, body: { name: "Staff", permissions: ["platform.manage"] } })).status, 400)
  assert.ok(!items((await t.publicCall("GET", "/api/v1/permissions", { bearer: a.credentials.admin })).body, "permissions").includes("cyber.review"))
  assert.equal((await t.publicCall("GET", "/api/v1/cyber-review/summary", { bearer: a.credentials.admin })).status, 404)
  t.platform.close()
})

test("platform staff need platform.manage from an internal owner, and suspended or deleted organizations are refused everywhere", async () => {
  const dir = temp()
  const t = platformSetup({ orgsDir: dir })
  const a = t.customer("orga")
  const b = t.customer("orgb")
  const owner = t.owner
  assert.ok(owner)
  const admin = createMember(t.internalDb, { email: "admin@paraframes.example", role: "admin" }, [])
  const adminKey = issueKey(t.internalDb, { memberId: admin.id, kind: "admin", name: "x" }).secret
  assert.equal((await t.internalCall("GET", "/staff/api/orgs", { bearer: adminKey })).status, 403, "an internal admin is not staff")
  const staffRole = String(get(items((await t.internalCall("GET", "/api/v1/roles", { bearer: t.staffKey })).body, "roles").find((role) => items(role, "permissions").includes("platform.manage")), "id"))
  assert.equal((await t.internalCall("POST", `/api/v1/roles/${staffRole}/assignments`, { bearer: adminKey, body: { subjectType: "member", subjectId: admin.id } })).status, 403, "only an owner hands out platform.manage")
  assert.equal((await t.internalCall("POST", `/api/v1/roles/${staffRole}/assignments`, { bearer: t.staffKey, body: { subjectType: "group", subjectId: createGroup(t.internalDb, { name: "Everyone" }).id } })).status, 400, "named people only")
  assert.equal((await t.internalCall("POST", `/api/v1/roles/${staffRole}/assignments`, { bearer: t.staffKey, body: { subjectType: "member", subjectId: admin.id } })).status, 204)
  const listed = await t.internalCall("GET", "/staff/api/orgs", { bearer: adminKey })
  assert.equal(listed.status, 200)
  assert.deepEqual(items(listed.body, "organizations").map((org) => get(org, "id")), [ORG_ID, a.org.id, b.org.id])
  assert.equal(get(listed.body, "organizations", 1, "members"), 2)
  const tooSmall = await t.internalCall("POST", "/staff/api/orgs", { bearer: adminKey, body: { name: "Small", ownerEmail: "owner@small.example", plan: "free" } })
  assert.equal(tooSmall.status, 400, "a team organization is on Team or Enterprise")
  assert.equal((await t.internalCall("PUT", `/staff/api/orgs/${a.org.id}/plan`, { bearer: adminKey, body: { plan: "pro" } })).status, 400, "and stays on one")
  const team = await t.internalCall("POST", "/staff/api/orgs", { bearer: adminKey, body: { name: "Onboarded", ownerEmail: "owner@onboarded.example" } })
  assert.equal(get(team.body, "organization", "plan"), "team", "a team organization starts on Team")
  assert.equal((await t.internalCall("POST", "/staff/api/orgs", { bearer: adminKey, body: { name: "Solo", ownerEmail: "solo@onboarded.example", kind: "personal", plan: "team" } })).status, 400, "a personal workspace is on Free, Plus or Pro")
  assert.equal((await t.internalCall("DELETE", `/staff/api/orgs/${String(get(team.body, "organization", "id"))}`, { bearer: adminKey })).status, 200)

  const suspended = await t.internalCall("POST", `/staff/api/orgs/${a.org.id}/suspend`, { bearer: adminKey, body: { reason: "Unpaid invoice" } })
  assert.equal(suspended.status, 200)
  for (const [path, key] of [["/api/v1/me", a.credentials.admin], ["/v1/models", a.colleagueKey], ["/api/den/v1/me", a.colleagueKey], ["/seyali/v1/whoami", a.colleagueKey]] as const) {
    const refused = await t.publicCall("GET", path, { bearer: key })
    assert.equal(refused.status, 403, path)
    assert.match(String(get(refused.body, "error")), /This organization is suspended: Unpaid invoice\. Contact ParaFrames support/)
  }
  assert.equal((await t.publicCall("GET", "/api/v1/me", { bearer: b.credentials.admin })).status, 200, "other organizations carry on")
  assert.equal((await t.internalCall("POST", `/staff/api/orgs/${a.org.id}/resume`, { bearer: adminKey })).status, 200)
  assert.equal((await t.publicCall("GET", "/api/v1/me", { bearer: a.credentials.admin })).status, 200)
  assert.equal((await t.internalCall("POST", `/staff/api/orgs/${ORG_ID}/suspend`, { bearer: adminKey, body: { reason: "no" } })).status, 400, "the internal organization cannot be suspended")

  assert.equal((await t.internalCall("PUT", `/staff/api/orgs/${b.org.id}/plan`, { bearer: adminKey, body: { plan: "enterprise" } })).status, 200)
  assert.equal((await t.publicCall("POST", "/api/v1/providers", { bearer: b.credentials.admin, body: { name: "Own", kind: "openai", baseURL: "https://models.orgb.example/v1", apiKey: "own-secret" } })).status, 201, "Enterprise may connect its own endpoint")

  const deleted = await t.internalCall("DELETE", `/staff/api/orgs/${a.org.id}`, { bearer: adminKey })
  assert.equal(deleted.status, 200)
  assert.equal((await t.publicCall("GET", "/api/v1/me", { bearer: a.credentials.admin })).status, 401, "a deleted organization's keys stop working")
  assert.ok(existsSync(path.join(dir, `${a.org.id}.db`)), "kept for 30 days")
  assert.deepEqual(t.platform.purgeDue(Date.now() + PURGE_AFTER_MS - 60_000), { organizations: 0, users: 0 })
  t.platform.purgeDue(Date.now() + PURGE_AFTER_MS + 60_000)
  assert.ok(!existsSync(path.join(dir, `${a.org.id}.db`)), "purged after 30 days")
  assert.equal(t.platform.row(a.org.id)?.name, "", "only a tombstone without the name is left")
  assert.equal((await t.publicCall("GET", "/api/v1/me", { bearer: b.credentials.admin })).status, 200)
  const actions = listAudit(t.platform.platformDb).map((entry) => entry.action)
  for (const action of ["organization.suspended", "organization.resumed", "organization.plan_changed", "organization.deleted", "organization.purged"]) assert.ok(actions.includes(action), action)
  const audited = await t.internalCall("GET", "/staff/api/audit", { bearer: adminKey })
  assert.ok(items(audited.body, "events").some((event) => get(event, "action") === "organization.suspended" && get(event, "actor") === admin.email))
  t.platform.close()
  rmSync(dir, { recursive: true, force: true })
})

test("staff review vetted-access applications from every customer organization, and a grant applies only in its own organization", async () => {
  const t = platformSetup()
  const a = t.customer("orga")
  const b = t.customer("orgb")
  const free = t.customer("orgfree", "free")
  const owner = t.owner
  assert.ok(owner)
  const reviewer = createMember(t.internalDb, { email: "reviewer@paraframes.example" }, [])
  const reviewerKey = issueKey(t.internalDb, { memberId: reviewer.id, kind: "admin", name: "x" }).secret
  assert.equal((await t.internalCall("GET", "/staff/api/cyber-review/applications", { bearer: reviewerKey })).status, 403)
  assignRole(t.internalDb, "role_cyber_reviewer", "member", reviewer.id, owner)

  const denied = await t.publicCall("POST", "/api/v1/vetted-access/applications", { cookie: free.credentials.session, body: applicationForm(free.domain, [free.owner.email]) })
  assert.equal(denied.status, 403, "vetted access is a Team and Enterprise feature")
  const submitted = await t.publicCall("POST", "/api/v1/vetted-access/applications", { cookie: a.credentials.session, body: applicationForm(a.domain, [a.owner.email, a.colleague.email]) })
  assert.equal(submitted.status, 201, submitted.text)
  const applicationId = String(get(submitted.body, "application", "id"))
  const dnsValue = String(get(submitted.body, "application", "dnsRecord", "value"))

  const queue = await t.internalCall("GET", "/staff/api/cyber-review/applications?status=submitted", { bearer: reviewerKey })
  assert.equal(queue.status, 200, queue.text)
  assert.deepEqual(items(queue.body, "applications").map((item) => [get(item, "id"), get(item, "orgId")]), [[applicationId, a.org.id]])
  assert.equal(get((await t.internalCall("GET", "/staff/api/cyber-review/summary", { bearer: reviewerKey })).body, "pending"), 1)
  assert.equal((await t.internalCall("GET", "/staff/api/orgs", { bearer: reviewerKey })).status, 403, "reviewing is not managing the platform")

  const base = `/staff/api/cyber-review/orgs/${a.org.id}/applications/${applicationId}`
  assert.equal((await t.internalCall("GET", `/staff/api/cyber-review/orgs/${b.org.id}/applications/${applicationId}`, { bearer: reviewerKey })).status, 404, "an application is found only in its own organization")
  t.dns.set(`_seyali-verify.${a.domain}`, [[dnsValue]])
  assert.equal(get((await t.internalCall("POST", `${base}/verify-domain`, { bearer: reviewerKey })).body, "verified"), true)
  for (const item of ["companyVerified", "leadVerified", "sanctionsScreened", "useCaseAcceptable"])
    assert.equal((await t.internalCall("PUT", `${base}/checklist`, { bearer: reviewerKey, body: { item, checked: true } })).status, 200)
  const approved = await t.internalCall("POST", `${base}/approve`, { bearer: reviewerKey, body: {} })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(get(approved.body, "application", "decidedBy"), reviewer.email)

  const allowed = await t.publicCall("POST", "/v1/chat/completions", { bearer: a.colleagueKey, body: { model: "seyali-cyber", messages: [{ role: "user", content: "scan" }] } })
  assert.equal(allowed.status, 200, allowed.text)
  const other = await t.publicCall("POST", "/v1/chat/completions", { bearer: b.colleagueKey, body: { model: "seyali-cyber", messages: [{ role: "user", content: "scan" }] } })
  assert.equal(other.status, 403, "org B has no grant")
  assert.equal(
    (await t.publicCall("PATCH", "/api/v1/settings", { bearer: b.credentials.admin, body: { vettedAccess: { internalGroups: [{ model: "seyali-cyber", groupIds: [b.group.id] }] } } })).status,
    403,
    "a customer cannot let its own groups past vetting",
  )
  t.platform.close()
})

test("the platform and orgs commands manage staff and customer organizations", async () => {
  const dir = temp()
  const file = path.join(dir, "seyali-admin.db")
  const db = openDb(file)
  const owner = createMember(db, { email: "owner@paraframes.example", role: "owner" }, [])
  const colleague = createMember(db, { email: "ops@paraframes.example" }, [])
  assert.equal(quiet(() => platformCommand(db, file, ["staff", "add", colleague.email])).result, 0)
  assert.deepEqual(staffMembers(db).map((member) => member.email), [colleague.email])
  assert.match(quiet(() => platformCommand(db, file, ["staff", "list"])).out, /ops@paraframes\.example/)
  assert.equal(quiet(() => platformCommand(db, file, ["staff", "remove", colleague.email])).result, 0)
  assert.deepEqual(staffMembers(db), [])
  assert.equal(quiet(() => platformCommand(db, file, ["staff", "add", "nobody@paraframes.example"])).result, 1)

  const open = () => openPlatform({ internalDb: db, internalPath: file, publicHost: PUBLIC_HOST, internalHost: INTERNAL_HOST, log: () => undefined })
  assert.equal(quiet(() => orgsCommand(db, file, ["list"], () => null)).result, 1, "without the host names there is one organization")
  const created = quiet(() => orgsCommand(db, file, ["create", "--name", "Acme", "--owner", "owner@acme.example", "--plan", "team"], open))
  assert.equal(created.result, 0, created.out)
  const id = created.out.split(" ")[0] ?? ""
  assert.match(id, /^org_/)
  assert.equal(quiet(() => orgsCommand(db, file, ["suspend", id], open)).result, 1, "a suspension needs a reason")
  assert.match(quiet(() => orgsCommand(db, file, ["suspend", id, "--reason", "Abuse report"], open)).out, /suspended/)
  assert.match(quiet(() => orgsCommand(db, file, ["resume", id], open)).out, /active/)
  assert.match(quiet(() => orgsCommand(db, file, ["plan", id, "enterprise"], open)).out, /enterprise/)
  assert.match(quiet(() => orgsCommand(db, file, ["delete", id], open)).out, /deleted, enterprise, purged after/)
  const listing = quiet(() => orgsCommand(db, file, ["list"], open)).out
  assert.match(listing, new RegExp(`${ORG_ID}\\tinternal\\tenterprise\\tactive\\t2 members`))
  assert.match(listing, new RegExp(`${id}\\tcustomer\\tenterprise\\tdeleted`))
  assert.equal(owner.role, "owner")
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test("each organization's database is stamped with its id, and a file in the wrong place is refused", () => {
  const dir = temp()
  const file = path.join(dir, "seyali-admin.db")
  const db = openDb(file)
  createMember(db, { email: "owner@paraframes.example", role: "owner" }, [])
  const open = () => openPlatform({ internalDb: db, internalPath: file, publicHost: PUBLIC_HOST, internalHost: INTERNAL_HOST, orgsDir: path.join(dir, "orgs"), log: () => undefined })
  const first = open()
  const a = first.createOrganization({ name: "A", kind: "customer", plan: "team", owner: { email: "owner@a.example" }, actor: "test" })
  const b = first.createOrganization({ name: "B", kind: "customer", plan: "team", owner: { email: "owner@b.example" }, actor: "test" })
  first.close()
  copyFileSync(path.join(dir, "orgs", `${a.org.id}.db`), path.join(dir, "orgs", `${b.org.id}.db`))
  const second = open()
  assert.ok(second.orgDb(a.org.id), "a correctly stamped file opens")
  assert.throws(() => second.orgDb(b.org.id), (error: unknown) => error instanceof PlatformError && error.status === 409 && error.message.includes(a.org.id))
  second.close()
  const relabelled = new DatabaseSync(path.join(dir, "orgs", `${b.org.id}.db`))
  relabelled.prepare("UPDATE settings SET value = ? WHERE key = ?").run(b.org.id, ORG_STAMP)
  relabelled.close()
  const third = open()
  assert.throws(() => third.orgDb(b.org.id), (error: unknown) => error instanceof PlatformError && error.status === 409 && error.message.includes("org_id"), "rows stamped for org A are refused under org B's name")
  const aDb = third.orgDb(a.org.id)
  assert.ok(aDb)
  assert.deepEqual(unstampedTables(aDb), [])
  assert.deepEqual(aDb.prepare("SELECT DISTINCT org_id FROM members").all().map((row) => row.org_id), [a.org.id], "a customer's rows carry its own id")
  third.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})
