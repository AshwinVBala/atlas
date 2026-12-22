import assert from "node:assert/strict"
import { test } from "node:test"
import { MCP_APP_MAX_HTML_BYTES, mcpAppIdSchema, mcpAppSummarySchema, parseMcpAppResourceUri } from "@openwork/types/mcp-app"
import { z } from "zod"
import { compileArtifact } from "../src/artifact-compiler.ts"
import { applyRetention, placeLegalHold } from "../src/compliance.ts"
import { issueKey } from "../src/identity.ts"
import { now } from "../src/ids.ts"
import { updateSettings } from "../src/settings.ts"
import { PUBLIC_URL, setup } from "./helpers.ts"

const WIKI = "https://wiki.mcp.internal.paraframes.org/mcp"
const DAY = 86_400_000

const TRACKER = {
  title: "Request tracker",
  description: "Equipment requests",
  textFallback: "A list of equipment requests with their status.",
  reactSource: `import { useEffect, useState } from "react"
export default function App({ storage }: { storage: { read(c: string): Promise<{ rows: { id: string }[] }> } }) {
  const [count, setCount] = useState(0)
  useEffect(() => { void storage.read("requests").then((data) => setCount(data.rows.length)) }, [storage])
  return <p>{count} requests</p>
}`,
  cssSource: "p { font-weight: 600; }",
  storage: {
    collections: [
      {
        name: "requests",
        fields: [
          { name: "item", type: "text", required: true },
          { name: "status", type: "text", options: ["open", "done"] },
          { name: "cost", type: "number" },
        ],
      },
    ],
  },
}

const ServerIndex = z.object({
  schemaVersion: z.literal("openwork.connect/mcp-servers/1"),
  servers: z
    .array(
      z.object({
        connectionId: z.string().min(1).max(160),
        name: z.string().min(1).max(255),
        description: z.string().max(1_024).nullable(),
        url: z.string().url(),
        exposeDirectly: z.boolean().optional(),
      }),
    )
    .max(100),
})

const BuiltCatalog = z.object({
  apps: z.array(
    z
      .object({
        connectionId: mcpAppIdSchema,
        serverName: z.string(),
        toolName: z.literal("open_app"),
        projectedToolName: z.string(),
        resourceUri: z.string(),
        title: z.string(),
        description: z.string().nullable(),
        pluginId: z.string(),
        pluginName: z.string(),
        requiresApproval: z.boolean(),
        isOwner: z.boolean(),
        canDelete: z.boolean(),
      })
      .refine((entry) => parseMcpAppResourceUri(entry.resourceUri)?.appId === entry.connectionId && entry.projectedToolName === `${entry.serverName}_open_app`),
  ),
})

type Rpc = { status: number; body: { result?: Record<string, unknown> & { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> }; error?: { message: string } } | null }

function artifacts() {
  const t = setup()
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  const person = (email: string, role?: "admin") => {
    const member = t.member(email, role ? { role } : {})
    return {
      ...member,
      token: issueKey(t.db, { memberId: member.record.id, kind: "personal", name: "desktop" }).secret,
      cookie: `seyali_session=${issueKey(t.db, { memberId: member.record.id, kind: "session", name: "console" }).secret}`,
    }
  }
  const rpc = async (token: string, path: string, method: string, params: unknown = {}): Promise<Rpc> => {
    const response = await t.app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-openwork-mcp-client-capabilities": "mcp-app-host-v1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? (JSON.parse(text) as Rpc["body"]) : null }
  }
  const tool = async (token: string, name: string, args: unknown) => (await rpc(token, "/mcp/agent", "tools/call", { name, arguments: args })).body?.result ?? {}
  const appServer = (token: string, appId: string, method: string, params: unknown = {}) => rpc(token, `/mcp/agent/connections/${appId}`, method, params)
  const den = async (token: string, path: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await t.app.request(`/api/den${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text()
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }
  const index = async (token: string) => {
    const read = await rpc(token, "/mcp/agent", "resources/read", { uri: "openwork://connect/mcp-servers/index.json" })
    const contents = read.body?.result?.contents
    assert.ok(Array.isArray(contents))
    return ServerIndex.parse(JSON.parse(String(z.object({ text: z.string() }).parse(contents[0]).text))).servers
  }
  const catalog = async (token: string) => BuiltCatalog.parse((await den(token, "/v1/mcp-apps")).body).apps
  const create = async (token: string, input: Record<string, unknown> = TRACKER) => {
    const result = await tool(token, "create_app", input)
    assert.notEqual(result.isError, true, JSON.stringify(result.content))
    return mcpAppSummarySchema.parse(z.object({ app: z.unknown() }).parse(result.structuredContent).app)
  }
  const page = (path: string, cookie?: string, init: { method?: string; body?: unknown; csrf?: boolean } = {}) =>
    t.app.request(path, {
      method: init.method ?? "GET",
      headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", ...(init.csrf ? { "x-seyali-csrf": "1" } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  return { t, person, rpc, tool, appServer, den, index, catalog, create, page }
}

function wikiConnector(t: ReturnType<typeof setup>) {
  updateSettings(t.db, { collaboration: { connectorDomains: ["mcp.internal.paraframes.org"] } })
  t.network.handlers.push((url, init, body) => {
    if (url !== WIKI) return undefined
    const message = z.object({ id: z.number().optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() }).parse(body)
    if (message.id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: { "mcp-session-id": "wiki-session" } })
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "wiki", version: "1" } })
    if (message.method === "tools/list")
      return reply({
        tools: [
          { name: "search_pages", description: "Search", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
          { name: "create_page", description: "Create", inputSchema: { type: "object", properties: { title: { type: "string" } } } },
        ],
      })
    const auth = new Headers(init.headers).get("authorization")
    return reply({ content: [{ type: "text", text: `called ${String(message.params?.name)} as ${auth}` }] })
  })
}

test("the compiler bundles React into one offline page under the size limit, deterministically", async () => {
  const first = await compileArtifact({ title: "First", reactSource: TRACKER.reactSource, cssSource: TRACKER.cssSource })
  const second = await compileArtifact({ title: "Second", reactSource: TRACKER.reactSource, cssSource: TRACKER.cssSource })
  assert.ok(first.htmlBytes < MCP_APP_MAX_HTML_BYTES)
  assert.doesNotMatch(first.html, /<script[^>]+src=|<link[^>]+href=|@import|url\(\s*["']?https?:/i, "nothing loads from the network")
  assert.match(first.html, /connect-src 'none'/)
  assert.equal(second.html, first.html.replace("<title>First</title>", "<title>Second</title>"), "two builds of the same source are identical")
  assert.equal(first.sourceDigest, second.sourceDigest)
  assert.match(first.resourceDigest, /^sha256:[a-f0-9]{64}$/)
})

test("create_app returns the summary and launch the desktop expects, and the app serves open_app with its page", async () => {
  const { person, tool, create, appServer } = artifacts()
  const owner = person("owner-dev@paraframes.org")
  const raw = await tool(owner.token, "create_app", TRACKER)
  const app = await create(owner.token)
  const launch = z.object({ connectionId: z.string(), toolName: z.literal("open_app"), resourceUri: z.string(), arguments: z.object({ input: z.object({}) }) })
  assert.equal(launch.parse(z.object({ launch: z.unknown() }).parse(raw.structuredContent).launch).toolName, "open_app")
  assert.deepEqual(launch.parse(z.object({ "openwork/mcpApp": z.unknown() }).parse(raw._meta)["openwork/mcpApp"]), z.object({ launch: z.unknown() }).parse(raw.structuredContent).launch)
  assert.equal(parseMcpAppResourceUri(app.resourceUri)?.revisionId, app.revisionId)
  assert.equal(app.serverPath, `/mcp/agent/connections/${app.appId}`)

  const init = await appServer(owner.token, app.appId, "initialize", { protocolVersion: "2025-06-18" })
  assert.deepEqual(z.object({ capabilities: z.object({ extensions: z.record(z.string(), z.unknown()) }) }).parse(init.body?.result).capabilities.extensions, { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } })
  const listed = z.object({ tools: z.array(z.object({ name: z.string(), annotations: z.record(z.string(), z.unknown()), _meta: z.object({ ui: z.object({ resourceUri: z.string().optional(), visibility: z.array(z.string()) }) }) })) }).parse((await appServer(owner.token, app.appId, "tools/list")).body?.result).tools
  const open = listed.find((item) => item.name === "open_app")
  assert.equal(open?._meta.ui.resourceUri, app.resourceUri)
  assert.ok(open?._meta.ui.visibility.includes("app"))
  assert.equal(open?.annotations.readOnlyHint, true)
  assert.equal(listed.find((item) => item.name === "storage_write")?.annotations.readOnlyHint, false, "writes need approval")

  const read = z.object({ contents: z.array(z.object({ uri: z.string(), mimeType: z.string(), text: z.string() })) }).parse((await appServer(owner.token, app.appId, "resources/read", { uri: app.resourceUri })).body?.result)
  assert.equal(read.contents.length, 1)
  assert.equal(read.contents[0]?.mimeType, "text/html;profile=mcp-app")
  assert.match(read.contents[0]?.text ?? "", /^<!doctype html>/)

  const opened = (await appServer(owner.token, app.appId, "tools/call", { name: "open_app", arguments: { input: {} } })).body?.result
  assert.deepEqual(opened?._meta, { "openwork/storage": { available: true, collections: ["requests"] } })
})

test("an artifact is private to its owner until it is shared with a group", async () => {
  const { t, person, index, catalog, create, appServer, den } = artifacts()
  const owner = person("maker@paraframes.org")
  const teammate = person("teammate@paraframes.org")
  const app = await create(owner.token)

  const ownerServers = await index(owner.token)
  assert.deepEqual(ownerServers, [{ connectionId: app.appId, name: TRACKER.title, description: TRACKER.description, url: `${PUBLIC_URL}/mcp/agent/connections/${app.appId}` }])
  assert.deepEqual((await catalog(owner.token)).map((entry) => [entry.connectionId, entry.isOwner, entry.canDelete, entry.requiresApproval]), [[app.appId, true, true, false]])
  assert.deepEqual(await index(teammate.token), [])
  assert.deepEqual(await catalog(teammate.token), [])
  assert.equal((await appServer(teammate.token, app.appId, "tools/list")).status, 404)

  const group = (await (await t.admin("POST", "/groups", { name: "Ops" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${group.group.id}/members`, { members: [teammate.record.id] })
  assert.equal((await den(owner.token, `/v1/plugins/${app.pluginId}/access`, { method: "POST", body: { teamId: group.group.id } })).status, 201)
  assert.deepEqual((await index(teammate.token)).map((server) => server.connectionId), [app.appId])
  assert.deepEqual((await catalog(teammate.token)).map((entry) => [entry.connectionId, entry.isOwner, entry.canDelete]), [[app.appId, false, false]])
  assert.equal((await appServer(teammate.token, app.appId, "tools/list")).status, 200)
  assert.equal((await den(teammate.token, `/v1/config-objects/${app.appId}/delete`, { method: "POST", body: {} })).status, 403, "viewers cannot delete")
})

test("update_app needs the current revision, and compile errors reach the agent", async () => {
  const { person, tool, create } = artifacts()
  const owner = person("editor@paraframes.org")
  const app = await create(owner.token)
  const update = { ...TRACKER, appId: app.appId, title: "Request tracker v2" }
  const updated = await tool(owner.token, "update_app", { ...update, expectedRevisionId: app.revisionId })
  assert.notEqual(updated.isError, true)
  const next = mcpAppSummarySchema.parse(z.object({ app: z.unknown() }).parse(updated.structuredContent).app)
  assert.notEqual(next.revisionId, app.revisionId)
  assert.equal(next.appId, app.appId)

  const stale = await tool(owner.token, "update_app", { ...update, expectedRevisionId: app.revisionId })
  assert.equal(stale.isError, true)
  assert.match(stale.content?.[0]?.text ?? "", /changed since you read it/)

  const read = z.object({ app: z.object({ revisionId: z.string() }), reactSource: z.string() }).parse((await tool(owner.token, "read_app", { appId: app.appId })).structuredContent)
  assert.equal(read.app.revisionId, next.revisionId)

  const badImport = await tool(owner.token, "create_app", { ...TRACKER, reactSource: `import chart from "chart.js"\nexport default function App() { return <p>{String(chart)}</p> }` })
  assert.equal(badImport.isError, true)
  assert.match(badImport.content?.[0]?.text ?? "", /can import only react, react-dom and @modelcontextprotocol\/ext-apps.*"chart\.js"/)
  const broken = await tool(owner.token, "create_app", { ...TRACKER, reactSource: "export default function App() { return <p> }" })
  assert.match(broken.content?.[0]?.text ?? "", /artifact\.tsx:1:/)
  const published = await tool(owner.token, "create_app", { ...TRACKER, public: true })
  assert.match(published.content?.[0]?.text ?? "", /does not publish artifacts outside your organization/)
})

test("saved rows round-trip through the app and the agent, stop under zero data retention, and expire with the owner's retention", async () => {
  const { t, person, tool, create, appServer } = artifacts()
  const owner = person("keeper@paraframes.org")
  const app = await create(owner.token)
  const write = async (args: Record<string, unknown>) => (await appServer(owner.token, app.appId, "tools/call", { name: "storage_write", arguments: args })).body?.result ?? {}
  const inserted = await write({ collection: "requests", action: "insert", values: { item: "Laptop", status: "open", cost: 1200 } })
  const rowId = z.object({ id: z.string() }).parse(inserted.structuredContent).id
  assert.equal((await write({ collection: "requests", action: "insert", values: { status: "open" } })).isError, true, "required fields are enforced")
  assert.equal((await write({ collection: "requests", action: "insert", values: { item: "Desk", status: "lost" } })).isError, true, "options are enforced")

  const viaAgent = await tool(owner.token, "write_app_data", { appId: app.appId, collection: "requests", action: "update", id: rowId, values: { status: "done" } })
  assert.notEqual(viaAgent.isError, true, JSON.stringify(viaAgent.content))
  const rows = z.object({ total: z.number(), rows: z.array(z.object({ id: z.string(), values: z.record(z.string(), z.unknown()), mine: z.boolean(), createdBy: z.string() })) })
  const read = rows.parse((await tool(owner.token, "read_app_data", { appId: app.appId, collection: "requests" })).structuredContent)
  assert.deepEqual(read.rows.map((row) => [row.id, row.values, row.mine, row.createdBy]), [[rowId, { item: "Laptop", status: "done", cost: 1200 }, true, "keeper@paraframes.org"]])
  const appRead = rows.parse((await appServer(owner.token, app.appId, "tools/call", { name: "storage_read", arguments: { collection: "requests", where: { status: "done" } } })).body?.result?.structuredContent)
  assert.equal(appRead.total, 1)

  placeLegalHold(t.db, { memberId: owner.record.id, reason: "Investigation" })
  assert.equal(applyRetention(t.db, now() + 400 * DAY).artifactRows, 0, "held rows stay")

  const otherOwner = person("other-keeper@paraframes.org")
  const second = await create(otherOwner.token)
  await appServer(otherOwner.token, second.appId, "tools/call", { name: "storage_write", arguments: { collection: "requests", action: "insert", values: { item: "Chair" } } })
  assert.equal(applyRetention(t.db, now() + 30 * DAY).artifactRows, 0, "within the period")
  assert.equal(applyRetention(t.db, now() + 400 * DAY).artifactRows, 1, "older than the owner's transcript period")

  updateSettings(t.db, { zeroDataRetention: true })
  const refused = await write({ collection: "requests", action: "insert", values: { item: "Monitor" } })
  assert.equal(refused.isError, true)
  assert.match(refused.content?.[0]?.text ?? "", /zero data retention/)
  const opened = (await appServer(owner.token, app.appId, "tools/call", { name: "open_app", arguments: {} })).body?.result
  assert.deepEqual(opened?._meta, { "openwork/storage": { available: false, collections: ["requests"] } })
})

test("a connector tool runs with the viewer's own key, and viewers without the connector are refused", async () => {
  const { t, person, tool, den, create, appServer } = artifacts()
  wikiConnector(t)
  const admin = person("admin@paraframes.org", "admin")
  const owner = person("builder@paraframes.org")
  const viewer = person("viewer@paraframes.org")
  const outsider = person("outsider@paraframes.org")
  const group = (await (await t.admin("POST", "/groups", { name: "Docs" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${group.group.id}/members`, { members: [owner.record.id, viewer.record.id] })
  const connection = z.object({ id: z.string() }).parse(
    (await den(admin.token, "/v1/mcp-connections", { method: "POST", body: { name: "Wiki", url: WIKI, authType: "apikey", credentialMode: "per_member", access: { orgWide: false, teamIds: [group.group.id] } } })).body,
  )
  await den(owner.token, `/v1/mcp-connections/${connection.id}/my-credential`, { method: "PUT", body: { apiKey: "owner-key" } })
  await den(viewer.token, `/v1/mcp-connections/${connection.id}/my-credential`, { method: "PUT", body: { apiKey: "viewer-key" } })

  const unsupported = await tool(owner.token, "create_app", { ...TRACKER, tools: [{ name: "run_report", description: "Report", capability: "workflow:weekly" }] })
  assert.match(unsupported.content?.[0]?.text ?? "", /connector tools only/)
  const prepared = z.object({ tools: z.array(z.object({ name: z.string(), kind: z.string(), readOnly: z.boolean() })), starter: z.object({ reactSource: z.string() }) }).parse(
    (
      await tool(owner.token, "prepare_app", {
        title: "Wiki search",
        tools: [
          { name: "search", description: "Search the wiki", capability: `connector:${connection.id}/search_pages` },
          { name: "add_page", description: "Add a page", capability: `connector:${connection.id}/create_page` },
        ],
      })
    ).structuredContent,
  )
  assert.deepEqual(prepared.tools.map((item) => [item.name, item.kind, item.readOnly]), [["search", "mcp", true], ["add_page", "mcp", false]])

  const app = await create(owner.token, {
    title: "Wiki search",
    textFallback: "Search the wiki",
    reactSource: prepared.starter.reactSource,
    tools: [
      { name: "search", description: "Search the wiki", capability: `connector:${connection.id}/search_pages` },
      { name: "add_page", description: "Add a page", capability: `connector:${connection.id}/create_page` },
    ],
  })
  await den(owner.token, `/v1/plugins/${app.pluginId}/access`, { method: "POST", body: { orgWide: true } })
  const listed = z.object({ tools: z.array(z.object({ name: z.string(), annotations: z.record(z.string(), z.unknown()) })) }).parse((await appServer(viewer.token, app.appId, "tools/list")).body?.result).tools
  assert.equal(listed.find((item) => item.name === "search")?.annotations.readOnlyHint, true)
  assert.notEqual(listed.find((item) => item.name === "add_page")?.annotations.readOnlyHint, true, "a writing tool asks for approval")

  const called = await appServer(viewer.token, app.appId, "tools/call", { name: "search", arguments: { q: "vpn" } })
  assert.equal(called.body?.result?.content?.[0]?.text, "called search_pages as Bearer viewer-key")
  const refused = await appServer(outsider.token, app.appId, "tools/call", { name: "search", arguments: { q: "vpn" } })
  assert.equal(refused.body?.result?.isError, true)
  assert.match(refused.body?.result?.content?.[0]?.text ?? "", /connector you cannot use/)
})

test("org links open in the browser for signed-in members with access only, and public sharing is unavailable", async () => {
  const { person, den, create, page } = artifacts()
  const owner = person("sharer@paraframes.org")
  const stranger = person("stranger@paraframes.org")
  const app = await create(owner.token)
  assert.deepEqual((await den(owner.token, `/v1/mcp-apps/${app.appId}/share-link`)).body, { url: `${PUBLIC_URL}/artifacts/${app.appId}` })
  assert.equal((await den(owner.token, `/v1/mcp-apps/${app.appId}/public-sharing`)).status, 403)
  assert.equal((await den(owner.token, `/v1/mcp-apps/${app.appId}/public-sharing`, { method: "PUT", body: { public: true, expectedRevisionId: app.revisionId } })).status, 403)
  assert.deepEqual((await den(owner.token, "/v1/apps")).body, { enabled: false, sharingEnabled: false, items: [] })
  assert.deepEqual(z.object({ features: z.record(z.string(), z.boolean()) }).parse((await den(owner.token, "/v1/org")).body).features, { artifactShareLinks: true, artifactStorage: true, artifactWindows: true })

  const anonymous = await page(`/artifacts/${app.appId}`)
  assert.equal(anonymous.status, 302)
  assert.equal(anonymous.headers.get("location"), `/auth/login?return_to=${encodeURIComponent(`/artifacts/${app.appId}`)}`)
  assert.equal((await page(`/artifacts/${app.appId}`, stranger.cookie)).status, 403)
  assert.equal((await page(`/artifacts/${app.appId}/frame`, stranger.cookie)).status, 404)

  const shell = await page(`/artifacts/${app.appId}`, owner.cookie)
  assert.equal(shell.status, 200)
  const html = await shell.text()
  assert.match(html, /<iframe id="artifact"[^>]*sandbox="allow-scripts"/)
  assert.match(html, /src="\/ui\/artifact-host\.js"/)
  const frame = await page(`/artifacts/${app.appId}/frame`, owner.cookie)
  assert.match(frame.headers.get("content-security-policy") ?? "", /^sandbox allow-scripts; default-src 'none'.*frame-ancestors 'self'$/)
  assert.equal(frame.headers.get("x-frame-options"), "SAMEORIGIN")

  const call = { method: "tools/call", params: { name: "storage_read", arguments: { collection: "requests" } } }
  assert.equal((await page(`/artifacts/${app.appId}/rpc`, owner.cookie, { method: "POST", body: call })).status, 403, "writes from the page need the CSRF header")
  const answered = await page(`/artifacts/${app.appId}/rpc`, owner.cookie, { method: "POST", body: call, csrf: true })
  assert.equal(z.object({ result: z.object({ structuredContent: z.object({ total: z.number() }) }) }).parse(await answered.json()).result.structuredContent.total, 0)
  assert.equal((await page(`/artifacts/${app.appId}/rpc`, stranger.cookie, { method: "POST", body: call, csrf: true })).status, 404)
})

test("deleting an artifact removes it from every catalog, and the console lists artifacts for library managers", async () => {
  const { t, person, den, index, catalog, create, appServer } = artifacts()
  const owner = person("cleaner@paraframes.org")
  const app = await create(owner.token)
  const listing = z.object({ artifacts: z.array(z.object({ id: z.string(), owner: z.string(), revisions: z.number() })) }).parse(await (await t.admin("GET", "/artifacts")).json())
  assert.deepEqual(listing.artifacts.map((item) => [item.id, item.owner, item.revisions]), [[app.appId, "cleaner@paraframes.org", 1]])
  const library = z.object({ plugins: z.array(z.object({ id: z.string() })) }).parse(await (await t.admin("GET", "/library")).json())
  assert.deepEqual(library.plugins, [], "artifact plugins stay out of the library page")

  assert.equal((await den(owner.token, `/v1/config-objects/${app.appId}/delete`, { method: "POST", body: {} })).status, 200)
  assert.deepEqual(await index(owner.token), [])
  assert.deepEqual(await catalog(owner.token), [])
  assert.equal((await appServer(owner.token, app.appId, "tools/list")).status, 404)
  assert.equal((await den(owner.token, `/v1/plugins/${app.pluginId}/access`)).status, 404)

  const again = await create(owner.token)
  assert.equal((await t.admin("DELETE", `/artifacts/${again.appId}`)).status, 204)
  assert.deepEqual(await catalog(owner.token), [])
})
