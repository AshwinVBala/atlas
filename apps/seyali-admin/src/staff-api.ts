import type { Context, MiddlewareHandler } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z, ZodError } from "zod"
import { cyberReviewRoutes } from "./cyber-api.ts"
import { allGrants, grantJson, listApplications, pendingCount, reviewerJson, STATUSES, systemResolver, type TxtResolver } from "./cyber-access.ts"
import type { Db } from "./db.ts"
import { listAudit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, permissionsOf, type Authenticated, type Permission } from "./identity.ts"
import { AllowanceOverrideSchema, PlanName, PLAN_RULES } from "./plans.ts"
import { monthKey, usageSummary } from "./credits.ts"
import { isLoopbackURL, publishedRetention } from "./provider-retention.ts"
import { PlatformError, type Organization, type Platform } from "./platform.ts"
import { pointsAtConsole } from "./egress.ts"
import { createProvider, creditPrice, deleteProvider, failureMessage, getProvider, listProviders, mergeProviderPatch, ProviderError, providerCatalog, ProviderSchema, redactProvider, updateProvider, type ProviderConfig } from "./providers.ts"
import { ipAllowed, readSettings } from "./settings.ts"
import { SESSION_COOKIE } from "./sso.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated; ip: string } }

export const STAFF_API = "/staff/api"

function failure(error: Error, c: Context<Env>) {
  if (error instanceof ZodError) return c.json({ error: "invalid", issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, 400)
  if (error instanceof PlatformError) return c.json({ error: error.message }, error.status)
  if (error instanceof ProviderError) return c.json({ error: error.message }, error.status)
  if (error instanceof SyntaxError) return c.json({ error: "The request body is not JSON" }, 400)
  console.error(error)
  return c.json({ error: "Internal error" }, 500)
}

export function staffAuthentication(internal: Db): MiddlewareHandler<Env> {
  return async (c, next) => {
    const settings = readSettings(internal)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.json({ error: `Requests from ${ip} are not allowed by your organization` }, 403)
    const header = c.req.header("authorization")
    const bearer = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : c.req.header("x-api-key")?.trim()
    const cookie = bearer ? undefined : getCookie(c, SESSION_COOKIE)
    if (cookie && c.req.method !== "GET" && c.req.header("x-seyali-csrf") !== "1") return c.json({ error: "Missing x-seyali-csrf header" }, 403)
    const secret = bearer ?? cookie
    const auth = secret ? authenticate(internal, secret, bearer ? ["admin", "session"] : ["session"]) : undefined
    if (!auth) return c.json({ error: "Sign in to the Seyali Admin Console" }, 401)
    const held = permissionsOf(internal, auth.member)
    if (!held.has("platform.manage") && !held.has("cyber.review")) return c.json({ error: "The staff area needs the platform.manage or cyber.review permission" }, 403)
    c.set("auth", auth)
    c.set("ip", ip)
    await next()
  }
}

function orgJson(platform: Platform, org: Organization) {
  return {
    id: org.id,
    name: org.name,
    kind: org.kind,
    plan: org.plan,
    planLabel: PLAN_RULES[org.plan].label,
    status: org.status,
    statusReason: org.status_reason,
    createdAt: org.created_at,
    deletedAt: org.deleted_at,
    purgeAfter: org.purge_after,
    purgedAt: org.purged_at,
    members: org.purged_at === null && org.status !== "deleted" ? platform.memberCount(org.id) : 0,
  }
}

const OrgInput = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["customer", "personal"]).default("customer"),
  plan: PlanName.optional(),
  ownerEmail: z.string().trim().toLowerCase().email(),
})

export function staffRoutes(platform: Platform, options: { fetcher?: typeof fetch; resolveTxt?: TxtResolver } = {}) {
  const internal = platform.internalDb
  const resolver = options.resolveTxt ?? systemResolver
  const fetcher = options.fetcher ?? fetch
  const app = new Hono<Env>()
  app.onError(failure)
  app.use("*", staffAuthentication(internal))

  const can = (permission: Permission): MiddlewareHandler<Env> => async (c, next) => {
    if (!permissionsOf(internal, c.get("auth").member).has(permission)) return c.json({ error: `You need the ${permission} permission` }, 403)
    await next()
  }
  const log = (c: Context<Env>, action: string, target = "", detail: Record<string, unknown> = {}) =>
    platform.audit({ actor: c.get("auth").member.email, action, target, detail, ip: c.get("ip") })
  const mustOrg = (id: string) => {
    const org = platform.row(id)
    if (!org || org.purged_at !== null) throw new PlatformError(404, "No such organization")
    return org
  }

  app.get("/me", (c) => {
    const { member } = c.get("auth")
    const held = permissionsOf(internal, member)
    return c.json({ member: { id: member.id, email: member.email, name: member.name }, platform: held.has("platform.manage"), cyberReview: held.has("cyber.review"), plans: PLAN_RULES })
  })

  app.get("/orgs", can("platform.manage"), (c) => c.json({ organizations: platform.list().map((org) => orgJson(platform, org)) }))
  app.post("/orgs", can("platform.manage"), async (c) => {
    const input = OrgInput.parse(await c.req.json())
    const { org } = platform.createOrganization({ name: input.name, kind: input.kind, plan: input.plan, owner: { email: input.ownerEmail }, actor: c.get("auth").member.email })
    return c.json({ organization: orgJson(platform, org) }, 201)
  })
  app.get("/orgs/:id", can("platform.manage"), (c) => c.json({ organization: orgJson(platform, mustOrg(c.req.param("id"))) }))
  app.post("/orgs/:id/suspend", can("platform.manage"), async (c) => {
    const input = z.object({ reason: z.string().trim().min(1).max(500) }).parse(await c.req.json())
    return c.json({ organization: orgJson(platform, platform.setStatus(c.req.param("id"), "suspended", input.reason, c.get("auth").member.email)) })
  })
  app.post("/orgs/:id/resume", can("platform.manage"), (c) =>
    c.json({ organization: orgJson(platform, platform.setStatus(c.req.param("id"), "active", null, c.get("auth").member.email)) }),
  )
  app.put("/orgs/:id/plan", can("platform.manage"), async (c) => {
    const input = z.object({ plan: PlanName }).parse(await c.req.json())
    return c.json({ organization: orgJson(platform, platform.setPlan(c.req.param("id"), input.plan, c.get("auth").member.email)) })
  })
  const usageOf = (org: Organization) => {
    const db = org.purged_at === null && org.status !== "deleted" ? platform.orgDb(org.id) : undefined
    return {
      ...(db ? usageSummary(db) : null),
      override: platform.allowanceOverride(org.id),
      grants: platform.creditGrants(org.id, monthKey()),
    }
  }
  app.get("/usage", can("platform.manage"), (c) =>
    c.json({ organizations: platform.list().filter((org) => org.kind !== "internal" && org.purged_at === null).map((org) => ({ id: org.id, name: org.name, plan: org.plan, usage: usageOf(org) })) }),
  )
  app.get("/orgs/:id/usage", can("platform.manage"), (c) => c.json({ usage: usageOf(mustOrg(c.req.param("id"))) }))
  app.put("/orgs/:id/allowance", can("platform.manage"), async (c) => {
    const input = z.object({ override: AllowanceOverrideSchema.nullable() }).parse(await c.req.json())
    platform.setAllowanceOverride(c.req.param("id"), input.override, c.get("auth").member.email)
    return c.json({ usage: usageOf(mustOrg(c.req.param("id"))) })
  })
  app.post("/orgs/:id/credits", can("platform.manage"), async (c) => {
    const input = z.object({ credits: z.number().positive().max(100_000_000), reason: z.string().trim().min(1).max(500) }).parse(await c.req.json())
    const grant = platform.grantCredits(c.req.param("id"), { ...input, month: monthKey() }, c.get("auth").member.email)
    return c.json({ grant, usage: usageOf(mustOrg(c.req.param("id"))) }, 201)
  })
  app.delete("/orgs/:id", can("platform.manage"), (c) => c.json({ organization: orgJson(platform, platform.softDelete(c.req.param("id"), c.get("auth").member.email)) }))
  app.post("/orgs/:id/restore", can("platform.manage"), (c) => c.json({ organization: orgJson(platform, platform.restore(c.req.param("id"), c.get("auth").member.email)) }))

  const notConsole = (config: ProviderConfig) => {
    if (config.baseURL && pointsAtConsole(config.baseURL, { hosts: [platform.publicHost, platform.internalHost], port: platform.consolePort }))
      throw new PlatformError(400, "That base URL is this console. Use the address this console's host reaches the model server at, such as http://127.0.0.1:8000/v1, not the console's own address.")
  }
  app.get("/providers", can("platform.manage"), (c) => c.json({ providers: listProviders(platform.platformDb).map(redactProvider) }))
  app.get("/providers/catalog", can("platform.manage"), async (c) => {
    const providers = listProviders(platform.platformDb).filter((provider) => provider.enabled)
    const results = await Promise.allSettled(providers.map((provider) => providerCatalog(provider, fetcher)))
    const models: Record<string, unknown>[] = []
    const failures: { provider: string; providerId: string; message: string }[] = []
    results.forEach((result, index) => {
      const provider = providers[index]
      if (!provider) return
      if (result.status === "rejected") failures.push({ provider: provider.name, providerId: provider.id, message: failureMessage(internal, provider, result.reason) })
      else
        for (const entry of result.value)
          models.push({
            id: entry.id,
            provider: provider.name,
            providerId: provider.id,
            upstream: entry.upstream,
            images: entry.images,
            imagesSetByAdmin: entry.imagesSetByAdmin,
            context: entry.limits.context,
            output: entry.limits.output,
            price: creditPrice(entry),
            priceSet: provider.credits[entry.upstream] !== undefined,
            selfHosted: isLoopbackURL(provider.kind === "openai" ? provider.baseURL : null),
            retention: provider.retention,
            retentionLabel: publishedRetention(provider.retention).label,
          })
    })
    return c.json({ models, failures })
  })
  app.post("/providers", can("platform.manage"), async (c) => {
    const config = ProviderSchema.parse(await c.req.json())
    notConsole(config)
    const provider = createProvider(platform.platformDb, config)
    log(c, "platform.provider_created", provider.name, { id: provider.id, kind: provider.kind, baseURL: provider.baseURL, prefix: provider.prefix })
    return c.json({ provider: redactProvider(provider) }, 201)
  })
  app.patch("/providers/:id", can("platform.manage"), async (c) => {
    const patch: unknown = await c.req.json()
    const current = getProvider(platform.platformDb, c.req.param("id"))
    if (!current) return c.json({ error: "No such provider" }, 404)
    notConsole(mergeProviderPatch(current, patch))
    const provider = updateProvider(platform.platformDb, current.id, patch)
    log(c, "platform.provider_updated", provider.name, { id: provider.id, enabled: provider.enabled, baseURL: provider.baseURL, imageInput: provider.imageInput, modelLimits: provider.modelLimits, omitFields: provider.omitFields, retention: provider.retention, credits: provider.credits })
    return c.json({ provider: redactProvider(provider) })
  })
  app.delete("/providers/:id", can("platform.manage"), (c) => {
    const provider = getProvider(platform.platformDb, c.req.param("id"))
    if (!provider || !deleteProvider(platform.platformDb, provider.id)) return c.json({ error: "No such provider" }, 404)
    log(c, "platform.provider_deleted", provider.name, { id: provider.id })
    return c.body(null, 204)
  })
  app.post("/providers/:id/test", can("platform.manage"), async (c) => {
    const provider = getProvider(platform.platformDb, c.req.param("id"))
    if (!provider) return c.json({ error: "No such provider" }, 404)
    try {
      const entries = await providerCatalog(provider, fetcher)
      return c.json({ ok: true, models: entries.map((entry) => entry.id) })
    } catch (error) {
      return c.json({ ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  })

  app.get("/privacy", can("platform.manage"), (c) => c.json({ privacy: platform.privacy.state() }))
  app.put("/privacy", can("platform.manage"), async (c) => {
    const input = z.object({ paused: z.boolean(), reason: z.string().trim().min(1).max(500) }).parse(await c.req.json())
    return c.json({ privacy: platform.privacy.set(input.paused, input.reason, c.get("auth").member.email) })
  })

  app.get("/audit", can("platform.manage"), (c) => {
    const since = Number(c.req.query("since") ?? 0)
    const after = Number(c.req.query("after") ?? 0)
    return c.json({ events: listAudit(platform.platformDb, { since: Number.isFinite(since) ? since : 0, after: Number.isFinite(after) ? after : 0, limit: 500 }) })
  })

  const reviewable = () => platform.list().filter((org) => org.purged_at === null && org.status !== "deleted")
  app.get("/cyber-review/summary", can("cyber.review"), (c) => {
    let pending = 0
    for (const org of reviewable()) {
      const db = platform.orgDb(org.id)
      if (db) pending += pendingCount(db)
    }
    return c.json({ pending })
  })
  app.get("/cyber-review/applications", can("cyber.review"), (c) => {
    const raw = c.req.query("status")
    const status = raw ? z.enum(STATUSES).parse(raw) : undefined
    const applications = reviewable().flatMap((org) => {
      const db = platform.orgDb(org.id)
      return db ? listApplications(db, status).map((application) => ({ ...reviewerJson(db, application, false), orgId: org.id, orgName: org.name, orgPlan: org.plan })) : []
    })
    applications.sort((left, right) => right.submittedAt - left.submittedAt)
    return c.json({ applications })
  })

  app.get("/cyber-review/grants", can("cyber.review"), (c) => {
    const grants = reviewable().flatMap((org) => {
      const db = platform.orgDb(org.id)
      if (!db) return []
      const settings = readSettings(db)
      return allGrants(db).map((grant) => ({ ...grantJson(db, grant, settings, true), orgId: org.id, orgName: org.name }))
    })
    return c.json({ grants })
  })

  const reviewApps = new Map<string, Hono<Env>>()
  app.all("/cyber-review/orgs/:orgId/*", can("cyber.review"), async (c) => {
    const org = mustOrg(c.req.param("orgId"))
    const db = platform.orgDb(org.id)
    if (!db || org.status === "deleted") return c.json({ error: "No such organization" }, 404)
    let sub = reviewApps.get(org.id)
    if (!sub) {
      sub = new Hono<Env>()
      sub.use("*", staffAuthentication(internal))
      sub.route("/", cyberReviewRoutes(db, resolver, internal))
      reviewApps.set(org.id, sub)
    }
    const url = new URL(c.req.url)
    url.pathname = url.pathname.slice(url.pathname.indexOf(`/orgs/${org.id}/`) + `/orgs/${org.id}`.length)
    return sub.fetch(new Request(url, c.req.raw), c.env)
  })
  platform.onPurge((orgId) => void reviewApps.delete(orgId))

  return app
}
