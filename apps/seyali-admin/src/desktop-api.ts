import { createHash, randomBytes } from "node:crypto"
import type { Context } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z } from "zod"
import type { Db } from "./db.ts"
import { canManageConnectors, canUse, clearMemberSecret, connectionJson, ConnectorError, createConnection, listConnections, setMemberSecret, setSharedSecret } from "./connectors.ts"
import { memberEnginePolicy } from "./engine-policy.ts"
import { audit } from "./events.ts"
import { AutomationRequestError, canShareOrgWide, cloudWorkerAvailable } from "./automations.ts"
import { ArtifactError, artifactListJson, deleteArtifact, getArtifact, mustOpen } from "./artifacts.ts"
import { registerAutomationRoutes, registerAutomationRunnerRoutes } from "./automation-api.ts"
import { DEN_API_PATH, PROVIDER_ID, publicUrl, type DenEnv } from "./den.ts"
import { orgIdOf, tenantOf } from "./tenant.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, issueKey, listGroups, listMembers, memberGroupIds, permissionsOf, revokeKey, type Member } from "./identity.ts"
import {
  accessJson,
  addGrant,
  createPlugin,
  getPlugin,
  LibraryError,
  libraryItemJson,
  membershipsJson,
  objectJson,
  objectsOf,
  pluginJson,
  removeGrant,
  setStatus,
  updateObject,
  visiblePlugins,
} from "./library.ts"
import { hashSecret, now } from "./ids.ts"
import { many, one } from "./json.ts"
import { memberUsage, usageLimitStatus } from "./member-usage.ts"
import { effectiveModelAccess } from "./policy.ts"
import { catalog, engineLimit, inputModalities } from "./providers.ts"
import { usableEntries as gatedEntries } from "./model-gate.ts"
import { publishedRetention } from "./provider-retention.ts"
import { HandoffError } from "./handoff.ts"
import { handoffErrorResponse } from "./handoff-api.ts"
import { RemoteSessionError } from "./remote-sessions.ts"
import { registerRemoteSessionRoutes, remoteSessionErrorResponse, type Services } from "./remote-sessions-api.ts"
import { cyberCapabilities } from "./report-command.ts"
import { readSettings, type Settings } from "./settings.ts"
import { SESSION_COOKIE } from "./sso.ts"

const GRANT_LIFETIME_MS = 5 * 60_000
const ORG_FEATURES = { artifactShareLinks: true, artifactStorage: true, artifactWindows: true, automationSimpleReview: true }
const NO_ACTIVATION_CHECKLIST = { steps: [], dismissed: true }
const DAY = 86_400_000
const DESKTOP_SCHEMES = ["openwork", "openwork-dev", "seyali-agent", "seyali-mobile"] as const

function desktopScheme(value: string | undefined) {
  return DESKTOP_SCHEMES.find((scheme) => scheme === value) ?? "openwork"
}

const GrantRow = z.object({ member_id: z.string(), created_at: z.number(), expires_at: z.number(), used_at: z.number().nullable() })
const UpdatedRow = z.object({ at: z.number().nullable() })

function orgSlug(settings: Settings) {
  return settings.orgName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "seyali"
}

function organization(db: Db, settings: Settings) {
  return { id: orgIdOf(db), slug: orgSlug(settings), name: settings.orgName }
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function handoffPage(link: string, grant: string, appName: string) {
  const safeLink = escapeHtml(link)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${safeLink}">
<title>Return to ${escapeHtml(appName)}</title>
<link rel="stylesheet" href="/ui/app.css">
</head>
<body>
<main class="signin">
<h1>You're signed in</h1>
<p>Your browser should offer to open ${escapeHtml(appName)}. If it doesn't, open it yourself.</p>
<p><a class="button primary" href="${safeLink}">Open ${escapeHtml(appName)}</a></p>
<p class="muted">If the app asks for a sign-in code, paste this. It works once, for 5 minutes.</p>
<div class="secret">${escapeHtml(grant)}</div>
</main>
</body>
</html>`
}

export function desktopWebRoutes(db: Db) {
  const app = new Hono<{ Bindings: NodeBindings }>()

  app.get("/api/runtime-config", (c) => c.json({ denApiUrl: DEN_API_PATH }))

  app.get("/desktop/sign-in", (c) => {
    const settings = readSettings(db)
    const origin = publicUrl(settings)
    if (!origin) return c.text("Single sign-on is not set up. Set it in Security before signing in from the desktop app.", 503)
    const scheme = desktopScheme(c.req.query("desktopScheme"))
    const cookie = getCookie(c, SESSION_COOKIE)
    const session = cookie ? authenticate(db, cookie, ["session"]) : undefined
    if (!session) {
      const returnTo = scheme === "openwork" ? "/desktop/sign-in" : `/desktop/sign-in?${new URLSearchParams({ desktopScheme: scheme })}`
      return c.redirect(`/auth/login?return_to=${encodeURIComponent(returnTo)}`)
    }
    const grant = `sgr_${randomBytes(24).toString("base64url")}`
    db.prepare("DELETE FROM desktop_grants WHERE expires_at < ?").run(now() - DAY)
    const grantExpires = now() + GRANT_LIFETIME_MS
    db.prepare("INSERT INTO desktop_grants (hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
      hashSecret(grant),
      session.member.id,
      now(),
      grantExpires,
    )
    tenantOf(db)?.credentialIssued(hashSecret(grant), grantExpires)
    const link = `${scheme}://den-auth?${new URLSearchParams({ grant, denBaseUrl: origin })}`
    c.header("cache-control", "no-store")
    return c.html(handoffPage(link, grant, "Seyali Agent"))
  })

  return app
}

export function denCompatibleRoutes(db: Db, services: Services, fetcher: typeof fetch = fetch) {
  const app = new Hono<DenEnv>()

  app.onError((failure, c) => {
    if (failure instanceof RemoteSessionError) return remoteSessionErrorResponse(c, failure)
    if (failure instanceof HandoffError) return handoffErrorResponse(c, failure)
    if (failure instanceof LibraryError) return c.json({ error: "library_error", message: failure.message }, failure.status)
    if (failure instanceof ConnectorError) return c.json({ error: "connector_error", message: failure.message }, failure.status)
    if (failure instanceof AutomationRequestError) return c.json({ error: failure.code, message: failure.message }, failure.status)
    if (failure instanceof ArtifactError) return c.json({ error: failure.code, message: failure.message }, failure.status)
    if (failure instanceof z.ZodError) return c.json({ error: "invalid_request", message: failure.issues.map((issue) => issue.message).join("; ") }, 400)
    throw failure
  })

  app.post("/v1/auth/desktop-handoff/exchange", async (c) => {
    const body = z.object({ grant: z.string().min(12).max(200) }).safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: "invalid_grant", message: "The sign-in code is missing or malformed" }, 400)
    const hash = hashSecret(body.data.grant.trim())
    const row = one(GrantRow, db.prepare("SELECT member_id, created_at, expires_at, used_at FROM desktop_grants WHERE hash = ?").get(hash))
    if (!row || row.used_at !== null || row.expires_at < now())
      return c.json({ error: "invalid_grant", message: "This sign-in code has expired or was already used. Sign in again." }, 400)
    db.prepare("UPDATE desktop_grants SET used_at = ? WHERE hash = ?").run(now(), hash)
    const settings = readSettings(db)
    const member = one(z.object({ id: z.string(), signed_out_at: z.number() }), db.prepare("SELECT id, signed_out_at FROM members WHERE id = ? AND status = 'active'").get(row.member_id))
    if (!member) return c.json({ error: "invalid_grant", message: "This account is suspended" }, 403)
    if (member.signed_out_at >= row.created_at) return c.json({ error: "invalid_grant", message: "You were signed out after this code was issued. Sign in again." }, 400)
    const days = settings.keyLifetimeDays
    const { secret } = issueKey(db, { memberId: member.id, kind: "personal", name: "Seyali Agent desktop", lifetimeMs: days ? days * DAY : null })
    const auth = authenticate(db, secret, ["personal"])
    if (!auth) return c.json({ error: "invalid_grant", message: "Sign-in could not be completed" }, 500)
    audit(db, { actor: auth.member.email, action: "desktop.signed_in", target: auth.member.email, ip: clientIp(c, settings.trustedProxyHops) })
    return c.json({ token: secret, user: user(auth.member), organization: organization(db, settings), connectEnabled: true })
  })

  app.get("/v1/features", (c) => c.json({ features: ORG_FEATURES }))

  registerAutomationRunnerRoutes(app, db, services.hub, services.handoff)

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal"]) : undefined
    if (!auth) return c.json({ error: "invalid_token", message: "Sign in to Seyali again" }, 401)
    c.set("auth", auth)
    await next()
  })

  app.get("/v1/me", (c) => {
    const { member } = c.get("auth")
    return c.json({ user: user(member), session: { activeOrganizationId: orgIdOf(db) }, capabilities: cyberCapabilities(db, member) })
  })
  app.get("/v1/me/orgs", (c) => {
    const settings = readSettings(db)
    const org = organization(db, settings)
    return c.json({ orgs: [{ ...org, role: c.get("auth").member.role }], activeOrgId: org.id, activeOrgSlug: org.slug })
  })
  app.post("/v1/me/active-organization", (c) => c.json({ organizationId: orgIdOf(db) }))
  app.get("/v1/me/activation", (c) => c.json(NO_ACTIVATION_CHECKLIST))
  app.post("/v1/me/activation/events", (c) => c.json(NO_ACTIVATION_CHECKLIST))
  app.get("/v1/me/desktop-config", (c) => c.json(desktopConfig(db, c.get("auth").member)))
  app.get("/v1/org", (c) => c.json(orgDirectory(db, c.get("auth").member)))
  app.post("/v1/diagnostics/desktop-startup", (c) => c.body(null, 204))

  app.get("/v1/resources", (c) => {
    const { member } = c.get("auth")
    return c.json({
      organizationId: orgIdOf(db),
      orgMemberId: member.id,
      teamIds: memberGroupIds(db, member.id),
      resources: { llmProviders: { [PROVIDER_ID]: updatedAt(db) }, marketplaces: {} },
    })
  })

  app.get("/v1/llm-providers", async (c) => c.json({ llmProviders: [await llmProvider(db, c, fetcher)] }))
  app.get("/v1/inference-providers", (c) => c.json({ inferenceProviders: [] }))
  app.get("/v1/inference-providers/device-share-options", (c) => {
    const ids = [...new Set((c.req.query("providerIds") ?? "").split(",").map((id) => id.trim()).filter((id) => id && id.length <= 255))].slice(0, 20)
    return c.json({
      canShare: false,
      blocker: "gateway_unavailable",
      managerName: null,
      verificationRequired: false,
      providers: ids.map((providerId) => ({ providerId, name: providerId, status: "unsupported" })),
    })
  })
  app.get("/v1/gateway/usage-limits/me", (c) => c.json(usageLimitStatus(db, c.get("auth").member)))
  app.get("/v1/gateway/usage/me", async (c) => {
    const { member } = c.get("auth")
    const days = Number(c.req.query("days") ?? 30)
    const providerName = readSettings(db).orgName
    const models = (await usableModels(db, member, fetcher)).map((id) => ({ id, providerName }))
    return c.json(memberUsage(db, member, { days: Number.isFinite(days) ? days : 30, models }))
  })
  app.get("/v1/llm-providers/:id/connect", async (c) => {
    if (c.req.param("id") !== PROVIDER_ID) return c.json({ error: "not_found", message: "No such provider" }, 404)
    const header = c.req.header("authorization") ?? ""
    return c.json({ llmProvider: { ...(await llmProvider(db, c, fetcher)), apiKey: header.slice(7).trim() } })
  })

  app.post("/v1/mcp/token", (c) => {
    const { key } = c.get("auth")
    const settings = readSettings(db)
    const origin = publicUrl(settings) ?? new URL(c.req.url).origin
    const expiresAt = new Date(key.expires_at ?? now() + 365 * DAY).toISOString()
    const token = (c.req.header("authorization") ?? "").slice(7).trim()
    return c.json({ token, expiresAt, appHostToken: token, appHostExpiresAt: expiresAt, organizationId: orgIdOf(db), scopes: ["mcp:read", "mcp:write"], resource: `${origin}/mcp` })
  })

  app.get("/v1/me/library", (c) => {
    const { member } = c.get("auth")
    const names = new Map(listMembers(db).map((person) => [person.id, person.name || person.email]))
    return c.json({ items: visiblePlugins(db, member).map((plugin) => libraryItemJson(db, member, plugin, names.get(plugin.owner_member_id) ?? "")) })
  })
  app.get("/v1/marketplaces", (c) => c.json({ items: [] }))
  app.get("/v1/resources/marketplace-capabilities", (c) => c.json({ items: [] }))
  app.get("/v1/org/inventory-revision", (c) => c.json({ revision: libraryRevision(db) }))

  app.get("/v1/plugins", (c) => {
    const { member } = c.get("auth")
    const status = c.req.query("status") === "archived" ? "archived" : "active"
    const withAccess = c.req.query("includeAccess") === "true"
    return c.json({ items: visiblePlugins(db, member, status).map((plugin) => ({ ...pluginJson(db, plugin), ...(withAccess ? { access: accessJson(db, plugin) } : {}) })) })
  })
  app.post("/v1/plugins", async (c) => {
    const { member } = c.get("auth")
    const { plugin } = createPlugin(db, member, await c.req.json())
    audit(db, { actor: member.email, action: "library.plugin_created", target: plugin.name, detail: { pluginId: plugin.id, via: "desktop" } })
    return c.json({ item: { id: plugin.id } }, 201)
  })
  app.get("/v1/resolved-plugins", (c) => {
    const { member } = c.get("auth")
    const plugins: Record<string, { items: unknown[] }> = {}
    const failures: Record<string, { status: number; error: string }> = {}
    for (const id of (c.req.query("pluginIds") ?? "").split(",").filter(Boolean)) {
      const plugin = getPlugin(db, id)
      if (plugin && visiblePlugins(db, member, "all").some((item) => item.id === id)) plugins[id] = { items: membershipsJson(db, plugin) }
      else failures[id] = { status: 404, error: "not_found" }
    }
    return c.json({ plugins, failures })
  })
  app.get("/v1/plugins/:id/resolved", (c) => c.json({ items: membershipsJson(db, visible(db, c.get("auth").member, c.req.param("id"))) }))
  app.get("/v1/plugins/:id/config-objects", (c) => c.json({ items: membershipsJson(db, visible(db, c.get("auth").member, c.req.param("id"))) }))
  app.get("/v1/plugins/:id/access", (c) => c.json({ items: accessJson(db, visible(db, c.get("auth").member, c.req.param("id"))) }))
  app.post("/v1/plugins/:id/access", async (c) => {
    const { member } = c.get("auth")
    const grant = addGrant(db, member, c.req.param("id"), await c.req.json())
    audit(db, { actor: member.email, action: "library.shared", target: c.req.param("id"), detail: grant })
    return c.json({ item: grant }, 201)
  })
  app.delete("/v1/plugins/:id/access/:grantId", (c) => {
    const { member } = c.get("auth")
    removeGrant(db, member, c.req.param("id"), c.req.param("grantId"))
    audit(db, { actor: member.email, action: "library.unshared", target: c.req.param("id"), detail: { grantId: c.req.param("grantId") } })
    return c.body(null, 204)
  })
  for (const [path, status] of [["archive", "archived"], ["restore", "active"]] as const) {
    app.post(`/v1/plugins/:id/${path}`, (c) => {
      const { member } = c.get("auth")
      const plugin = setStatus(db, member, c.req.param("id"), status)
      audit(db, { actor: member.email, action: `library.${path}d`, target: plugin.name, detail: { pluginId: plugin.id } })
      return c.json({ item: pluginJson(db, plugin) })
    })
  }
  app.get("/v1/mcp-apps", (c) => c.json({ apps: artifactListJson(db, c.get("auth").member) }))
  app.get("/v1/mcp-apps/:id/share-link", (c) => {
    const artifact = mustOpen(db, c.get("auth").member, c.req.param("id"))
    const origin = publicUrl(readSettings(db)) ?? new URL(c.req.url).origin
    return c.json({ url: `${origin}/artifacts/${artifact.id}` })
  })
  app.on(["GET", "PUT"], "/v1/mcp-apps/:id/public-sharing", (c) => {
    mustOpen(db, c.get("auth").member, c.req.param("id"))
    return c.json({ error: "public_sharing_unavailable", message: "Seyali does not publish artifacts outside your organization. Share them with people or groups, or copy the organization link." }, 403)
  })
  app.get("/v1/apps", (c) => c.json({ enabled: false, sharingEnabled: false, items: [] }))
  app.post("/v1/config-objects/:id/delete", (c) => {
    const { member } = c.get("auth")
    if (!getArtifact(db, c.req.param("id"))) return c.json({ error: "not_found", message: "Only artifacts can be deleted this way" }, 404)
    const artifact = deleteArtifact(db, member, c.req.param("id"))
    audit(db, { actor: member.email, action: "artifact.deleted", target: artifact.title, detail: { appId: artifact.id, via: "desktop" } })
    return c.json({ deleted: true })
  })
  app.get("/v1/config-objects/:id/versions/latest", (c) => {
    const { member } = c.get("auth")
    const object = objectFor(db, member, c.req.param("id"))
    return c.json({ item: objectJson(db, object).latestVersion })
  })
  app.post("/v1/config-objects/:id/versions", async (c) => {
    const { member } = c.get("auth")
    const input = z.object({ input: z.object({ rawSourceText: z.string().min(1).max(200_000), metadata: z.object({ description: z.string().max(1_024).optional() }).optional() }) }).parse(await c.req.json())
    const { plugin, object } = updateObject(db, member, c.req.param("id"), { rawSourceText: input.input.rawSourceText, ...(input.input.metadata?.description ? { description: input.input.metadata.description } : {}) })
    audit(db, { actor: member.email, action: "library.item_updated", target: plugin.name, detail: { configObjectId: object.id } })
    return c.json({ item: objectJson(db, object).latestVersion }, 201)
  })

  app.get("/v1/mcp-connections", (c) => {
    const { member } = c.get("auth")
    const manageable = c.req.query("scope") === "manageable"
    if (manageable && !canManageConnectors(db, member)) return c.json({ connections: [] })
    const connections = listConnections(db).filter((connection) => (manageable ? true : canUse(db, member, connection)))
    return c.json({ connections: connections.map((connection) => connectionJson(db, connection, member)) })
  })
  app.get("/v1/mcp-connections/presets", (c) => c.json({ presets: [] }))
  app.get("/v1/mcp-connections/access-requests", (c) => c.json({ items: [] }))
  app.post("/v1/mcp-connections", async (c) => {
    const { member } = c.get("auth")
    const connection = createConnection(db, member, await c.req.json())
    audit(db, { actor: member.email, action: "connector.created", target: connection.name, detail: { id: connection.id, url: connection.url, via: "desktop" } })
    return c.json({ id: connection.id }, 201)
  })
  app.post("/v1/mcp-connections/:id/check", (c) => {
    const { member } = c.get("auth")
    const connection = listConnections(db).find((item) => item.id === c.req.param("id") && canUse(db, member, item))
    if (!connection) return c.json({ error: "not_found", message: "No such connector" }, 404)
    return c.json({ connection: connectionJson(db, connection, member) })
  })
  app.get("/v1/mcp-connections/:id/connect/start", (c) => {
    const { member } = c.get("auth")
    const connection = listConnections(db).find((item) => item.id === c.req.param("id") && canUse(db, member, item))
    if (!connection) return c.json({ error: "not_found", message: "No such connector" }, 404)
    return c.json({ status: connectionJson(db, connection, member).connectedForMe ? "connected" : "needs_auth", authorizeUrl: null })
  })
  app.put("/v1/mcp-connections/:id/my-credential", async (c) => {
    const { member } = c.get("auth")
    const { apiKey } = z.object({ apiKey: z.string().min(1).max(4_096) }).parse(await c.req.json())
    setMemberSecret(db, member, c.req.param("id"), apiKey)
    audit(db, { actor: member.email, action: "connector.key_set", target: c.req.param("id"), detail: { scope: "member" } })
    return c.body(null, 204)
  })
  app.put("/v1/mcp-connections/:id/shared-credential", async (c) => {
    const { member } = c.get("auth")
    const { apiKey } = z.object({ apiKey: z.string().min(1).max(4_096) }).parse(await c.req.json())
    setSharedSecret(db, member, c.req.param("id"), apiKey)
    audit(db, { actor: member.email, action: "connector.key_set", target: c.req.param("id"), detail: { scope: "shared" } })
    return c.body(null, 204)
  })
  app.post("/v1/mcp-connections/:id/disconnect-my-account", (c) => {
    const { member } = c.get("auth")
    clearMemberSecret(db, member, c.req.param("id"))
    audit(db, { actor: member.email, action: "connector.key_removed", target: c.req.param("id"), detail: { scope: "member" } })
    return c.body(null, 204)
  })

  registerAutomationRoutes(app, db, services.hub)
  registerRemoteSessionRoutes(app, db, services)

  app.post("/api/auth/sign-out", (c) => {
    const { key, member } = c.get("auth")
    revokeKey(db, key.id)
    audit(db, { actor: member.email, action: "desktop.signed_out", target: member.email })
    return c.json({ success: true })
  })

  app.all("*", (c) => c.json({ error: "not_found", message: `${c.req.method} ${c.req.path} is not available in the Seyali Admin Console` }, 404))
  return app
}

function desktopConfig(db: Db, member: Member) {
  const policy = memberEnginePolicy(db, member)
  const config = {
    policies: [
      ...policy.policies,
      { action: "mcp.use", resource: "openwork-cloud", effect: "allow" },
      { action: "mcp.use", resource: "openwork-direct-*", effect: "allow" },
    ],
  }
  return {
    managedOpencodeConfig: {
      name: "seyali-agent-rules",
      hash: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
      version: 1,
      source: "Seyali Admin Console",
      config,
      locked: true,
    },
    ...(policy.defaultModel ? { defaultModel: { providerID: PROVIDER_ID, modelID: policy.defaultModel, source: "organization" } } : {}),
    connectEnabled: true,
    dashboardEnabled: true,
    automationsEnabled: true,
    desktopAutomationsEnabled: true,
    cloudAutomationsEnabled: cloudWorkerAvailable(db),
  }
}

function visible(db: Db, member: Member, id: string) {
  const plugin = visiblePlugins(db, member, "all").find((item) => item.id === id)
  if (!plugin) throw new LibraryError(404, "No such plugin")
  return plugin
}

function objectFor(db: Db, member: Member, objectId: string) {
  for (const plugin of visiblePlugins(db, member, "all")) {
    const object = objectsOf(db, plugin.id).find((item) => item.id === objectId)
    if (object) return object
  }
  throw new LibraryError(404, "No such item")
}

function libraryRevision(db: Db) {
  const row = one(UpdatedRow, db.prepare("SELECT max(updated_at) AS at FROM plugins").get())
  return String(row?.at ?? 0)
}

function orgDirectory(db: Db, member: Member) {
  const settings = readSettings(db)
  const owner = listMembers(db).find((person) => person.role === "owner")
  return {
    ...organization(db, settings),
    features: ORG_FEATURES,
    capabilities: {},
    deploymentCapabilities: { deployment: "self_hosted" },
    organization: { ...organization(db, settings), ...(owner ? { owner: { memberId: owner.id, name: owner.name || owner.email } } : {}) },
    currentMember: {
      id: member.id,
      permissions: [
        ...permissionsOf(db, member),
        ...(canManageConnectors(db, member) ? ["connections.manage", "connections.view"] : []),
        ...(canShareOrgWide(member) ? ["sharing.share_org_wide"] : []),
      ],
    },
    members: listMembers(db)
      .filter((person) => person.status === "active")
      .map((person) => ({ id: person.id, user: { email: person.email, name: person.name || person.email } })),
    teams: listGroups(db).map((group) => ({
      id: group.id,
      name: group.name,
      memberIds: many(z.object({ member_id: z.string() }), db.prepare("SELECT member_id FROM group_members WHERE group_id = ?").all(group.id)).map((row) => row.member_id),
    })),
  }
}

function user(member: Member) {
  return { id: member.id, email: member.email, name: member.name || member.email }
}

function updatedAt(db: Db) {
  const row = one(UpdatedRow, db.prepare("SELECT max(at) AS at FROM (SELECT max(updated_at) AS at FROM providers UNION ALL SELECT max(updated_at) FROM policies)").get())
  const platform = tenantOf(db)?.platformProviders().map((provider) => provider.updatedAt) ?? []
  return new Date(Math.max(row?.at ?? 0, ...platform)).toISOString()
}

async function usableEntries(db: Db, member: Member, fetcher: typeof fetch) {
  const { entries } = await catalog(db, fetcher)
  return gatedEntries(db, member, entries)
}

async function usableModels(db: Db, member: Member, fetcher: typeof fetch) {
  return (await usableEntries(db, member, fetcher)).map((entry) => entry.id)
}

async function llmProvider(db: Db, c: Context<DenEnv>, fetcher: typeof fetch) {
  const settings = readSettings(db)
  const { member } = c.get("auth")
  const access = effectiveModelAccess(db, member)
  const models = (await usableEntries(db, member, fetcher)).map((entry) => ({
    id: entry.id,
    name: entry.id,
    retention: publishedRetention(entry.provider.retention),
    config: { id: entry.id, name: entry.id, tool_call: true, attachment: entry.images, modalities: { input: inputModalities(entry), output: ["text"] }, ...engineLimit(entry) },
  }))
  const origin = publicUrl(settings) ?? new URL(c.req.url).origin
  return {
    id: PROVIDER_ID,
    providerId: "seyali",
    name: settings.orgName,
    source: "custom",
    hasApiKey: true,
    credentialMode: "per_member",
    hasMyCredential: true,
    updatedAt: updatedAt(db),
    providerConfig: { npm: "@ai-sdk/openai-compatible", env: ["SEYALI_API_KEY"], options: { baseURL: `${origin}/v1` } },
    models,
    pinnedModelIds: access.defaultModel && models.some((model) => model.id === access.defaultModel) ? [access.defaultModel] : [],
  }
}
