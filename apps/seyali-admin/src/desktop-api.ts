import { createHash, randomBytes } from "node:crypto"
import type { Context } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z } from "zod"
import type { Db } from "./db.ts"
import { memberEnginePolicy } from "./engine-policy.ts"
import { audit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, issueKey, memberGroupIds, revokeKey, type Authenticated, type Member } from "./identity.ts"
import { hashSecret, now } from "./ids.ts"
import { one } from "./json.ts"
import { effectiveModelAccess } from "./policy.ts"
import { catalog } from "./providers.ts"
import { readSettings, type Settings } from "./settings.ts"
import { SESSION_COOKIE } from "./sso.ts"

const GRANT_LIFETIME_MS = 5 * 60_000
const DAY = 86_400_000
const ORG_ID = "org_seyali"
const PROVIDER_ID = "lpr_seyali"
const DEN_API_PATH = "/api/den"

const GrantRow = z.object({ member_id: z.string(), created_at: z.number(), expires_at: z.number(), used_at: z.number().nullable() })
const UpdatedRow = z.object({ at: z.number().nullable() })

function publicUrl(settings: Settings) {
  return settings.sso.publicUrl?.replace(/\/+$/, "") ?? null
}

function orgSlug(settings: Settings) {
  return settings.orgName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "seyali"
}

function organization(settings: Settings) {
  return { id: ORG_ID, slug: orgSlug(settings), name: settings.orgName }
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
    const cookie = getCookie(c, SESSION_COOKIE)
    const session = cookie ? authenticate(db, cookie, ["session"]) : undefined
    if (!session) return c.redirect(`/auth/login?return_to=${encodeURIComponent("/desktop/sign-in")}`)
    const grant = `sgr_${randomBytes(24).toString("base64url")}`
    db.prepare("DELETE FROM desktop_grants WHERE expires_at < ?").run(now() - DAY)
    db.prepare("INSERT INTO desktop_grants (hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
      hashSecret(grant),
      session.member.id,
      now(),
      now() + GRANT_LIFETIME_MS,
    )
    const scheme = c.req.query("desktopScheme") === "openwork-dev" ? "openwork-dev" : "openwork"
    const link = `${scheme}://den-auth?${new URLSearchParams({ grant, denBaseUrl: origin })}`
    c.header("cache-control", "no-store")
    return c.html(handoffPage(link, grant, "Seyali Agent"))
  })

  return app
}

type DenEnv = { Bindings: NodeBindings; Variables: { auth: Authenticated } }

export function denCompatibleRoutes(db: Db, fetcher: typeof fetch = fetch) {
  const app = new Hono<DenEnv>()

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
    return c.json({ token: secret, user: user(auth.member), organization: organization(settings), connectEnabled: false })
  })

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal"]) : undefined
    if (!auth) return c.json({ error: "invalid_token", message: "Sign in to Seyali again" }, 401)
    c.set("auth", auth)
    await next()
  })

  app.get("/v1/me", (c) => c.json({ user: user(c.get("auth").member), session: { activeOrganizationId: ORG_ID } }))
  app.get("/v1/me/orgs", (c) => {
    const settings = readSettings(db)
    const org = organization(settings)
    return c.json({ orgs: [{ ...org, role: c.get("auth").member.role }], activeOrgId: org.id, activeOrgSlug: org.slug })
  })
  app.post("/v1/me/active-organization", (c) => c.json({ organizationId: ORG_ID }))
  app.get("/v1/me/desktop-config", (c) => c.json(desktopConfig(db, c.get("auth").member)))
  app.get("/v1/org", (c) => c.json({ ...organization(readSettings(db)), features: {} }))
  app.get("/v1/features", (c) => c.json({ features: {} }))
  app.post("/v1/diagnostics/desktop-startup", (c) => c.body(null, 204))

  app.get("/v1/resources", (c) => {
    const { member } = c.get("auth")
    return c.json({
      organizationId: ORG_ID,
      orgMemberId: member.id,
      teamIds: memberGroupIds(db, member.id),
      resources: { llmProviders: { [PROVIDER_ID]: updatedAt(db) }, marketplaces: {} },
    })
  })

  app.get("/v1/llm-providers", async (c) => c.json({ llmProviders: [await llmProvider(db, c, fetcher)] }))
  app.get("/v1/llm-providers/:id/connect", async (c) => {
    if (c.req.param("id") !== PROVIDER_ID) return c.json({ error: "not_found", message: "No such provider" }, 404)
    const header = c.req.header("authorization") ?? ""
    return c.json({ llmProvider: { ...(await llmProvider(db, c, fetcher)), apiKey: header.slice(7).trim() } })
  })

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
  const config = { policies: policy.policies }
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
  }
}

function user(member: Member) {
  return { id: member.id, email: member.email, name: member.name || member.email }
}

function updatedAt(db: Db) {
  const row = one(UpdatedRow, db.prepare("SELECT max(at) AS at FROM (SELECT max(updated_at) AS at FROM providers UNION ALL SELECT max(updated_at) FROM policies)").get())
  return new Date(row?.at ?? 0).toISOString()
}

async function llmProvider(db: Db, c: Context<DenEnv>, fetcher: typeof fetch) {
  const settings = readSettings(db)
  const { member } = c.get("auth")
  const access = effectiveModelAccess(db, member)
  const { entries } = await catalog(db, fetcher)
  const models = entries
    .filter((entry) => access.allowed(entry.id).ok)
    .map((entry) => ({ id: entry.id, name: entry.id, config: { id: entry.id, name: entry.id, tool_call: true } }))
  const origin = publicUrl(settings) ?? new URL(c.req.url).origin
  return {
    id: PROVIDER_ID,
    providerId: "seyali",
    name: settings.orgName,
    source: "seyali",
    updatedAt: updatedAt(db),
    providerConfig: { npm: "@ai-sdk/openai-compatible", env: ["SEYALI_API_KEY"], options: { baseURL: `${origin}/v1` } },
    models,
    pinnedModelIds: access.defaultModel && models.some((model) => model.id === access.defaultModel) ? [access.defaultModel] : [],
  }
}
