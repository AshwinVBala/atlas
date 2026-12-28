import assert from "node:assert/strict"
import { test } from "node:test"
import { accountRoutes } from "../src/account-api.ts"
import { appleRoutes } from "../src/apple.ts"
import { issueKey } from "../src/identity.ts"
import { PUBLIC_HOST_ROUTES, type PlatformAppOptions } from "../src/platform-app.ts"
import { createProvider, listProviders } from "../src/providers.ts"
import { staffRoutes } from "../src/staff-api.ts"
import { applicationForm, credentialsFor, dump, get, PLATFORM_UPSTREAM, platformSetup, PUBLIC_HOST, type CustomerSetup, type PlatformSetup } from "./platform-helpers.ts"

type Row = Record<string, unknown>

const MARKER_COLUMNS = new Set(["id", "email", "name", "applicant_email", "lead_email", "hash", "token", "company_name", "website", "domain", "title"])

function strings(snapshot: Record<string, Row[]>) {
  const all = new Set<string>()
  for (const rows of Object.values(snapshot)) for (const row of rows) for (const value of Object.values(row)) if (typeof value === "string") all.add(value)
  return all
}

function markersOf(target: Record<string, Row[]>, others: Record<string, Row[]>[]) {
  const known = new Set(others.flatMap((other) => [...strings(other)]))
  const markers = new Set<string>()
  for (const rows of Object.values(target))
    for (const row of rows)
      for (const [column, value] of Object.entries(row))
        if (typeof value === "string" && value.length >= 8 && (MARKER_COLUMNS.has(column) || column.endsWith("_id")) && !known.has(value)) markers.add(value)
  return markers
}

function idsOf(snapshot: Record<string, Row[]>) {
  const ids: string[] = []
  for (const [table, rows] of Object.entries(snapshot)) {
    if (table === "settings" || table === "schema_version") continue
    for (const row of rows.slice(0, 2)) for (const column of ["id", "hash", "command_id", "runner_id"]) if (typeof row[column] === "string") ids.push(String(row[column]))
  }
  return [...new Set(ids)]
}

async function readBody(response: Response, ms = 250) {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + ms
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) break
    let timer: NodeJS.Timeout | undefined
    const next = await Promise.race([reader.read(), new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), left)))])
    clearTimeout(timer)
    if (!next || next.done) break
    text += decoder.decode(next.value, { stream: true })
  }
  await reader.cancel().catch(() => undefined)
  return text
}

type Route = { method: string; path: string }

const ROUTE_CLASSES: Record<string, "customer" | "internal-only"> = {}
const CUSTOMER_ROUTES = `GET /healthz
GET /
GET /ui/:file
GET /api/runtime-config
GET /desktop/sign-in
GET /artifacts/:id
GET /artifacts/:id/frame
POST /artifacts/:id/rpc
POST /api/den/v1/auth/desktop-handoff/exchange
GET /api/den/v1/features
GET /api/den/v1/automation-runner/work
PUT /api/den/v1/automation-runner/inventory
GET /api/den/v1/automation-runners/events
PUT /api/den/v1/session-runners/sessions
POST /api/den/v1/remote-session-commands/:id/claim
POST /api/den/v1/remote-session-commands/:id/complete
POST /api/den/v1/remote-session-commands/:id/session
GET /api/den/v1/remote-session-requests/pending
POST /api/den/v1/remote-session-requests/:id/claim
POST /api/den/v1/remote-session-requests/:id/complete
GET /api/den/v1/handoff/settings
PUT /api/den/v1/handoff/settings
PUT /api/den/v1/handoff/status
POST /api/den/v1/handoff/leave
POST /api/den/v1/handoff/checkpoints
POST /api/den/v1/handoff/checkpoints/:id/commit
PUT /api/den/v1/handoff/blobs/:sha256
GET /api/den/v1/handoff/blobs/:sha256
GET /api/den/v1/handoff/sessions
GET /api/den/v1/handoff/returns
GET /api/den/v1/handoff/sessions/:id/return
POST /api/den/v1/handoff/sessions/:id/ack
POST /api/den/v1/handoff/discard
POST /api/den/v1/automation-runs/:id/claim
POST /api/den/v1/automation-runs/:id/heartbeat
POST /api/den/v1/automation-runs/:id/events
POST /api/den/v1/automation-runs/:id/complete
GET /api/den/v1/me
GET /api/den/v1/me/orgs
POST /api/den/v1/me/active-organization
GET /api/den/v1/me/activation
POST /api/den/v1/me/activation/events
GET /api/den/v1/me/desktop-config
GET /api/den/v1/org
POST /api/den/v1/diagnostics/desktop-startup
GET /api/den/v1/resources
GET /api/den/v1/llm-providers
GET /api/den/v1/inference-providers
GET /api/den/v1/inference-providers/device-share-options
GET /api/den/v1/gateway/usage-limits/me
GET /api/den/v1/gateway/usage/me
GET /api/den/v1/llm-providers/:id/connect
POST /api/den/v1/mcp/token
GET /api/den/v1/me/library
GET /api/den/v1/marketplaces
GET /api/den/v1/resources/marketplace-capabilities
GET /api/den/v1/org/inventory-revision
GET /api/den/v1/plugins
POST /api/den/v1/plugins
GET /api/den/v1/resolved-plugins
GET /api/den/v1/plugins/:id/resolved
GET /api/den/v1/plugins/:id/config-objects
GET /api/den/v1/plugins/:id/access
POST /api/den/v1/plugins/:id/access
DELETE /api/den/v1/plugins/:id/access/:grantId
POST /api/den/v1/plugins/:id/archive
POST /api/den/v1/plugins/:id/restore
GET /api/den/v1/mcp-apps
GET /api/den/v1/mcp-apps/:id/share-link
GET /api/den/v1/mcp-apps/:id/public-sharing
PUT /api/den/v1/mcp-apps/:id/public-sharing
GET /api/den/v1/apps
POST /api/den/v1/config-objects/:id/delete
GET /api/den/v1/config-objects/:id/versions/latest
POST /api/den/v1/config-objects/:id/versions
GET /api/den/v1/mcp-connections
GET /api/den/v1/mcp-connections/presets
GET /api/den/v1/mcp-connections/access-requests
POST /api/den/v1/mcp-connections
POST /api/den/v1/mcp-connections/:id/check
GET /api/den/v1/mcp-connections/:id/connect/start
PUT /api/den/v1/mcp-connections/:id/my-credential
PUT /api/den/v1/mcp-connections/:id/shared-credential
POST /api/den/v1/mcp-connections/:id/disconnect-my-account
GET /api/den/v1/automations
POST /api/den/v1/automations
POST /api/den/v1/cloud-automations
GET /api/den/v1/automations/:id
PATCH /api/den/v1/automations/:id
DELETE /api/den/v1/automations/:id
POST /api/den/v1/automations/:id/activate
POST /api/den/v1/automations/:id/deactivate
POST /api/den/v1/automations/:id/run
GET /api/den/v1/automations/:id/runs
GET /api/den/v1/automations/:id/sharing
PUT /api/den/v1/automations/:id/sharing
GET /api/den/v1/shared-automations
POST /api/den/v1/shared-automations/:id/copy
GET /api/den/v1/automation-runs/:runId
POST /api/den/v1/automation-runs/:runId/cancel
GET /api/den/v1/automation-runners/presence
GET /api/den/v1/automation-runners
POST /api/den/v1/automation-runners/token
POST /api/den/v1/session-runners/token
GET /api/den/v1/sessions
GET /api/den/v1/remote-sessions/computers/:computerId
POST /api/den/v1/remote-sessions/create
POST /api/den/v1/remote-sessions/attach
GET /api/den/v1/remote-sessions/commands/:id
POST /api/den/v1/remote-sessions/read
POST /api/den/v1/remote-sessions/send
POST /api/den/v1/remote-sessions/stop
POST /api/den/v1/remote-sessions/answer
GET /api/den/v1/remote-sessions/requests/:id
GET /api/den/v1/remote-sessions/tail/:sessionRef
GET /api/den/v1/remote-sessions/stream
GET /api/den/v1/push/devices
POST /api/den/v1/push/devices
PATCH /api/den/v1/push/devices/:id
DELETE /api/den/v1/push/devices/:id
POST /api/den/api/auth/sign-out
POST /mcp/agent
POST /mcp/agent/connections/:id
GET /mcp/agent/connections/:id
DELETE /mcp/agent/connections/:id
GET /mcp/agent
DELETE /mcp/agent
GET /mcp/connections/:id
POST /mcp/connections/:id
DELETE /mcp/connections/:id
POST /v1/security-scans
GET /v1/security-scans/:id
GET /v1/security-scans/:id/result
GET /v1/models
POST /v1/chat/completions
GET /seyali/v1/whoami
GET /seyali/v1/policy
GET /seyali/v1/skills/index.json
GET /seyali/v1/skills/:folder/*
GET /seyali/v1/vetted-access
POST /seyali/v1/vetted-access/applications
PUT /seyali/v1/vetted-access/applications/:id
POST /seyali/v1/vetted-access/applications/:id/verify-domain
POST /seyali/v1/vetted-access/grants/:id/renew
POST /seyali/v1/coding-events
GET /api/v1/me
GET /api/v1/permissions
GET /api/v1/vetted-access
POST /api/v1/vetted-access/applications
PUT /api/v1/vetted-access/applications/:id
POST /api/v1/vetted-access/applications/:id/verify-domain
POST /api/v1/vetted-access/grants/:id/renew
GET /api/v1/me/keys
POST /api/v1/me/keys
DELETE /api/v1/me/keys/:id
GET /api/v1/settings
GET /api/v1/usage
PATCH /api/v1/settings
GET /api/v1/providers
GET /api/v1/providers/catalog
POST /api/v1/providers
PATCH /api/v1/providers/:id
DELETE /api/v1/providers/:id
POST /api/v1/providers/:id/test
GET /api/v1/library
GET /api/v1/library/builtin
POST /api/v1/library/builtin/:name
PUT /api/v1/library/:id/items/:itemId/models
POST /api/v1/library
PUT /api/v1/library/:id/items/:itemId
POST /api/v1/library/:id/archive
POST /api/v1/library/:id/restore
POST /api/v1/library/:id/access
DELETE /api/v1/library/:id/access/:grantId
GET /api/v1/artifacts
DELETE /api/v1/artifacts/:id
GET /api/v1/connectors
POST /api/v1/connectors
PUT /api/v1/connectors/:id/shared-key
POST /api/v1/connectors/:id/enable
POST /api/v1/connectors/:id/disable
DELETE /api/v1/connectors/:id
GET /api/v1/members
POST /api/v1/members
PATCH /api/v1/members/:id
DELETE /api/v1/members/:id
POST /api/v1/members/:id/sign-out
GET /api/v1/members/:id/keys
POST /api/v1/members/:id/keys
DELETE /api/v1/keys/:id
GET /api/v1/members/:id/effective
GET /api/v1/domain-rules
PUT /api/v1/domain-rules/:domain
DELETE /api/v1/domain-rules/:domain
GET /api/v1/admin-keys
POST /api/v1/admin-keys
GET /api/v1/scim-tokens
POST /api/v1/scim-tokens
GET /api/v1/groups
POST /api/v1/groups
PATCH /api/v1/groups/:id
DELETE /api/v1/groups/:id
PUT /api/v1/groups/:id/members
GET /api/v1/roles
POST /api/v1/roles
PATCH /api/v1/roles/:id
DELETE /api/v1/roles/:id
POST /api/v1/roles/:id/assignments
DELETE /api/v1/roles/:id/assignments/:type/:subject
GET /api/v1/policies/:kind
PUT /api/v1/policies/:kind
GET /api/v1/groups/:id/policies/:kind
PUT /api/v1/groups/:id/policies/:kind
DELETE /api/v1/groups/:id/policies/:kind
GET /api/v1/budgets
POST /api/v1/budgets
DELETE /api/v1/budgets/:id
GET /api/v1/analytics/usage
GET /api/v1/analytics/adoption
GET /api/v1/analytics/coding
GET /api/v1/audit
GET /api/v1/compliance/transcripts
GET /api/v1/compliance/legal-holds
POST /api/v1/compliance/legal-holds
DELETE /api/v1/compliance/legal-holds/:id
POST /api/v1/compliance/retention/run
POST /api/v1/siem/flush
GET /api/v1/automations
POST /api/v1/automations/:id/deactivate
POST /api/v1/automation-runs/:id/cancel
GET /api/v1/computers
POST /api/v1/computers/:id/disconnect
GET /api/v1/handoffs
POST /api/v1/handoffs/:id/discard
DELETE /api/v1/push-devices/:id
GET /scim/v2/ServiceProviderConfig
GET /scim/v2/Users
GET /scim/v2/Users/:id
POST /scim/v2/Users
PUT /scim/v2/Users/:id
PATCH /scim/v2/Users/:id
DELETE /scim/v2/Users/:id
GET /scim/v2/Groups
GET /scim/v2/Groups/:id
POST /scim/v2/Groups
PUT /scim/v2/Groups/:id
PATCH /scim/v2/Groups/:id
DELETE /scim/v2/Groups/:id`
const INTERNAL_ONLY_ROUTES = `GET /api/v1/cyber-review/summary
GET /api/v1/cyber-review/applications
GET /api/v1/cyber-review/applications/:id
POST /api/v1/cyber-review/applications/:id/verify-domain
PUT /api/v1/cyber-review/applications/:id/checklist
POST /api/v1/cyber-review/applications/:id/approve
POST /api/v1/cyber-review/applications/:id/reject
POST /api/v1/cyber-review/applications/:id/request-info
POST /api/v1/cyber-review/applications/:id/revoke
GET /api/v1/cyber-review/grants
POST /api/v1/cyber-review/grants/:id/revoke
POST /api/v1/slack/test
GET /api/v1/sandbox
POST /api/v1/mobile-app/test
GET /auth/login
GET /auth/callback
POST /auth/logout`
const ACCOUNT_ROUTES = `GET /account/sign-in
GET /account/ui/sign-in.js
GET /account/ui/firebase-auth.js
GET /account/ui/staff.js
GET /account/staff
POST /account/api/session
GET /account/api/me
POST /account/api/organizations
POST /account/api/enter
POST /account/api/sign-out
POST /account/api/delete-account
GET /account/api/export
POST /account/api/org/invites
DELETE /account/api/org
GET /account/api/org/export`
const APPLE_ROUTES = "POST /v1/apple/notifications"
const PLATFORM_ROUTES = `GET /healthz
OPTIONS /healthz
ALL /staff/*
ALL /account/*
POST /v1/apple/notifications
GET /ui/:file
GET /api/runtime-config
GET /auth/login
POST /auth/logout
ALL /auth/*
ALL *`

const publicExtras: Partial<PlatformAppOptions> = {
  account: (platform, runtimeFor) => accountRoutes(platform, runtimeFor, { firebase: { projectId: "matrix", apiKey: "k", authDomain: "auth.example" }, certs: async () => ({}) }),
  apple: (platform) => appleRoutes(platform, { clientIds: ["com.example.matrix"], keys: async () => undefined }),
}

for (const line of CUSTOMER_ROUTES.split("\n")) ROUTE_CLASSES[line] = "customer"
for (const line of INTERNAL_ONLY_ROUTES.split("\n")) ROUTE_CLASSES[line] = "internal-only"

function routesOf(app: { routes: readonly { method: string; path: string }[] }): Route[] {
  const seen = new Map<string, Route>()
  for (const route of app.routes) if (route.method !== "ALL") seen.set(`${route.method} ${route.path}`, { method: route.method, path: route.path })
  return [...seen.values()]
}

function credentialFor(path: string, credentials: { admin: string; personal: string; session: string; scim: string }) {
  if (path.startsWith("/api/v1/")) return { bearer: credentials.admin }
  if (path.startsWith("/scim/")) return { bearer: credentials.scim }
  if (path.startsWith("/api/den/") || path.startsWith("/mcp/") || path.startsWith("/v1/") || path.startsWith("/seyali/")) return { bearer: credentials.personal }
  return { cookie: credentials.session }
}

function foreignBody(id: string) {
  return {
    id,
    memberId: id,
    groupId: id,
    subjectType: "member",
    subjectId: id,
    pluginId: id,
    applicationId: id,
    grantId: id,
    runnerId: id,
    computerId: id,
    sessionId: id,
    workspaceId: id,
    commandId: id,
    requestId: id,
    sessionRef: id,
    memberIds: [id],
    groupIds: [id],
    teamIds: [id],
    grant: id,
    reason: "probe",
    permissions: ["members.read"],
  }
}

async function seed(t: PlatformSetup, org: CustomerSetup) {
  const asOwner = (method: string, path: string, body?: unknown) => t.publicCall(method, path, { bearer: org.credentials.admin, body })
  const asMember = (method: string, path: string, body?: unknown) => t.publicCall(method, path, { bearer: org.colleagueKey, body })
  const ok = (result: { status: number; text: string }, what: string) => assert.ok(result.status < 300, `${what}: ${result.status} ${result.text.slice(0, 300)}`)
  ok(await asOwner("POST", "/api/v1/roles", { name: `Analysts ${org.domain}`, permissions: ["analytics.read"] }), "role")
  ok(await asOwner("PUT", `/api/v1/groups/${org.group.id}/policies/models`, { allow: ["*"] }), "group policy")
  ok(await asOwner("POST", "/api/v1/budgets", { scopeType: "group", scopeId: org.group.id, period: "month", limitUsd: 50, mode: "soft" }), "budget")
  ok(await asOwner("POST", "/api/v1/compliance/legal-holds", { memberId: org.colleague.id, reason: `Hold for ${org.domain}` }), "legal hold")
  ok(
    await asOwner("POST", "/api/v1/library", { name: `Tools ${org.domain}`, orgWide: true, components: [{ type: "skill", input: { rawSourceText: `Review code for ${org.domain}.`, metadata: { name: `Review ${org.domain}` } } }] }),
    "library",
  )
  ok(await asMember("POST", "/v1/chat/completions", { model: "qwen3-coder-30b", messages: [{ role: "user", content: `Secret prompt from ${org.domain}` }] }), "guard")
  ok(await asMember("POST", "/seyali/v1/coding-events", { sessionId: `session-${org.domain}`, linesAdded: 3 }), "coding event")
  ok(await asMember("POST", "/api/den/v1/push/devices", { token: "ab".repeat(32), name: `Phone ${org.domain}` }), "push device")
  ok(await t.publicCall("POST", "/api/v1/vetted-access/applications", { cookie: org.credentials.session, body: applicationForm(org.domain, [org.owner.email]) }), "cyber application")
}

test("every route an organization's app registers is classified, and staff-only routes are absent from customer apps", async () => {
  const t = platformSetup()
  const a = t.customer("orga")
  const internalRoutes = routesOf((await t.built.runtimeFor("org_seyali"))?.app ?? { routes: [] })
  const customerRoutes = routesOf((await t.built.runtimeFor(a.org.id))?.app ?? { routes: [] })
  const unclassified = [...internalRoutes, ...customerRoutes].map((route) => `${route.method} ${route.path}`).filter((key) => !ROUTE_CLASSES[key])
  assert.deepEqual([...new Set(unclassified)], [], "classify each new route in ROUTE_CLASSES as customer or internal-only")
  const leaked = customerRoutes.map((route) => `${route.method} ${route.path}`).filter((key) => ROUTE_CLASSES[key] === "internal-only")
  assert.deepEqual(leaked, [], "internal-only routes must not be registered on a customer organization's app")
  const missing = Object.entries(ROUTE_CLASSES).filter(([key, kind]) => kind === "customer" && !customerRoutes.some((route) => `${route.method} ${route.path}` === key)).map(([key]) => key)
  assert.deepEqual(missing, [], "a classified customer route went away: remove it from ROUTE_CLASSES")
  const account = publicExtras.account?.(t.platform, t.built.runtimeFor)
  assert.ok(account)
  assert.deepEqual(routesOf(account).map((route) => `${route.method} ${route.path}`).sort(), ACCOUNT_ROUTES.split("\n").sort(), "classify each new account route in ACCOUNT_ROUTES")
  const apple = publicExtras.apple?.(t.platform)
  assert.ok(apple)
  assert.deepEqual(routesOf(apple).map((route) => `${route.method} ${route.path}`), [APPLE_ROUTES])
  assert.deepEqual([...PUBLIC_HOST_ROUTES], PLATFORM_ROUTES.split("\n"), "the platform app's own routes are classified")
  t.platform.close()
})

const FAILING_PLATFORM = { name: "Quokka Failing Upstream", baseURL: "http://quokka-failing.test/v1", apiKey: "quokka-upstream-secret", body: "quokka-refusal-text" }

function failingPlatformProvider(t: PlatformSetup) {
  createProvider(t.platform.platformDb, { name: FAILING_PLATFORM.name, kind: "openai", baseURL: FAILING_PLATFORM.baseURL, apiKey: FAILING_PLATFORM.apiKey })
  t.network.handlers.unshift((url) => (url.startsWith(FAILING_PLATFORM.baseURL) ? new Response(FAILING_PLATFORM.body, { status: 401 }) : undefined))
  return [FAILING_PLATFORM.name, FAILING_PLATFORM.baseURL, "quokka-failing.test", FAILING_PLATFORM.apiKey, FAILING_PLATFORM.body, "ParaFrames models", PLATFORM_UPSTREAM, "platform-models.test", ...listProviders(t.platform.platformDb).map((provider) => provider.id)]
}

const OWN_PROVIDER_ROUTES = `GET /api/v1/providers
POST /api/v1/providers
PATCH /api/v1/providers/:id
DELETE /api/v1/providers/:id
POST /api/v1/providers/:id/test`

test("plans without their own providers get 403 on every provider route, and Enterprise keeps them", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  const enterprise = t.customer("ent", "enterprise")
  const created = await t.publicCall("POST", "/api/v1/providers", { bearer: enterprise.credentials.admin, body: { name: "Own", kind: "openai", baseURL: "https://models.ent.example/v1", apiKey: "own" } })
  assert.equal(created.status, 201, created.text)
  const id = String(get(created.body, "provider", "id"))
  for (const line of OWN_PROVIDER_ROUTES.split("\n")) {
    assert.equal(ROUTE_CLASSES[line], "customer", `${line} is a customer route`)
    const [method = "GET", path = "/"] = line.split(" ")
    const body = method === "POST" && !path.includes(":") ? { name: "Mine", kind: "openai", baseURL: "https://models.team.example/v1" } : { enabled: false }
    const refused = await t.publicCall(method, path.replace(":id", id), { bearer: team.credentials.admin, body })
    assert.equal(refused.status, 403, `${line} for Team`)
    assert.match(refused.text, /Connecting your own model endpoints is part of Enterprise/)
    if (method === "DELETE") continue
    const allowed = await t.publicCall(method, path.replace(":id", id), { bearer: enterprise.credentials.admin, body })
    assert.ok(allowed.status < 300, `${line} for Enterprise: ${allowed.status} ${allowed.text}`)
  }
  assert.equal((await t.publicCall("DELETE", `/api/v1/providers/${id}`, { bearer: enterprise.credentials.admin })).status, 204)
  t.platform.close()
})

test("cross-tenant matrix: org A's credentials never read, list, change or delete org B's objects on any route", async () => {
  const t = platformSetup({ extra: publicExtras })
  const a = t.customer("orga")
  const b = t.customer("orgb")
  const platformMarkers = failingPlatformProvider(t)
  await seed(t, a)
  await seed(t, b)
  const runtime = await t.built.runtimeFor(b.org.id)
  assert.ok(runtime)
  const routes = routesOf(runtime.app)
  const before = dump(b.db)
  const internalBefore = dump(t.internalDb)
  const forbidden = markersOf(before, [dump(a.db), internalBefore])
  for (const marker of markersOf(internalBefore, [dump(a.db), before])) forbidden.add(marker)
  for (const secret of [...Object.values(b.credentials), b.colleagueKey, t.staffKey, "platform-upstream-secret", "internal-upstream-secret", ...platformMarkers]) forbidden.add(secret)
  assert.ok(forbidden.has(b.owner.email) && forbidden.has(b.colleague.id) && forbidden.has(b.group.id))
  const ids = idsOf(before)
  assert.ok(ids.length >= 10, `org B has objects to probe: ${ids.length}`)

  const fresh = () => credentialsFor(a.db, a.owner)
  const leaks: string[] = []
  const foreignSuccess = new Set<string>()
  let requests = 0
  const echoed = new Set(ids)
  const failures: string[] = []
  const probe = async (route: Route, path: string, supplied: string | null) => {
    const credentials = fresh()
    const response = await t.request(PUBLIC_HOST, route.method, path, { ...credentialFor(path, credentials), ...(supplied ? { body: foreignBody(supplied) } : {}) })
    const body = await readBody(response)
    requests++
    for (const marker of forbidden) if (!(supplied && echoed.has(marker)) && body.includes(marker)) leaks.push(`${route.method} ${path} -> ${response.status} contains ${marker}`)
    if (supplied && /:(?!kind\b|type\b)[A-Za-z]+/.test(route.path) && response.status >= 200 && response.status < 300) foreignSuccess.add(`${route.method} ${route.path}`)
    if (response.status >= 500) failures.push(`${route.method} ${path} -> ${response.status}`)
  }

  for (const route of routes.filter((item) => item.method === "GET" && !item.path.includes(":") && !item.path.includes("*"))) await probe(route, route.path, null)
  for (const route of routes) {
    if (!route.path.includes(":") && !route.path.includes("*")) {
      await probe(route, route.path, ids[0] ?? null)
      continue
    }
    for (const id of ids) {
      const path = route.path.replace(/:sha256/g, "a".repeat(64)).replace(/:kind/g, "models").replace(/:type/g, "member").replace(/:[A-Za-z]+/g, encodeURIComponent(id)).replace(/\*/g, "SKILL.md")
      await probe(route, path, id)
    }
  }

  for (const line of ACCOUNT_ROUTES.split("\n")) {
    const [method = "GET", path = "/"] = line.split(" ")
    for (const credentials of [{ cookie: fresh().session }, { bearer: fresh().admin }]) {
      const response = await t.request(PUBLIC_HOST, method, path, { ...credentials, headers: { "x-seyali-csrf": "1" }, body: { ...foreignBody(ids[0] ?? ""), orgId: b.org.id, email: `probe@${a.domain}`, kind: "team", name: "Probe" } })
      const body = await readBody(response)
      requests++
      for (const marker of forbidden) if (body.includes(marker)) leaks.push(`${method} ${path} -> ${response.status} contains ${marker}`)
      if (response.status >= 500) failures.push(`${method} ${path} -> ${response.status}`)
    }
  }

  assert.deepEqual(leaks, [], "org B's data reached org A")
  assert.deepEqual(failures, [], "a probe with another organization's id broke a route")
  assert.deepEqual(dump(b.db), before, "org B's database did not change while org A probed it")
  assert.equal(t.platform.row(b.org.id)?.status, "active", "org A deleting itself left org B alone")
  assert.deepEqual([...foreignSuccess].sort(), [...FOREIGN_IDS_ANSWERED_WITHOUT_EFFECT].sort(), "a route answered 2xx for another organization's id")
  assert.ok(requests > 1_000, `${requests} requests`)
  t.platform.close()
})

const FOREIGN_IDS_ANSWERED_WITHOUT_EFFECT: readonly string[] = []

test("the public host never reaches the staff area or the internal organization", async () => {
  const t = platformSetup()
  const a = t.customer("orga")
  const staff = staffRoutes(t.platform)
  const staffPaths = routesOf(staff).map((route) => ({ method: route.method, path: `/staff/api${route.path.replace(/:[A-Za-z]+/g, a.org.id).replace(/\*/g, "applications")}` }))
  assert.ok(staffPaths.length >= 10)
  assert.ok(["GET", "PUT"].every((method) => staffPaths.some((route) => route.method === method && route.path === "/staff/api/privacy")), "the privacy pause is a staff-only route")
  for (const { method, path } of [...staffPaths, { method: "GET", path: "/staff" }, { method: "GET", path: "/staff/" }]) {
    for (const credential of [{ bearer: t.staffKey }, { cookie: issueKey(t.internalDb, { memberId: t.owner?.id ?? "", kind: "session", name: "web" }).secret }, { bearer: a.credentials.admin }, {}]) {
      const result = await t.publicCall(method, path, { ...credential, body: {} })
      assert.equal(result.status, 404, `${method} ${path} on the public host`)
    }
  }
  const unknown = await t.publicCall("GET", "/api/v1/me", { bearer: "sey_adm_not-a-real-key" })
  for (const credential of [t.staffKey, issueKey(t.internalDb, { memberId: t.owner?.id ?? "", kind: "personal", name: "cli" }).secret]) {
    for (const path of ["/api/v1/me", "/api/v1/members", "/v1/models", "/seyali/v1/whoami", "/api/den/v1/me"]) {
      const result = await t.publicCall("GET", path, { bearer: credential })
      assert.equal(result.status, unknown.status, `${path} with an internal credential answers like an unknown one`)
      assert.equal(result.text, unknown.text)
    }
  }
  assert.equal((await t.publicCall("GET", "/auth/callback?state=x&code=y")).status, 404)
  assert.equal((await t.internalCall("GET", "/staff/api/orgs", { bearer: t.staffKey })).status, 200)
  assert.equal((await t.internalCall("GET", "/api/v1/me", { bearer: a.credentials.admin })).status, 401, "customer keys mean nothing on the internal host")
  assert.equal((await t.internalCall("GET", "/account/sign-in")).status, 404)
  assert.equal((await t.request("other.example", "GET", "/api/v1/me", { bearer: t.staffKey })).status, 421, "an unknown host is refused")
  assert.equal((await t.request("other.example", "GET", "/healthz")).status, 200)
  t.platform.close()
})
