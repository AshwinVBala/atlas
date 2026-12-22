import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { setup } from "./helpers.ts"

const PUBLIC_URL = "https://seyali-admin.internal.paraframes.org"

function library() {
  const t = setup()
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  const den = (token: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    t.app.request(`/api/den${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  let rpcId = 1
  const mcp = async (token: string, method: string, params: Record<string, unknown> = {}, notify = false) => {
    const response = await t.app.request("/mcp/agent", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: rpcId++ }) }),
    })
    return { status: response.status, body: response.status === 202 ? null : ((await response.json()) as { result?: Record<string, unknown>; error?: { message: string } }) }
  }
  const person = (email: string) => {
    const member = t.member(email)
    return { ...member, token: issueKey(t.db, { memberId: member.record.id, kind: "personal", name: "desktop" }).secret }
  }
  return { t, den, mcp, person }
}

const SKILL = "---\nname: release-notes\ndescription: Write release notes from merged PRs\n---\n\nRead the merged pull requests and summarize them.\n"

test("a skill published from the desktop is private until shared, then reaches the people it is shared with", async () => {
  const { t, den, person } = library()
  const author = person("author@paraframes.org")
  const teammate = person("teammate@paraframes.org")
  const outsider = person("outsider@paraframes.org")

  const created = await den(author.token, "/v1/plugins", {
    method: "POST",
    body: { name: "Release tools", description: "Release helpers", orgWide: false, components: [{ type: "skill", input: { rawSourceText: SKILL, metadata: { name: "Release notes" } } }] },
  })
  assert.equal(created.status, 201)
  const { item } = (await created.json()) as { item: { id: string } }
  const names = async (token: string) => ((await (await den(token, "/v1/me/library")).json()) as { items: { id: string }[] }).items.map((entry) => entry.id)
  assert.deepEqual(await names(author.token), [item.id])
  assert.deepEqual(await names(teammate.token), [], "private until shared")

  const group = (await (await t.admin("POST", "/groups", { name: "Release" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${group.group.id}/members`, { members: [teammate.record.id] })
  const shared = await den(author.token, `/v1/plugins/${item.id}/access`, { method: "POST", body: { teamId: group.group.id, role: "viewer" } })
  assert.equal(shared.status, 201)
  assert.deepEqual(await names(teammate.token), [item.id])
  assert.deepEqual(await names(outsider.token), [])
  assert.equal((await den(teammate.token, `/v1/plugins/${item.id}/archive`, { method: "POST" })).status, 403, "only the owner changes it")

  const resolved = (await (await den(teammate.token, `/v1/plugins/${item.id}/resolved`)).json()) as { items: { configObject: { objectType: string; currentRelativePath: string; latestVersion: { rawSourceText: string } } }[] }
  assert.equal(resolved.items[0]?.configObject.objectType, "skill")
  assert.equal(resolved.items[0]?.configObject.currentRelativePath, "skills/release-notes/SKILL.md")
  assert.equal(resolved.items[0]?.configObject.latestVersion.rawSourceText, SKILL)

  await den(author.token, `/v1/plugins/${item.id}/access`, { method: "POST", body: { orgWide: true, role: "viewer" } })
  assert.deepEqual(await names(outsider.token), [item.id], "shared with everyone")
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }
  assert.ok(["library.plugin_created", "library.shared"].every((action) => audit.data.some((row) => row.action === action)))
})

test("the library MCP server serves the skill index, skill bodies and tools to engines", async () => {
  const { den, mcp, person } = library()
  const author = person("author@paraframes.org")
  const minted = (await (await den(author.token, "/v1/mcp/token", { method: "POST", body: { scopes: ["mcp:read", "mcp:write"] } })).json()) as { token: string; resource: string; organizationId: string; expiresAt: string }
  assert.equal(minted.resource, `${PUBLIC_URL}/mcp`)
  assert.ok(minted.token && minted.expiresAt && minted.organizationId)

  const init = await mcp(minted.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  assert.equal(init.body?.result?.protocolVersion, "2025-06-18")
  assert.equal((await mcp(minted.token, "notifications/initialized", {}, true)).status, 202)

  const create = await mcp(minted.token, "tools/call", { name: "create_skill", arguments: { name: "Deploy checklist", description: "Steps before a deploy", content: "Check the dashboards first." } })
  const payload = JSON.parse(String((create.body?.result?.content as { text: string }[])[0]?.text)) as { schemaVersion: string; mode: string; pluginId: string; skillId: string; libraryUrl: string }
  assert.deepEqual([payload.schemaVersion, payload.mode, payload.libraryUrl], ["1", "created", `${PUBLIC_URL}/#library`])

  const index = await mcp(minted.token, "resources/read", { uri: "skill://index.json", _meta: { "io.openwork/skills": { known: {} } } })
  const listed = JSON.parse(String((index.body?.result?.contents as { text: string }[])[0]?.text)) as { $schema: string; skills: { name: string; capability: string; url: string; digest: string }[] }
  assert.equal(listed.$schema, "https://schemas.agentskills.io/discovery/0.2.0/schema.json")
  const [skill] = listed.skills
  assert.equal(skill?.name, "deploy-checklist")
  assert.match(skill?.capability ?? "", /^plugin:plg_[^:]+:deploy-checklist$/)

  const body = await mcp(minted.token, "resources/read", { uri: skill?.url })
  const markdown = String((body.body?.result?.contents as { text: string }[])[0]?.text)
  assert.match(markdown, /^---\nname: deploy-checklist\n/)
  assert.equal(`sha256:${createHash("sha256").update(markdown, "utf8").digest("hex")}`, skill?.digest, "the digest matches the body")

  const tools = ((await mcp(minted.token, "tools/list")).body?.result?.tools as { name: string }[]).map((tool) => tool.name)
  assert.deepEqual(tools, ["list_skills", "search_capabilities", "get_skill", "execute_capability", "create_skill", "update_skill", "prepare_app", "create_app", "update_app", "read_app", "read_app_data", "write_app_data"])
  const got = await mcp(minted.token, "tools/call", { name: "get_skill", arguments: { name: skill?.capability } })
  assert.equal((got.body?.result?.content as { text: string }[])[0]?.text, markdown)
})

test("other people cannot see or change a private skill through MCP, and archiving removes a skill from the index", async () => {
  const { den, mcp, person } = library()
  const author = person("author@paraframes.org")
  const other = person("other@paraframes.org")
  await mcp(author.token, "tools/call", { name: "create_skill", arguments: { name: "Secret sauce", description: "Private", content: "Mine." } })
  const index = async (token: string) => JSON.parse(String(((await mcp(token, "resources/read", { uri: "skill://index.json" })).body?.result?.contents as { text: string }[])[0]?.text)) as { skills: { capability: string }[] }
  const capability = (await index(author.token)).skills[0]?.capability ?? ""
  assert.deepEqual((await index(other.token)).skills, [])
  const denied = await mcp(other.token, "tools/call", { name: "update_skill", arguments: { name: capability, content: "Hijacked" } })
  assert.equal(denied.body?.result?.isError, true)
  assert.equal((await mcp(other.token, "resources/read", { uri: `skill://${capability.split(":")[1]}/secret-sauce/SKILL.md` })).body?.error?.message.startsWith("Resource not found"), true)

  const mine = (await (await den(author.token, "/v1/me/library")).json()) as { items: { id: string }[] }
  await den(author.token, `/v1/plugins/${mine.items[0]?.id}/archive`, { method: "POST" })
  assert.deepEqual((await index(author.token)).skills, [])
  assert.equal((await mcp("sey_wrong", "tools/list")).status, 401)
})

test("library managers add and share org skills from the console", async () => {
  const { t, mcp, person } = library()
  const created = await t.admin("POST", "/library", {
    name: "Code review",
    description: "House review checklist",
    orgWide: true,
    components: [{ type: "skill", input: { rawSourceText: "Check tests and naming.", metadata: { name: "Code review", description: "House review checklist" } } }],
  })
  assert.equal(created.status, 201)
  const dev = person("dev@paraframes.org")
  const index = JSON.parse(String(((await mcp(dev.token, "resources/read", { uri: "skill://index.json" })).body?.result?.contents as { text: string }[])[0]?.text)) as { skills: { name: string }[] }
  assert.deepEqual(index.skills.map((skill) => skill.name), ["code-review"])
  const listing = (await (await t.admin("GET", "/library")).json()) as { plugins: { owner: string; access: { orgWide: boolean }[] }[] }
  assert.equal(listing.plugins[0]?.owner, "owner@paraframes.org")
  assert.equal(listing.plugins[0]?.access[0]?.orgWide, true)
  const member = t.member("plain@paraframes.org")
  const memberAdminKey = issueKey(t.db, { memberId: member.record.id, kind: "admin", name: "x" }).secret
  assert.equal((await t.admin("GET", "/library", undefined, memberAdminKey)).status, 403, "needs library.manage")
})
