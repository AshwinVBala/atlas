import type { Context, MiddlewareHandler } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z, ZodError } from "zod"
import { adoption, codingReport, GroupBy, toCsv, usageReport } from "./analytics.ts"
import { applyRetention, listLegalHolds, listTranscripts, placeLegalHold, releaseLegalHold } from "./compliance.ts"
import type { Db } from "./db.ts"
import { memberEnginePolicy } from "./engine-policy.ts"
import { audit, flushSiem, listAudit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import {
  assignRole,
  authenticate,
  createGroup,
  deleteGroup,
  deleteRole,
  getGroup,
  getMember,
  groupMemberIds,
  IdentityError,
  issueKey,
  listGroups,
  listKeys,
  listMembers,
  listRoles,
  memberGroupIds,
  OWNER_GRANTED,
  permissionsOf,
  PERMISSIONS,
  removeMember,
  renameGroup,
  revokeKey,
  roleAssignments,
  saveRole,
  setGroupMembers,
  signOutEverywhere,
  unassignRole,
  updateMember,
  type Authenticated,
  type Permission,
} from "./identity.ts"
import { deletePolicy, effectiveAgentPolicy, effectiveModelAccess, effectiveRetention, globMatch, ModelPolicySchema, readPolicy, RetentionPolicySchema, writePolicy } from "./policy.ts"
import { publishedRetention } from "./provider-retention.ts"
import { usageSummary } from "./credits.ts"
import { isRestricted } from "./cyber-grants.ts"
import { ipAllowed, readSettings, redactSettings, updateSettings } from "./settings.ts"
import { budgetStates, createBudget, deleteBudget, listBudgets } from "./spend.ts"
import { adminConnectionJson, ConnectorError, createConnection, deleteConnection, listConnections, setEnabled, setSharedSecret } from "./connectors.ts"
import { ArtifactError, deleteArtifact, isArtifactPlugin, listArtifacts, pluginOf, revisionCounts, savedRowCount } from "./artifacts.ts"
import { accessJson, addGrant, createPlugin, currentFiles, LibraryError, objectJson, objectModels, objectsOf, pluginJson, removeGrant, setModels, setStatus, updateObject, visiblePlugins } from "./library.ts"
import { builtinCatalog, BuiltinName, installBuiltinSkill } from "./builtin-skills.ts"
import { catalog, checkOwnProvider, createProvider, deleteProvider, getProvider, isPlatformProvider, listProviders, logEgressRefusal, mergeProviderPatch, ProviderError, providerCatalog, providerFetcher, ProviderSchema, redactProvider, updateProvider, visibleFailures, warmCatalog } from "./providers.ts"
import { EgressError, REFUSED_ADDRESS } from "./egress.ts"
import { adminAutomation, adminOverview, allRunners, AutomationRequestError, cancelRun, getAutomation, getRun, getRunner, setActive } from "./automations.ts"
import { HandoffError } from "./handoff.ts"
import { allDevices, removeDevice } from "./push.ts"
import type { Services } from "./remote-sessions-api.ts"
import { testSlack } from "./slack.ts"
import { SESSION_COOKIE } from "./sso.ts"
import { systemResolver, type TxtResolver } from "./cyber-access.ts"
import { cyberReviewRoutes, vettedAccessRoutes } from "./cyber-api.ts"
import { planRules } from "./plans.ts"
import { cyberCapabilities } from "./report-command.ts"
import { createMemberByRule, describeDomainRules, removeDomainRule, saveDomainRule } from "./domain-rules.ts"
import { isCustomerOrg, orgIdOf, outboundAllowed, tenantOf } from "./tenant.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated; ip: string } }

const DAY = 86_400_000

const SETTINGS_PERMISSION: Record<string, Permission> = {
  orgName: "settings.manage",
  sso: "security.manage",
  domains: "security.manage",
  autoJoin: "security.manage",
  blockPersonalAccounts: "security.manage",
  ipAllowlist: "security.manage",
  trustedProxyHops: "security.manage",
  sessionHours: "security.manage",
  keyLifetimeDays: "security.manage",
  dlp: "security.manage",
  siem: "security.manage",
  slack: "security.manage",
  modelPrices: "spend.manage",
  zeroDataRetention: "retention.manage",
  zdrAllowRetainingModels: "owners.manage",
  privacy: "owners.manage",
  onlyZeroRetentionModels: "retention.manage",
  retentionDays: "retention.manage",
  collaboration: "settings.manage",
  mobileApp: "security.manage",
  remoteSessions: "security.manage",
  handoff: "security.manage",
  sandbox: "security.manage",
  domainRules: "members.manage",
}

export function adminRoutes(db: Db, services: Services, fetcher: typeof fetch = fetch, resolver: TxtResolver = systemResolver) {
  const app = new Hono<Env>()

  app.onError((error, c) => {
    if (error instanceof ZodError) return c.json({ error: "invalid", issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, 400)
    if (error instanceof IdentityError) return c.json({ error: error.message }, error.status)
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not JSON" }, 400)
    if (error instanceof RequestError) return c.json({ error: error.message }, error.status)
    if (error instanceof ProviderError) return c.json({ error: error.message }, error.status)
    if (error instanceof EgressError) {
      logEgressRefusal(db, error, { during: "provider saved", path: c.req.path })
      return c.json({ error: REFUSED_ADDRESS }, 400)
    }
    if (error instanceof LibraryError) return c.json({ error: error.message }, error.status)
    if (error instanceof ArtifactError) return c.json({ error: error.message }, error.status)
    if (error instanceof ConnectorError) return c.json({ error: error.message }, error.status)
    if (error instanceof AutomationRequestError) return c.json({ error: error.message }, error.status)
    console.error(error)
    return c.json({ error: "Internal error" }, 500)
  })

  app.use("*", async (c, next) => {
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.json({ error: `Requests from ${ip} are not allowed by your organization` }, 403)
    const header = c.req.header("authorization")
    const bearer = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : c.req.header("x-api-key")?.trim()
    const cookie = bearer ? undefined : getCookie(c, SESSION_COOKIE)
    if (cookie && c.req.method !== "GET" && c.req.header("x-seyali-csrf") !== "1") return c.json({ error: "Missing x-seyali-csrf header" }, 403)
    const secret = bearer ?? cookie
    const auth = secret ? authenticate(db, secret, bearer ? ["admin", "session"] : ["session"]) : undefined
    if (!auth) return c.json({ error: "Sign in to the Seyali Admin Console" }, 401)
    c.set("auth", auth)
    c.set("ip", ip)
    await next()
  })

  const can = (permission: Permission): MiddlewareHandler<Env> => async (c, next) => {
    if (!permissionsOf(db, c.get("auth").member).has(permission)) return c.json({ error: `You need the ${permission} permission` }, 403)
    await next()
  }
  const ownProviders: MiddlewareHandler<Env> = async (c, next) => {
    const tenant = tenantOf(db)
    if (tenant && !outboundAllowed(db))
      return c.json({ error: `The ${planRules(tenant.plan()).label} plan uses the models ParaFrames offers. Connecting your own model endpoints is part of Enterprise.` }, 403)
    await next()
  }
  const log = (c: Context<Env>, action: string, target = "", detail: Record<string, unknown> = {}) =>
    audit(db, { actor: c.get("auth").member.email, action, target, detail, ip: c.get("ip") })

  app.get("/me", (c) => {
    const { member } = c.get("auth")
    const tenant = tenantOf(db)
    return c.json({
      member,
      permissions: [...permissionsOf(db, member)],
      organization: { id: orgIdOf(db), kind: tenant?.kind ?? "internal", plan: tenant?.plan() ?? null, locked: tenant?.lockedSettings() ?? [], ownProviders: outboundAllowed(db), privacyPaused: tenant?.privacyPaused() ?? false },
      capabilities: cyberCapabilities(db, member),
    })
  })

  const customer = isCustomerOrg(db)
  app.get("/permissions", (c) => c.json({ permissions: customer ? PERMISSIONS.filter((permission) => !OWNER_GRANTED.includes(permission)) : PERMISSIONS }))

  app.route("/vetted-access", vettedAccessRoutes(db, resolver))
  if (!customer) app.route("/cyber-review", cyberReviewRoutes(db, resolver))

  app.get("/me/keys", (c) => c.json({ keys: listKeys(db, c.get("auth").member.id).filter((key) => key.kind === "personal") }))
  app.post("/me/keys", async (c) => {
    const { member } = c.get("auth")
    const input = z.object({ name: z.string().max(80).default("CLI") }).parse(await c.req.json().catch(() => ({})))
    const days = readSettings(db).keyLifetimeDays
    const { record, secret } = issueKey(db, { memberId: member.id, kind: "personal", name: input.name, lifetimeMs: days ? days * DAY : null })
    log(c, "key.issued", member.email, { keyId: record.id, name: record.name, self: true })
    return c.json({ key: record, secret }, 201)
  })
  app.delete("/me/keys/:id", (c) => {
    const { member } = c.get("auth")
    const key = listKeys(db, member.id).find((item) => item.id === c.req.param("id") && item.kind === "personal")
    if (!key) return c.json({ error: "No such key" }, 404)
    revokeKey(db, key.id)
    log(c, "key.revoked", member.email, { keyId: key.id, self: true })
    return c.body(null, 204)
  })

  app.get("/settings", can("members.read"), (c) => c.json(redactSettings(readSettings(db))))
  app.patch("/settings", async (c) => {
    const patch = z.record(z.string(), z.unknown()).parse(await c.req.json())
    const held = permissionsOf(db, c.get("auth").member)
    const locked = Object.keys(patch).filter((key) => tenantOf(db)?.lockedSettings().includes(key))
    if (locked.length) return c.json({ error: `ParaFrames sets these for every customer organization: ${locked.join(", ")}` }, 403)
    const missing = Object.keys(patch).filter((key) => !held.has(SETTINGS_PERMISSION[key] ?? "owners.manage"))
    if (missing.length) return c.json({ error: `You cannot change: ${missing.join(", ")}` }, 403)
    const before = readSettings(db)
    const next = updateSettings(db, patch)
    log(c, "settings.updated", "", { keys: Object.keys(patch) })
    if (before.zdrAllowRetainingModels !== next.zdrAllowRetainingModels)
      log(c, next.zdrAllowRetainingModels ? "zdr.exception_granted" : "zdr.exception_removed", "org", { via: "console", scope: "organization" })
    if (before.onlyZeroRetentionModels !== next.onlyZeroRetentionModels) log(c, "zdr.zero_retention_models_only", "org", { on: next.onlyZeroRetentionModels })
    if (before.privacy.hideDetails !== next.privacy.hideDetails) log(c, next.privacy.hideDetails ? "privacy.details_hidden" : "privacy.details_not_hidden", "org", { secretsHidden: true })
    if (before.privacy.ownProviders !== next.privacy.ownProviders) log(c, next.privacy.ownProviders ? "privacy.own_providers_on" : "privacy.own_providers_off", "org", {})
    return c.json(redactSettings(next))
  })

  app.get("/providers", can("models.manage"), ownProviders, (c) => c.json({ providers: listProviders(db).map(redactProvider) }))
  app.get("/providers/catalog", can("models.manage"), async (c) => {
    const { entries, failures } = await catalog(db, fetcher)
    const { failures: shown, notice } = visibleFailures(failures)
    if (!outboundAllowed(db)) {
      const rules = readPolicy(db, "models", { type: "org" }) ?? ModelPolicySchema.parse({})
      const allow = rules.allow.length ? rules.allow : ["*"]
      const settings = readSettings(db)
      const usable = entries.filter((entry) => allow.some((pattern) => globMatch(pattern, entry.id)) && !rules.deny.some((pattern) => globMatch(pattern, entry.id)))
      return c.json({
        ownProviders: false,
        models: usable.map((entry) => ({ id: entry.id, images: entry.images, context: entry.limits.context, output: entry.limits.output, premium: rules.premium.some((pattern) => globMatch(pattern, entry.id)), vetted: isRestricted(settings, entry.id), retention: publishedRetention(entry.provider.retention) })),
        failures: [],
        notice,
      })
    }
    return c.json({
      ownProviders: true,
      models: entries.map((entry) => {
        const platform = isPlatformProvider(db, entry.provider)
        return { id: entry.id, provider: platform ? null : entry.provider.name, providerId: platform ? null : entry.provider.id, upstream: entry.upstream, images: entry.images, imagesSetByAdmin: entry.imagesSetByAdmin, context: entry.limits.context, output: entry.limits.output, retention: publishedRetention(entry.provider.retention) }
      }),
      failures: shown.map((failure) => ({ provider: failure.provider, message: failure.message })),
      notice,
    })
  })
  app.post("/providers", can("owners.manage"), ownProviders, async (c) => {
    const config = ProviderSchema.parse(await c.req.json())
    await checkOwnProvider(db, config)
    const provider = createProvider(db, config)
    log(c, "provider.created", provider.name, { id: provider.id, kind: provider.kind, baseURL: provider.baseURL, prefix: provider.prefix })
    void warmCatalog(db, fetcher).catch(() => undefined)
    return c.json({ provider: redactProvider(provider) }, 201)
  })
  app.patch("/providers/:id", can("owners.manage"), ownProviders, async (c) => {
    const patch: unknown = await c.req.json()
    const current = getProvider(db, c.req.param("id"))
    if (!current) return c.json({ error: "No such provider" }, 404)
    await checkOwnProvider(db, mergeProviderPatch(current, patch))
    const provider = updateProvider(db, current.id, patch)
    log(c, "provider.updated", provider.name, { id: provider.id, enabled: provider.enabled, imageInput: provider.imageInput, modelLimits: provider.modelLimits, omitFields: provider.omitFields, retention: provider.retention })
    void warmCatalog(db, fetcher).catch(() => undefined)
    return c.json({ provider: redactProvider(provider) })
  })
  app.delete("/providers/:id", can("owners.manage"), ownProviders, (c) => {
    const provider = getProvider(db, c.req.param("id"))
    if (!provider || !deleteProvider(db, provider.id)) return c.json({ error: "No such provider" }, 404)
    log(c, "provider.deleted", provider.name, { id: provider.id })
    return c.body(null, 204)
  })
  app.post("/providers/:id/test", can("models.manage"), ownProviders, async (c) => {
    const provider = getProvider(db, c.req.param("id"))
    if (!provider) return c.json({ error: "No such provider" }, 404)
    try {
      const entries = await providerCatalog(provider, providerFetcher(db, provider, fetcher))
      return c.json({ ok: true, models: entries.map((entry) => entry.id) })
    } catch (failure) {
      if (failure instanceof EgressError) {
        logEgressRefusal(db, failure, { providerId: provider.id, during: "test" })
        return c.json({ ok: false, message: REFUSED_ADDRESS })
      }
      return c.json({ ok: false, message: failure instanceof Error ? failure.message : String(failure) })
    }
  })

  app.get("/library", can("library.manage"), (c) => {
    const { member } = c.get("auth")
    const owners = new Map(listMembers(db).map((person) => [person.id, person.email]))
    return c.json({
      plugins: visiblePlugins(db, member, "all").filter((plugin) => !isArtifactPlugin(db, plugin.id)).map((plugin) => ({
        ...pluginJson(db, plugin),
        owner: owners.get(plugin.owner_member_id) ?? "",
        access: accessJson(db, plugin),
        items: objectsOf(db, plugin.id).map((object) => ({ ...objectJson(db, object), files: currentFiles(db, object).map((file) => file.path), models: objectModels(object) })),
      })),
    })
  })
  const offeredModels = async () => new Set((await catalog(db, fetcher)).entries.map((entry) => entry.id))
  app.get("/library/builtin", can("library.manage"), async (c) => c.json({ skills: builtinCatalog(db), offeredModels: [...(await offeredModels())].sort() }))
  app.post("/library/builtin/:name", can("library.manage"), async (c) => {
    const name = BuiltinName.parse(c.req.param("name"))
    const input = z.object({ orgWide: z.boolean().optional(), models: z.array(z.string().max(200)).max(50).optional() }).parse(await c.req.json().catch(() => ({})))
    const offered = input.models ? await offeredModels() : new Set<string>()
    const { plugin, outcome, models } = installBuiltinSkill(db, c.get("auth").member, name, { ...input, offered })
    if (outcome !== "unchanged") log(c, outcome === "added" ? "library.builtin_added" : "library.builtin_updated", plugin.name, { pluginId: plugin.id, builtin: name, models })
    return c.json({ plugin: pluginJson(db, plugin), outcome, models }, outcome === "added" ? 201 : 200)
  })
  app.put("/library/:id/items/:itemId/models", can("library.manage"), async (c) => {
    const input = z.object({ models: z.array(z.string().max(200)).max(50) }).parse(await c.req.json())
    const { plugin, models } = setModels(db, c.get("auth").member, c.req.param("itemId"), input.models, await offeredModels())
    log(c, "library.skill_models_set", plugin.name, { pluginId: plugin.id, configObjectId: c.req.param("itemId"), models })
    return c.json({ models })
  })
  app.post("/library", can("library.manage"), async (c) => {
    const { member } = c.get("auth")
    const { plugin } = createPlugin(db, member, await c.req.json())
    log(c, "library.plugin_created", plugin.name, { pluginId: plugin.id, via: "console" })
    return c.json({ plugin: pluginJson(db, plugin) }, 201)
  })
  app.put("/library/:id/items/:itemId", can("library.manage"), async (c) => {
    const input = z.object({ rawSourceText: z.string().min(1).max(200_000), description: z.string().max(1_024).optional() }).parse(await c.req.json())
    const { plugin, object } = updateObject(db, c.get("auth").member, c.req.param("itemId"), input)
    log(c, "library.item_updated", plugin.name, { pluginId: plugin.id, configObjectId: object.id })
    return c.json({ item: objectJson(db, object) })
  })
  for (const [path, status] of [["archive", "archived"], ["restore", "active"]] as const) {
    app.post(`/library/:id/${path}`, can("library.manage"), (c) => {
      const plugin = setStatus(db, c.get("auth").member, c.req.param("id"), status)
      log(c, `library.${path}d`, plugin.name, { pluginId: plugin.id })
      return c.json({ plugin: pluginJson(db, plugin) })
    })
  }
  app.post("/library/:id/access", can("library.manage"), async (c) => {
    const grant = addGrant(db, c.get("auth").member, c.req.param("id"), await c.req.json())
    log(c, "library.shared", c.req.param("id"), grant)
    return c.json({ grant }, 201)
  })
  app.delete("/library/:id/access/:grantId", can("library.manage"), (c) => {
    removeGrant(db, c.get("auth").member, c.req.param("id"), c.req.param("grantId"))
    log(c, "library.unshared", c.req.param("id"), { grantId: c.req.param("grantId") })
    return c.body(null, 204)
  })

  app.get("/artifacts", can("library.manage"), (c) => {
    const owners = new Map(listMembers(db).map((person) => [person.id, person.email]))
    const revisions = revisionCounts(db)
    return c.json({
      artifacts: listArtifacts(db).map((artifact) => {
        const plugin = pluginOf(db, artifact)
        return {
          id: artifact.id,
          title: artifact.title,
          description: artifact.description,
          owner: owners.get(artifact.owner_member_id) ?? "",
          access: accessJson(db, plugin),
          revisions: revisions.get(artifact.id) ?? 0,
          rows: savedRowCount(db, artifact.id),
          updatedAt: new Date(artifact.updated_at).toISOString(),
          url: `/artifacts/${artifact.id}`,
        }
      }),
    })
  })
  app.delete("/artifacts/:id", can("library.manage"), (c) => {
    const artifact = deleteArtifact(db, c.get("auth").member, c.req.param("id"))
    log(c, "artifact.deleted", artifact.title, { appId: artifact.id, via: "console" })
    return c.body(null, 204)
  })

  if (!customer) app.post("/slack/test", can("security.manage"), async (c) => c.json(await testSlack(db, fetcher)))
  app.get("/connectors", can("connectors.manage"), (c) => c.json({ connectors: listConnections(db).map(adminConnectionJson) }))
  app.post("/connectors", can("connectors.manage"), async (c) => {
    const connection = createConnection(db, c.get("auth").member, await c.req.json())
    log(c, "connector.created", connection.name, { id: connection.id, url: connection.url, via: "console" })
    return c.json({ connector: adminConnectionJson(connection) }, 201)
  })
  app.put("/connectors/:id/shared-key", can("connectors.manage"), async (c) => {
    const { apiKey } = z.object({ apiKey: z.string().min(1).max(4_096) }).parse(await c.req.json())
    setSharedSecret(db, c.get("auth").member, c.req.param("id"), apiKey)
    log(c, "connector.key_set", c.req.param("id"), { scope: "shared" })
    return c.body(null, 204)
  })
  for (const [path, enabled] of [["enable", true], ["disable", false]] as const) {
    app.post(`/connectors/:id/${path}`, can("connectors.manage"), (c) => {
      setEnabled(db, c.get("auth").member, c.req.param("id"), enabled)
      log(c, `connector.${path}d`, c.req.param("id"))
      return c.body(null, 204)
    })
  }
  app.delete("/connectors/:id", can("connectors.manage"), (c) => {
    const connection = deleteConnection(db, c.get("auth").member, c.req.param("id"))
    log(c, "connector.deleted", connection.name, { id: connection.id })
    return c.body(null, 204)
  })

  app.get("/members", can("members.read"), (c) =>
    c.json({ members: listMembers(db).map((member) => ({ ...member, groups: memberGroupIds(db, member.id) })) }),
  )
  app.post("/members", can("members.manage"), async (c) => {
    const input = z
      .object({ email: z.string(), name: z.string().optional(), role: z.enum(["owner", "admin", "member"]).optional(), seatTier: z.enum(["standard", "premium"]).optional() })
      .parse(await c.req.json())
    if (input.role === "owner" && c.get("auth").member.role !== "owner") return c.json({ error: "Only an owner can add an owner" }, 403)
    const member = createMemberByRule(db, input, readSettings(db).domains, { via: "invite", actor: c.get("auth").member.email, ip: c.get("ip") })
    log(c, "member.created", member.email, { role: member.role, seatTier: member.seat_tier })
    return c.json({ member }, 201)
  })
  app.get("/domain-rules", can("members.read"), (c) => c.json({ rules: describeDomainRules(db) }))
  app.put("/domain-rules/:domain", can("members.manage"), async (c) => {
    const rule = saveDomainRule(db, c.req.param("domain"), await c.req.json())
    log(c, "domain_rule.saved", rule.domain, { groupIds: rule.groupIds, seat: rule.seat })
    return c.json({ rules: describeDomainRules(db) })
  })
  app.delete("/domain-rules/:domain", can("members.manage"), (c) => {
    const domain = c.req.param("domain").trim().toLowerCase()
    if (!removeDomainRule(db, domain)) return c.json({ error: `No rule for ${domain}` }, 404)
    log(c, "domain_rule.removed", domain)
    return c.json({ rules: describeDomainRules(db) })
  })
  app.patch("/members/:id", can("members.manage"), async (c) => {
    const patch = z
      .object({ name: z.string().optional(), role: z.enum(["owner", "admin", "member"]).optional(), seatTier: z.enum(["standard", "premium"]).optional(), status: z.enum(["active", "suspended"]).optional() })
      .parse(await c.req.json())
    const member = updateMember(db, c.req.param("id"), patch, c.get("auth").member)
    log(c, "member.updated", member.email, patch)
    return c.json({ member })
  })
  app.delete("/members/:id", can("members.manage"), (c) => {
    const member = removeMember(db, c.req.param("id"), c.get("auth").member)
    log(c, "member.removed", member.email)
    return c.body(null, 204)
  })
  app.post("/members/:id/sign-out", can("members.signout"), (c) => {
    const member = mustMember(db, c.req.param("id"))
    const at = signOutEverywhere(db, member.id)
    log(c, "member.signed_out_everywhere", member.email)
    return c.json({ signedOutAt: at })
  })
  app.get("/members/:id/keys", can("members.read"), (c) => c.json({ keys: listKeys(db, mustMember(db, c.req.param("id")).id) }))
  app.post("/members/:id/keys", can("members.manage"), async (c) => {
    const member = mustMember(db, c.req.param("id"))
    const input = z.object({ name: z.string().max(80).default("CLI") }).parse(await c.req.json().catch(() => ({})))
    const days = readSettings(db).keyLifetimeDays
    const { record, secret } = issueKey(db, { memberId: member.id, kind: "personal", name: input.name, lifetimeMs: days ? days * DAY : null })
    log(c, "key.issued", member.email, { keyId: record.id, name: record.name })
    return c.json({ key: record, secret }, 201)
  })
  app.delete("/keys/:id", can("members.manage"), (c) => {
    if (!listKeys(db).some((key) => key.id === c.req.param("id"))) return c.json({ error: "No such key" }, 404)
    revokeKey(db, c.req.param("id"))
    log(c, "key.revoked", c.req.param("id"))
    return c.body(null, 204)
  })
  app.get("/members/:id/effective", can("members.read"), (c) => {
    const member = mustMember(db, c.req.param("id"))
    const access = effectiveModelAccess(db, member)
    return c.json({
      agent: effectiveAgentPolicy(db, member),
      models: { defaultModel: access.defaultModel, defaultEffort: access.defaultEffort, maxEffort: access.maxEffort },
      retention: effectiveRetention(db, member),
      budgets: budgetStates(db, member),
      engine: memberEnginePolicy(db, member),
    })
  })

  app.get("/admin-keys", can("settings.manage"), (c) => c.json({ keys: listKeys(db).filter((key) => key.kind === "admin") }))
  app.post("/admin-keys", can("settings.manage"), async (c) => {
    const input = z.object({ name: z.string().min(1).max(80), days: z.number().int().min(1).max(365).default(90) }).parse(await c.req.json())
    const { record, secret } = issueKey(db, { memberId: c.get("auth").member.id, kind: "admin", name: input.name, lifetimeMs: input.days * DAY })
    log(c, "admin_key.issued", record.id, { name: record.name })
    return c.json({ key: record, secret }, 201)
  })

  app.get("/scim-tokens", can("security.manage"), (c) => c.json({ keys: listKeys(db).filter((key) => key.kind === "scim") }))
  app.post("/scim-tokens", can("security.manage"), async (c) => {
    const input = z.object({ name: z.string().min(1).max(80).default("Identity provider") }).parse(await c.req.json().catch(() => ({})))
    const { record, secret } = issueKey(db, { memberId: c.get("auth").member.id, kind: "scim", name: input.name })
    log(c, "scim_token.issued", record.id, { name: record.name })
    return c.json({ key: record, secret }, 201)
  })

  app.get("/groups", can("members.read"), (c) =>
    c.json({ groups: listGroups(db).map((group) => ({ ...group, members: groupMemberIds(db, group.id) })) }),
  )
  app.post("/groups", can("groups.manage"), async (c) => {
    const group = createGroup(db, z.object({ name: z.string() }).parse(await c.req.json()))
    log(c, "group.created", group.name)
    return c.json({ group }, 201)
  })
  app.patch("/groups/:id", can("groups.manage"), async (c) => {
    const { name } = z.object({ name: z.string().min(1) }).parse(await c.req.json())
    renameGroup(db, c.req.param("id"), name)
    log(c, "group.renamed", c.req.param("id"), { name })
    return c.json({ group: getGroup(db, c.req.param("id")) })
  })
  app.delete("/groups/:id", can("groups.manage"), (c) => {
    const group = getGroup(db, c.req.param("id"))
    if (!group) return c.json({ error: "No such group" }, 404)
    deleteGroup(db, group.id)
    log(c, "group.deleted", group.name)
    return c.body(null, 204)
  })
  app.put("/groups/:id/members", can("groups.manage"), async (c) => {
    const { members } = z.object({ members: z.array(z.string()) }).parse(await c.req.json())
    setGroupMembers(db, c.req.param("id"), members)
    log(c, "group.members_set", c.req.param("id"), { count: members.length })
    return c.json({ members: groupMemberIds(db, c.req.param("id")) })
  })

  app.get("/roles", can("members.read"), (c) => c.json({ roles: listRoles(db), assignments: roleAssignments(db) }))
  app.post("/roles", can("roles.manage"), async (c) => {
    const input = z.object({ name: z.string().min(1).max(80), permissions: z.array(z.string()) }).parse(await c.req.json())
    const id = saveRole(db, input, c.get("auth").member)
    log(c, "role.created", input.name, { permissions: input.permissions })
    return c.json({ id }, 201)
  })
  app.patch("/roles/:id", can("roles.manage"), async (c) => {
    const input = z.object({ name: z.string().min(1).max(80), permissions: z.array(z.string()) }).parse(await c.req.json())
    saveRole(db, { ...input, id: c.req.param("id") }, c.get("auth").member)
    log(c, "role.updated", input.name, { permissions: input.permissions })
    return c.json({ id: c.req.param("id") })
  })
  app.delete("/roles/:id", can("roles.manage"), (c) => {
    if (!listRoles(db).some((role) => role.id === c.req.param("id"))) return c.json({ error: "No such role" }, 404)
    deleteRole(db, c.req.param("id"), c.get("auth").member)
    log(c, "role.deleted", c.req.param("id"))
    return c.body(null, 204)
  })
  app.post("/roles/:id/assignments", can("roles.manage"), async (c) => {
    const input = z.object({ subjectType: z.enum(["member", "group"]), subjectId: z.string() }).parse(await c.req.json())
    assignRole(db, c.req.param("id"), input.subjectType, input.subjectId, c.get("auth").member)
    log(c, "role.assigned", c.req.param("id"), input)
    return c.body(null, 204)
  })
  app.delete("/roles/:id/assignments/:type/:subject", can("roles.manage"), (c) => {
    const type = z.enum(["member", "group"]).parse(c.req.param("type"))
    if (!listRoles(db).some((role) => role.id === c.req.param("id"))) return c.json({ error: "No such role" }, 404)
    unassignRole(db, c.req.param("id"), type, c.req.param("subject"), c.get("auth").member)
    log(c, "role.unassigned", c.req.param("id"), { subjectType: type, subjectId: c.req.param("subject") })
    return c.body(null, 204)
  })

  const Kind = z.enum(["agent", "models", "retention"])
  const policyPermission = (kind: z.infer<typeof Kind>): Permission =>
    kind === "agent" ? "policies.manage" : kind === "models" ? "models.manage" : "retention.manage"
  app.get("/policies/:kind", can("members.read"), (c) => {
    const kind = Kind.parse(c.req.param("kind"))
    return c.json({ org: readPolicy(db, kind, { type: "org" }) ?? null })
  })
  app.put("/policies/:kind", async (c) => {
    const kind = Kind.parse(c.req.param("kind"))
    if (kind === "retention") return c.json({ error: "Set organization retention and zero data retention in settings" }, 400)
    requirePermission(db, c, policyPermission(kind))
    const body = writePolicy(db, kind, { type: "org" }, await c.req.json())
    log(c, `policy.${kind}.updated`, "org")
    return c.json({ org: body })
  })
  app.get("/groups/:id/policies/:kind", can("members.read"), (c) => {
    const kind = Kind.parse(c.req.param("kind"))
    if (!getGroup(db, c.req.param("id"))) return c.json({ error: "No such group" }, 404)
    return c.json({ group: readPolicy(db, kind, { type: "group", id: c.req.param("id") }) ?? null })
  })
  app.put("/groups/:id/policies/:kind", async (c) => {
    const kind = Kind.parse(c.req.param("kind"))
    requirePermission(db, c, policyPermission(kind))
    const groupId = c.req.param("id")
    if (!getGroup(db, groupId)) return c.json({ error: "No such group" }, 404)
    const input: unknown = await c.req.json()
    const exceptionBefore = readPolicy(db, "retention", { type: "group", id: groupId })?.allowRetainingModels ?? false
    const exceptionAfter = kind === "retention" ? RetentionPolicySchema.parse(input).allowRetainingModels : exceptionBefore
    if (exceptionBefore !== exceptionAfter) requirePermission(db, c, "owners.manage")
    let body: unknown
    try {
      body = writePolicy(db, kind, { type: "group", id: groupId }, input)
    } catch (error) {
      if (error instanceof Error && !(error instanceof ZodError)) return c.json({ error: error.message }, 400)
      throw error
    }
    log(c, `policy.${kind}.updated`, groupId)
    if (exceptionBefore !== exceptionAfter) log(c, exceptionAfter ? "zdr.exception_granted" : "zdr.exception_removed", groupId, { via: "console", scope: "group", groupIds: [groupId] })
    return c.json({ group: body })
  })
  app.delete("/groups/:id/policies/:kind", async (c) => {
    const kind = Kind.parse(c.req.param("kind"))
    requirePermission(db, c, policyPermission(kind))
    if (!getGroup(db, c.req.param("id"))) return c.json({ error: "No such group" }, 404)
    const hadException = kind === "retention" && (readPolicy(db, "retention", { type: "group", id: c.req.param("id") })?.allowRetainingModels ?? false)
    deletePolicy(db, kind, c.req.param("id"))
    log(c, `policy.${kind}.removed`, c.req.param("id"))
    if (hadException) log(c, "zdr.exception_removed", c.req.param("id"), { via: "console", scope: "group", groupIds: [c.req.param("id")] })
    return c.body(null, 204)
  })

  app.get("/budgets", can("spend.manage"), (c) => c.json({ budgets: listBudgets(db) }))
  app.post("/budgets", can("spend.manage"), async (c) => {
    const id = createBudget(db, await c.req.json())
    log(c, "budget.created", id)
    return c.json({ id }, 201)
  })
  app.delete("/budgets/:id", can("spend.manage"), (c) => {
    if (!listBudgets(db).some((budget) => budget.id === c.req.param("id"))) return c.json({ error: "No such budget" }, 404)
    deleteBudget(db, c.req.param("id"))
    log(c, "budget.deleted", c.req.param("id"))
    return c.body(null, 204)
  })

  app.get("/usage", can("analytics.read"), (c) => c.json(usageSummary(db)))

  const range = (c: Context<Env>) => {
    const until = Number(c.req.query("until") ?? Date.now() + 1)
    const since = Number(c.req.query("since") ?? until - 30 * DAY)
    if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw new RequestError(400, "since must be before until (epoch milliseconds)")
    return { since, until }
  }
  app.get("/analytics/usage", can("analytics.read"), (c) => {
    const rows = usageReport(db, { ...range(c), groupBy: GroupBy.parse(c.req.query("groupBy") ?? "day") })
    return respond(c, rows)
  })
  app.get("/analytics/adoption", can("analytics.read"), (c) => c.json(adoption(db, range(c))))
  app.get("/analytics/coding", can("analytics.read"), (c) => respond(c, codingReport(db, range(c))))

  app.get("/audit", can("audit.read"), (c) => {
    const { since, until } = range(c)
    const rows = listAudit(db, { since, until, after: Number(c.req.query("after") ?? 0), limit: Number(c.req.query("limit") ?? 500) })
    return respond(c, rows)
  })

  app.get("/compliance/transcripts", can("compliance.read"), (c) => {
    const { since, until } = range(c)
    const rows = listTranscripts(db, { since, until, memberId: c.req.query("member") || undefined, limit: Number(c.req.query("limit") ?? 200) })
    if (c.req.query("format") && c.req.query("format") !== "json" && !permissionsOf(db, c.get("auth").member).has("compliance.export"))
      return c.json({ error: "You need the compliance.export permission" }, 403)
    log(c, "compliance.transcripts_read", c.req.query("member") ?? "", { since, until, count: rows.length, format: c.req.query("format") ?? "json" })
    return respond(c, rows)
  })
  app.get("/compliance/legal-holds", can("compliance.read"), (c) => c.json({ holds: listLegalHolds(db) }))
  app.post("/compliance/legal-holds", can("retention.manage"), async (c) => {
    const input = z.object({ memberId: z.string().nullable(), reason: z.string().min(1).max(500) }).parse(await c.req.json())
    if (input.memberId) mustMember(db, input.memberId)
    const id = placeLegalHold(db, input)
    log(c, "legal_hold.placed", input.memberId ?? "everyone", { reason: input.reason })
    return c.json({ id }, 201)
  })
  app.delete("/compliance/legal-holds/:id", can("retention.manage"), (c) => {
    if (!listLegalHolds(db).some((hold) => hold.id === c.req.param("id"))) return c.json({ error: "No such legal hold" }, 404)
    releaseLegalHold(db, c.req.param("id"))
    log(c, "legal_hold.released", c.req.param("id"))
    return c.body(null, 204)
  })
  app.post("/compliance/retention/run", can("retention.manage"), (c) => {
    const result = applyRetention(db)
    log(c, "retention.applied", "", result)
    return c.json(result)
  })
  app.post("/siem/flush", can("security.manage"), async (c) => c.json(await flushSiem(db)))

  const ownerOrAdmin: MiddlewareHandler<Env> = async (c, next) => {
    const { member } = c.get("auth")
    if (member.role !== "owner" && member.role !== "admin") return c.json({ error: "Only owners and admins can stop Automations" }, 403)
    await next()
  }
  app.get("/automations", can("automations.read"), (c) => c.json(adminOverview(db)))
  app.post("/automations/:id/deactivate", ownerOrAdmin, (c) => {
    const automation = setActive(db, adminAutomation(db, c.req.param("id")), false)
    log(c, "automation.deactivated", automation.name, { automationId: automation.id, ownerMemberId: automation.owner_member_id })
    return c.json({ id: automation.id, state: automation.state })
  })
  app.post("/automation-runs/:id/cancel", ownerOrAdmin, (c) => {
    const run = getRun(db, c.req.param("id"))
    const automation = run ? getAutomation(db, run.automation_id) : undefined
    if (!run || !automation) return c.json({ error: "No such run" }, 404)
    const cancelled = cancelRun(db, run)
    log(c, "automation.run_cancelled", automation.name, { automationId: automation.id, runId: run.id })
    return c.json({ id: cancelled.id, status: cancelled.status, cancelRequested: cancelled.cancel_requested === 1 })
  })

  app.get("/computers", can("members.read"), (c) => {
    const emails = new Map(listMembers(db).map((member) => [member.id, member.email]))
    const computers = services.hub.adminComputers(allRunners(db).filter((runner) => runner.platform !== "cloud")).map((computer) => ({ ...computer, email: emails.get(computer.memberId) ?? "" }))
    return c.json({ computers, devices: allDevices(db) })
  })
  app.post("/computers/:id/disconnect", can("members.signout"), (c) => {
    const runner = getRunner(db, c.req.param("id"))
    if (!runner) return c.json({ error: "No such computer" }, 404)
    services.hub.disconnect(runner.id)
    const owner = getMember(db, runner.member_id)
    log(c, "computer.disconnected", runner.id, { memberId: runner.member_id, email: owner?.email ?? "", label: runner.label ?? "", platform: runner.platform })
    return c.json({ computerId: runner.id, disconnected: true })
  })
  app.get("/handoffs", can("members.read"), (c) => c.json(services.handoff.admin()))
  if (!customer) app.get("/sandbox", can("members.read"), (c) => c.json(services.sandbox.status()))
  app.post("/handoffs/:id/discard", can("members.signout"), async (c) => {
    try {
      return c.json(await services.handoff.adminDiscard(c.get("auth").member.email, c.req.param("id")))
    } catch (error) {
      if (error instanceof HandoffError) return c.json({ error: error.message }, error.status === 404 ? 404 : 409)
      throw error
    }
  })
  app.delete("/push-devices/:id", can("members.signout"), (c) => {
    if (!removeDevice(db, c.req.param("id"))) return c.json({ error: "No such device" }, 404)
    log(c, "push.device_removed", c.req.param("id"), { by: "admin" })
    return c.body(null, 204)
  })
  if (!customer) app.post("/mobile-app/test", can("security.manage"), async (c) => {
    const result = await services.push.test(c.get("auth").member)
    log(c, "push.test_sent", c.get("auth").member.email, { ok: result.ok })
    return c.json(result)
  })

  return app
}

class RequestError extends Error {
  readonly status: 400 | 403 | 404
  constructor(status: 400 | 403 | 404, message: string) {
    super(message)
    this.status = status
  }
}

function requirePermission(db: Db, c: Context<Env>, permission: Permission) {
  if (!permissionsOf(db, c.get("auth").member).has(permission)) throw new RequestError(403, `You need the ${permission} permission`)
}

function mustMember(db: Db, id: string) {
  const member = getMember(db, id)
  if (!member) throw new IdentityError(404, "No such member")
  return member
}

function respond(c: Context<Env>, rows: readonly object[]) {
  const format = c.req.query("format") ?? "json"
  if (format === "csv") return c.body(toCsv(rows), 200, { "content-type": "text/csv; charset=utf-8" })
  if (format === "ndjson")
    return c.body(rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), 200, { "content-type": "application/x-ndjson" })
  return c.json({ data: rows })
}
