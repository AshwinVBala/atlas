import assert from "node:assert/strict"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { ipAllowed } from "../src/settings.ts"
import { globMatch } from "../src/policy.ts"
import { toCsv } from "../src/analytics.ts"
import { periodStart } from "../src/spend.ts"
import { engineStatements } from "../src/engine-policy.ts"
import { AgentPolicySchema } from "../src/policy.ts"
import { chat, setup } from "./helpers.ts"

test("custom roles granted through a group give exactly their permissions", async () => {
  const t = setup()
  const analyst = t.member("analyst@paraframes.org")
  const session = issueKey(t.db, { memberId: analyst.record.id, kind: "session", name: "console" }).secret
  assert.equal((await t.admin("GET", "/analytics/usage", undefined, session)).status, 403)

  const role = (await (await t.admin("POST", "/roles", { name: "Finance", permissions: ["analytics.read", "spend.manage"] })).json()) as { id: string }
  const finance = (await (await t.admin("POST", "/groups", { name: "Finance" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${finance.group.id}/members`, { members: [analyst.record.id] })
  await t.admin("POST", `/roles/${role.id}/assignments`, { subjectType: "group", subjectId: finance.group.id })

  assert.equal((await t.admin("GET", "/analytics/usage", undefined, session)).status, 200)
  assert.equal((await t.admin("PATCH", "/settings", { modelPrices: { "gpt-5": { input: 1, output: 8 } } }, session)).status, 200)
  const denied = await t.admin("PATCH", "/settings", { ipAllowlist: ["10.0.0.0/8"] }, session)
  assert.equal(denied.status, 403)
  assert.match(((await denied.json()) as { error: string }).error, /ipAllowlist/)
  assert.equal((await t.admin("POST", "/members", { email: "x@paraframes.org" }, session)).status, 403)
  assert.equal((await t.admin("POST", "/roles", { name: "Bad", permissions: ["owners.manage"] })).status, 400)
})

test("admins cannot change owners, and the last owner stays", async () => {
  const t = setup()
  const admin = t.member("admin@paraframes.org", { role: "admin" })
  const adminKey = issueKey(t.db, { memberId: admin.record.id, kind: "admin", name: "a" }).secret
  assert.equal((await t.admin("PATCH", `/members/${t.owner.id}`, { role: "member" }, adminKey)).status, 403)
  assert.equal((await t.admin("DELETE", `/members/${t.owner.id}`, undefined, adminKey)).status, 403)
  assert.equal((await t.admin("PATCH", `/members/${t.owner.id}`, { role: "admin" })).status, 409, "last owner")
  assert.equal((await t.admin("POST", "/providers", { name: "Rogue", kind: "openai", baseURL: "https://rogue.test/v1" }, adminKey)).status, 403, "model providers are owner-only")
})

test("domain capture limits who can join", async () => {
  const t = setup()
  const outsider = await t.admin("POST", "/members", { email: "someone@gmail.com" })
  assert.equal(outsider.status, 403)
  assert.equal((await t.admin("POST", "/members", { email: "new@paraframes.org" })).status, 201)
  assert.equal((await t.admin("POST", "/members", { email: "NEW@paraframes.org" })).status, 409)
})

test("secrets are never returned", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { dlp: { url: "http://dlp.test/x", secret: "s3cret" } })
  const body = JSON.stringify(await (await t.admin("GET", "/settings")).json()) + JSON.stringify(await (await t.admin("GET", "/providers")).json())
  assert.ok(!body.includes("s3cret") && !body.includes("upstream-secret"))
  assert.match(body, /"secret":"set"/)
})

test("every admin change is in the audit log, exportable as CSV and NDJSON", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  await t.admin("POST", `/members/${dev.record.id}/sign-out`)
  await t.admin("PATCH", "/settings", { orgName: "ParaFrames Inc" })
  const rows = ((await (await t.admin("GET", "/audit")).json()) as { data: { action: string; actor: string }[] }).data
  assert.deepEqual(
    rows.map((row) => row.action),
    ["member.signed_out_everywhere", "settings.updated"],
  )
  assert.equal(rows[0]?.actor, "owner@paraframes.org")
  const csv = await (await t.admin("GET", "/audit?format=csv")).text()
  assert.match(csv.split("\n")[0] ?? "", /^seq,ts,actor,action,target,detail,ip$/)
  const ndjson = await (await t.admin("GET", "/audit?format=ndjson")).text()
  assert.equal(ndjson.trim().split("\n").length, 2)
})

test("compliance export needs its own permission and is itself audited", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  const reviewer = t.member("review@paraframes.org")
  const role = (await (await t.admin("POST", "/roles", { name: "Reviewer", permissions: ["compliance.read"] })).json()) as { id: string }
  await t.admin("POST", `/roles/${role.id}/assignments`, { subjectType: "member", subjectId: reviewer.record.id })
  const session = issueKey(t.db, { memberId: reviewer.record.id, kind: "session", name: "c" }).secret

  const listed = (await (await t.admin("GET", `/compliance/transcripts?member=${dev.record.id}`, undefined, session)).json()) as {
    data: { request: { messages: { content: string }[] }; response: string }[]
  }
  assert.equal(listed.data[0]?.request.messages[0]?.content, "Refactor auth.ts")
  assert.equal(listed.data[0]?.response, "reply from qwen-coder")
  assert.equal((await t.admin("GET", "/compliance/transcripts?format=ndjson", undefined, session)).status, 403)
  assert.equal((await t.admin("GET", "/compliance/transcripts?format=ndjson")).status, 200)
  const audit = ((await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }).data
  assert.ok(audit.some((row) => row.action === "compliance.transcripts_read"))
})

test("usage analytics group by member, model, and group; coding metrics give cost per commit", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { modelPrices: { "qwen-coder": { input: 1, output: 2 } } })
  const dev = t.member("dev@paraframes.org")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  await t.seyali(dev.key, "/coding-events", { linesAdded: 120, linesAccepted: 100, commits: 2 })

  const byMember = ((await (await t.admin("GET", "/analytics/usage?groupBy=member")).json()) as { data: { key: string; requests: number; costUsd: number }[] }).data
  assert.deepEqual(byMember, [{ key: "dev@paraframes.org", requests: 2, members: 1, inputTokens: 2000, outputTokens: 1000, costUsd: 0.004, blocked: 0 }])
  const coding = ((await (await t.admin("GET", "/analytics/coding")).json()) as { data: Record<string, unknown>[] }).data
  assert.deepEqual(coding[0], { member: "dev@paraframes.org", linesAdded: 120, linesRemoved: 0, linesAccepted: 100, commits: 2, costUsd: 0.004, costPerCommit: 0.002, costPerAcceptedLine: 0.00004 })
  const adoption = (await (await t.admin("GET", "/analytics/adoption")).json()) as { activeSeats: number; days: { activeMembers: number }[] }
  assert.equal(adoption.activeSeats, 2)
  assert.equal(adoption.days[0]?.activeMembers, 1)
})

test("the Seyali CLI gets the strictest of its organization's and groups' agent rules", async () => {
  const t = setup()
  await t.admin("PUT", "/policies/agent", {
    shell: { default: "ask", rules: [{ pattern: "git status*", effect: "allow" }] },
    files: { deny: ["*.pem"] },
    browser: { enabled: true, allow: ["https://docs.paraframes.org/*"] },
    mcp: { allowedServers: ["jira", "wiki"] },
  })
  const interns = (await (await t.admin("POST", "/groups", { name: "Interns" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${interns.group.id}/policies/agent`, {
    shell: { default: "deny", rules: [{ pattern: "rm *", effect: "deny" }] },
    files: { deny: ["*.env*"], outsideWorkspace: "deny" },
    browser: { enabled: false },
    mcp: { allowedServers: ["wiki"] },
  })
  const intern = t.member("intern@paraframes.org")
  await t.admin("PUT", `/groups/${interns.group.id}/members`, { members: [intern.record.id] })
  await t.admin("PUT", "/policies/models", { defaultModel: "qwen-coder" })
  await t.admin("PATCH", "/settings", { collaboration: { connectorDomains: ["mcp.paraframes.org"], publicSharing: true } })

  const policy = (await (await t.seyali(intern.key, "/policy")).json()) as {
    policies: { action: string; resource: string; effect: string }[]
    defaultModel: string
    connectorDomains: string[]
    agent: { shell: { default: string }; files: { deny: string[] }; browser: { enabled: boolean }; mcp: { allowedServers: string[] } }
  }
  assert.equal(policy.defaultModel, "qwen-coder")
  assert.deepEqual(policy.connectorDomains, ["mcp.paraframes.org"])
  assert.equal("collaboration" in policy, false)
  const settings = (await (await t.admin("GET", "/settings")).json()) as { collaboration: unknown }
  assert.deepEqual(settings.collaboration, { connectorDomains: ["mcp.paraframes.org"] })
  assert.equal(policy.agent.shell.default, "deny")
  assert.deepEqual(policy.agent.files.deny, ["*.pem", "*.env*"])
  assert.equal(policy.agent.browser.enabled, false)
  assert.deepEqual(policy.agent.mcp.allowedServers, ["wiki"])
  const has = (action: string, resource: string, effect: string) =>
    policy.policies.some((statement) => statement.action === action && statement.resource === resource && statement.effect === effect)
  assert.ok(has("tool.use", "shell:*", "deny"))
  assert.ok(has("tool.use", "shell:rm *", "deny"))
  assert.ok(has("tool.use", "read:*.env*", "deny") && has("tool.use", "edit:*.pem", "deny"))
  assert.ok(has("tool.use", "external_directory:*", "deny"))
  assert.ok(has("tool.use", "webfetch:*", "deny"))
  assert.ok(has("mcp.use", "*", "deny") && has("mcp.use", "wiki", "allow") && !has("mcp.use", "jira", "allow"))
})

test("ask maps to a fresh approval every time; later rules override earlier ones", () => {
  const statements = engineStatements(AgentPolicySchema.parse({ shell: { default: "ask", rules: [{ pattern: "ls*", effect: "allow" }] } }))
  const shell = statements.filter((statement) => statement.resource.startsWith("shell:"))
  assert.deepEqual(shell, [
    { action: "tool.use", resource: "shell:*", effect: "allow" },
    { action: "experimental.tool.auto", resource: "shell:*", effect: "deny" },
    { action: "tool.use", resource: "shell:ls*", effect: "allow" },
    { action: "experimental.tool.auto", resource: "shell:ls*", effect: "allow" },
  ])
})

test("IP ranges, globs, CSV cells, and budget periods", () => {
  assert.ok(ipAllowed("10.1.2.3", ["10.0.0.0/8"]))
  assert.ok(!ipAllowed("11.1.2.3", ["10.0.0.0/8"]))
  assert.ok(ipAllowed("::1", ["::1"]))
  assert.ok(!ipAllowed("garbage", ["10.0.0.0/8"]))
  assert.ok(ipAllowed("anything", []), "an empty allowlist allows any address")
  assert.ok(globMatch("gpt-*", "GPT-5"))
  assert.ok(!globMatch("gpt-*", "my-gpt-5"))
  assert.equal(toCsv([{ a: "=SUM(A1)", b: -3, c: 'x,"y"' }]), "a,b,c\n'=SUM(A1),-3,\"x,\"\"y\"\"\"\n")
  const wednesday = Date.UTC(2026, 11, 23, 15)
  assert.equal(periodStart("day", wednesday), Date.UTC(2026, 11, 23))
  assert.equal(periodStart("week", wednesday), Date.UTC(2026, 11, 21))
  assert.equal(periodStart("month", wednesday), Date.UTC(2026, 11, 1))
})
