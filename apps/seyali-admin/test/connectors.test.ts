import assert from "node:assert/strict"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { setup } from "./helpers.ts"

const PUBLIC_URL = "https://seyali-admin.internal.paraframes.org"
const WIKI = "https://wiki.mcp.internal.paraframes.org/mcp"

function connectors() {
  const t = setup()
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  t.network.handlers.push((url, init) => {
    if (url !== WIKI) return undefined
    const auth = new Headers(init.headers).get("authorization")
    return Response.json({ jsonrpc: "2.0", id: 1, result: { seenAuthorization: auth } }, { headers: { "mcp-session-id": "wiki-session" } })
  })
  const person = (email: string, role?: "admin") => {
    const member = t.member(email, role ? { role } : {})
    return { ...member, token: issueKey(t.db, { memberId: member.record.id, kind: "personal", name: "desktop" }).secret }
  }
  const den = (token: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    t.app.request(`/api/den${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  const proxy = (token: string, id: string) =>
    t.app.request(`/mcp/connections/${id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
  const servers = async (token: string) => {
    const response = await t.app.request("/mcp/agent", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "openwork://connect/mcp-servers/index.json" } }),
    })
    const body = (await response.json()) as { result: { contents: { text: string }[] } }
    return (JSON.parse(String(body.result.contents[0]?.text)) as { servers: { connectionId: string; url: string; exposeDirectly: boolean }[] }).servers
  }
  return { t, person, den, proxy, servers }
}

test("connectors are internal only: nothing is allowed until connector domains are listed, and only within them", async () => {
  const { t, person, den } = connectors()
  const admin = person("admin@paraframes.org", "admin")
  const create = (url: string) => den(admin.token, "/v1/mcp-connections", { method: "POST", body: { name: "Wiki", url, authType: "none", credentialMode: "shared" } })
  assert.equal((await create(WIKI)).status, 400, "no connector domains yet")
  updateSettings(t.db, { collaboration: { connectorDomains: ["mcp.internal.paraframes.org"] } })
  assert.equal((await create("https://mcp.slack.com/mcp")).status, 400, "outside services are refused")
  assert.equal((await create(WIKI)).status, 201)
  const member = person("dev@paraframes.org")
  assert.equal((await den(member.token, "/v1/mcp-connections", { method: "POST", body: { name: "Mine", url: WIKI } })).status, 403, "members cannot add connectors")
})

test("a shared-key connector reaches engines through the console, which adds the key", async () => {
  const { t, person, den, proxy, servers } = connectors()
  updateSettings(t.db, { collaboration: { connectorDomains: ["mcp.internal.paraframes.org"] } })
  const admin = person("admin@paraframes.org", "admin")
  const { id } = (await (await den(admin.token, "/v1/mcp-connections", { method: "POST", body: { name: "Wiki", url: WIKI, authType: "apikey", credentialMode: "shared", apiKey: "wiki-secret" } })).json()) as { id: string }
  const dev = person("dev@paraframes.org")

  const listed = (await (await den(dev.token, "/v1/mcp-connections?scope=usable")).json()) as { connections: { id: string; connectedForMe: boolean; exposeDirectly: boolean }[] }
  assert.deepEqual(listed.connections.map((connection) => [connection.id, connection.connectedForMe, connection.exposeDirectly]), [[id, true, true]])
  assert.deepEqual(await servers(dev.token), [{ connectionId: id, name: "Wiki", description: "", url: `${PUBLIC_URL}/mcp/connections/${id}`, exposeDirectly: true }])

  const forwarded = await proxy(dev.token, id)
  assert.equal(forwarded.status, 200)
  assert.equal(forwarded.headers.get("mcp-session-id"), "wiki-session")
  assert.equal(((await forwarded.json()) as { result: { seenAuthorization: string } }).result.seenAuthorization, "Bearer wiki-secret", "the connector sees its own key, never the member's")

  updateSettings(t.db, { collaboration: { connectorDomains: ["other.internal.paraframes.org"] } })
  assert.equal((await proxy(dev.token, id)).status, 400, "removing the domain stops the connector")
})

test("per-person connectors wait for each person's key, and connectors shared with a group stay out of reach for others", async () => {
  const { t, person, den, proxy, servers } = connectors()
  updateSettings(t.db, { collaboration: { connectorDomains: ["mcp.internal.paraframes.org"] } })
  const admin = person("admin@paraframes.org", "admin")
  const dev = person("dev@paraframes.org")
  const outsider = person("outsider@paraframes.org")
  const group = (await (await t.admin("POST", "/groups", { name: "Docs" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${group.group.id}/members`, { members: [dev.record.id] })
  const { id } = (await (await den(admin.token, "/v1/mcp-connections", {
    method: "POST",
    body: { name: "Wiki", url: WIKI, authType: "apikey", credentialMode: "per_member", access: { orgWide: false, teamIds: [group.group.id] } },
  })).json()) as { id: string }

  assert.deepEqual(await servers(dev.token), [], "not offered until the person adds a key")
  assert.equal((await proxy(dev.token, id)).status, 403)
  assert.equal((await den(dev.token, `/v1/mcp-connections/${id}/my-credential`, { method: "PUT", body: { apiKey: "dev-wiki-key" } })).status, 204)
  assert.equal((await servers(dev.token)).length, 1)
  assert.equal(((await (await proxy(dev.token, id)).json()) as { result: { seenAuthorization: string } }).result.seenAuthorization, "Bearer dev-wiki-key")

  assert.equal((await proxy(outsider.token, id)).status, 404)
  assert.deepEqual(await servers(outsider.token), [])
  await den(dev.token, `/v1/mcp-connections/${id}/disconnect-my-account`, { method: "POST" })
  assert.deepEqual(await servers(dev.token), [])
})
