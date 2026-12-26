import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { Context } from "hono"
import { Hono } from "hono"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { z, ZodError } from "zod"
import type { Db } from "./db.ts"
import { audit, listAudit } from "./events.ts"
import { FirebaseTokenError, googleCerts, verifyFirebaseToken, type CertSource, type FirebaseConfig } from "./firebase.ts"
import type { NodeBindings } from "./http.ts"
import {
  authenticate,
  emailDomain,
  findMemberByEmail,
  getMember,
  IdentityError,
  issueKey,
  listGroups,
  listKeys,
  listMembers,
  listRoles,
  memberGroupIds,
  permissionsOf,
  type Authenticated,
} from "./identity.ts"
import { createMemberByRule } from "./domain-rules.ts"
import { hashSecret } from "./ids.ts"
import { many } from "./json.ts"
import { PLAN_RULES, SIGN_UP_PLAN } from "./plans.ts"
import type { OrgRuntime } from "./platform-app.ts"
import { PlatformError, PURGE_AFTER_MS, refusal, type Organization, type Platform, type User } from "./platform.ts"
import { readOwnSettings, readSettings, redactSettings } from "./settings.ts"
import { SESSION_COOKIE } from "./sso.ts"

export { firebaseConfigFromEnv } from "./firebase.ts"
export type { FirebaseConfig } from "./firebase.ts"

export const ACCOUNT_COOKIE = "seyali_account"
export const STAFF_COOKIE = "seyali_staff"
export const STAFF_PATH = "/account/staff"
const ACCOUNT_LIFETIME_MS = 60 * 60_000
const STAFF_HANDOFF_MS = 10 * 60_000
const FRESH_SIGN_IN_MS = 10 * 60_000
const MINUTE = 60_000
const DAY = 86_400_000

type Env = { Bindings: NodeBindings }
type Runtimes = (orgId: string) => Promise<OrgRuntime | undefined>

export interface AccountOptions {
  firebase: FirebaseConfig | null
  internalDomains?: readonly string[]
  certs?: CertSource
  fetcher?: typeof fetch
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export function internalDomainsFromEnv(env: Record<string, string | undefined>) {
  const domains = (env.SEYALI_INTERNAL_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, ""))
    .filter((domain) => domain.length > 0)
  const invalid = domains.filter((domain) => !DOMAIN.test(domain))
  if (invalid.length) throw new PlatformError(400, `SEYALI_INTERNAL_DOMAINS lists something that is not a domain: ${invalid.join(", ")}`)
  return [...new Set(domains)]
}

export function internalDomainGaps(internalDb: Db, internalDomains: readonly string[]) {
  const allowed = readSettings(internalDb).domains
  return internalDomains.filter((domain) => !allowed.includes(domain))
}

export function internalTarget(internalHost: string, returnTo: string | undefined) {
  return `https://${internalHost}${safeReturn(returnTo)}`
}

const UsageExportRow = z.object({
  id: z.string(),
  ts: z.number(),
  member_id: z.string(),
  model: z.string(),
  client: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cost_usd: z.number(),
  status: z.number(),
  verdict: z.string(),
})
const PolicyExportRow = z.object({ kind: z.string(), scope_type: z.string(), scope_id: z.string(), body: z.string(), updated_at: z.number() })

export function safeReturn(value: string | undefined) {
  return value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && !value.startsWith("/account") ? value : "/"
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

const SIGN_IN_SCRIPT = new URL("./ui/sign-in.js", import.meta.url)
const FIREBASE_BUNDLE = new URL("./ui/vendor/firebase-auth.js", import.meta.url)

function signInPage(firebase: FirebaseConfig, returnTo: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Seyali</title>
<link rel="icon" href="/ui/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="/ui/app.css">
<script type="module" src="/account/ui/sign-in.js"></script>
</head>
<body data-api-key="${escapeHtml(firebase.apiKey)}" data-auth-domain="${escapeHtml(firebase.authDomain)}" data-project-id="${escapeHtml(firebase.projectId)}" data-return-to="${escapeHtml(returnTo)}">
<main class="signin" id="root"><h1 class="brand-title"><img src="/ui/logo.svg" alt="" class="brand-mark">Sign in to Seyali</h1><p class="muted">Loading</p></main>
</body>
</html>`
}

const STAFF_SCRIPT = new URL("./ui/staff.js", import.meta.url)

function staffPage(orgName: string, target: string, health: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Continue to ${escapeHtml(orgName)}</title>
<link rel="icon" href="/ui/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="/ui/app.css">
<script type="module" src="/account/ui/staff.js"></script>
</head>
<body data-target="${escapeHtml(target)}" data-health="${escapeHtml(health)}" data-org="${escapeHtml(orgName)}">
<main class="signin" id="root">
<h1>Continue to ${escapeHtml(orgName)}</h1>
<p id="status">You're signing in as ${escapeHtml(orgName)} staff. Checking that you can reach the ${escapeHtml(orgName)} console.</p>
<p><button class="primary" id="retry" hidden>Try again</button></p>
<p class="muted" id="anyway" hidden><a href="${escapeHtml(target)}">Open the ${escapeHtml(orgName)} console anyway</a></p>
</main>
</body>
</html>`
}

function staffCsp(internalHost: string) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    `connect-src https://${internalHost}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ")
}

function signInCsp(firebase: FirebaseConfig) {
  return [
    "default-src 'self'",
    "script-src 'self' https://apis.google.com",
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
    `frame-src https://${firebase.authDomain}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ")
}

export function accountRoutes(platform: Platform, runtimeFor: Runtimes, options: AccountOptions) {
  const fetcher = options.fetcher ?? fetch
  const certs = options.certs ?? googleCerts(fetcher, platform.now)
  const secure = true
  const internalDomains = new Set(options.internalDomains ?? [])
  const staffHandoffs = new Map<string, { target: string; expiresAt: number }>()
  const app = new Hono<Env>().basePath("/account")

  app.onError((error, c) => {
    if (error instanceof ZodError) return c.json({ error: error.issues.map((issue) => issue.message).join("; ") }, 400)
    if (error instanceof PlatformError || error instanceof IdentityError) return c.json({ error: error.message }, error.status)
    if (error instanceof FirebaseTokenError) return c.json({ error: error.message }, 401)
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not JSON" }, 400)
    console.error(error)
    return c.json({ error: "Internal error" }, 500)
  })

  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.header("x-seyali-csrf") !== "1") return c.json({ error: "Missing x-seyali-csrf header" }, 403)
    await next()
  })

  const ipOf = (c: Context<Env>) => c.env?.clientIp ?? c.env?.incoming?.socket?.remoteAddress ?? ""
  const limited = (c: Context<Env>, bucket: string, limit: number, windowMs: number) =>
    platform.hit(bucket, limit, windowMs) ? null : c.json({ error: "Too many attempts. Wait a few minutes and try again." }, 429)

  const account = (c: Context<Env>) => {
    const secret = getCookie(c, ACCOUNT_COOKIE)
    return secret ? platform.accounts.find(hashSecret(secret)) : undefined
  }

  const view = async (user: User) => {
    const organizations = []
    for (const membership of platform.users.memberships(user.id)) {
      const org = platform.row(membership.org_id)
      if (!org || org.kind === "internal" || org.purged_at !== null || org.status === "deleted") continue
      const runtime = await runtimeFor(org.id)
      const member = runtime ? getMember(runtime.db, membership.member_id) : undefined
      if (!member) continue
      organizations.push({ id: org.id, name: org.name, kind: org.kind, plan: org.plan, planLabel: PLAN_RULES[org.plan].label, status: org.status, statusReason: org.status_reason, role: member.role })
    }
    const personal = organizations.some((org) => org.kind === "personal" && org.role === "owner")
    return { user: { email: user.email, appleRelayMail: user.apple_mail }, organizations, canCreatePersonal: !personal }
  }

  const orgAuth = async (c: Context<Env>): Promise<{ org: Organization; runtime: OrgRuntime; auth: Authenticated } | Response> => {
    const header = c.req.header("authorization")
    const bearer = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const cookie = bearer ? undefined : getCookie(c, SESSION_COOKIE)
    if (cookie && c.req.method !== "GET" && c.req.header("x-seyali-csrf") !== "1") return c.json({ error: "Missing x-seyali-csrf header" }, 403)
    const secret = bearer ?? cookie
    const orgId = secret ? platform.routeOf(hashSecret(secret), secret) : undefined
    const org = orgId ? platform.row(orgId) : undefined
    if (!secret || !org || org.kind === "internal") return c.json({ error: "Sign in to your organization first" }, 401)
    const refused = refusal(org)
    if (refused) return c.json({ error: refused.message }, refused.status)
    const runtime = await runtimeFor(org.id)
    const auth = runtime ? authenticate(runtime.db, secret, bearer ? ["admin", "session"] : ["session"]) : undefined
    if (!runtime || !auth) return c.json({ error: "Sign in to your organization first" }, 401)
    return { org, runtime, auth }
  }

  app.get("/sign-in", (c) => {
    if (!options.firebase) return c.text("Sign-in is not set up on this console yet. ParaFrames sets SEYALI_FIREBASE_PROJECT_ID, SEYALI_FIREBASE_API_KEY and SEYALI_FIREBASE_AUTH_DOMAIN.", 503)
    c.header("content-security-policy", signInCsp(options.firebase))
    c.header("cache-control", "no-store")
    return c.html(signInPage(options.firebase, safeReturn(c.req.query("return_to"))))
  })
  app.get("/ui/sign-in.js", async (c) => c.body(await readFile(SIGN_IN_SCRIPT, "utf8"), 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" }))
  app.get("/ui/staff.js", async (c) => c.body(await readFile(STAFF_SCRIPT, "utf8"), 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" }))

  app.get("/staff", (c) => {
    const secret = getCookie(c, STAFF_COOKIE)
    const handoff = secret ? staffHandoffs.get(hashSecret(secret)) : undefined
    if (!handoff || handoff.expiresAt <= platform.now()) return c.redirect("/account/sign-in")
    c.header("content-security-policy", staffCsp(platform.internalHost))
    c.header("cache-control", "no-store")
    return c.html(staffPage(readSettings(platform.internalDb).orgName, handoff.target, `https://${platform.internalHost}/healthz`))
  })
  app.get("/ui/firebase-auth.js", async (c) => c.body(await readFile(FIREBASE_BUNDLE, "utf8"), 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" }))

  app.post("/api/session", async (c) => {
    if (!options.firebase) return c.json({ error: "Sign-in is not set up on this console yet" }, 503)
    const tooMany = limited(c, `session-ip:${ipOf(c)}`, 30, 10 * MINUTE)
    if (tooMany) return tooMany
    const input = z.object({ idToken: z.string().min(20).max(8_192), returnTo: z.string().max(2_000).optional() }).parse(await c.req.json())
    const identity = await verifyFirebaseToken(input.idToken, options.firebase.projectId, certs, platform.now(), options.firebase.providers)
    const perUser = limited(c, `session-uid:${identity.uid}`, 20, 10 * MINUTE)
    if (perUser) return perUser
    if (internalDomains.has(emailDomain(identity.email))) {
      const at = platform.now()
      for (const [key, handoff] of staffHandoffs) if (handoff.expiresAt <= at) staffHandoffs.delete(key)
      const secret = `sst_${randomBytes(32).toString("base64url")}`
      staffHandoffs.set(hashSecret(secret), { target: internalTarget(platform.internalHost, input.returnTo), expiresAt: at + STAFF_HANDOFF_MS })
      setCookie(c, STAFF_COOKIE, secret, { httpOnly: true, secure, sameSite: "Lax", path: STAFF_PATH, maxAge: STAFF_HANDOFF_MS / 1000 })
      platform.audit({ actor: identity.email, action: "account.staff_redirected", detail: { provider: identity.provider }, ip: ipOf(c) })
      return c.json({ staff: true, redirect: STAFF_PATH })
    }
    const linked = platform.users.byFirebase(identity.uid)
    const byEmail = linked ?? platform.users.findByEmail(identity.email)
    if (byEmail?.deleted_at) return c.json({ error: "This account was deleted. Contact ParaFrames support within 30 days of deleting it to restore it." }, 403)
    if (byEmail && byEmail.firebase_uid !== null && byEmail.firebase_uid !== identity.uid)
      return c.json({ error: "This email address belongs to another sign-in. Use the way you signed in before." }, 409)
    const user = byEmail ?? platform.users.ensure(identity.email, platform.now())
    if (user.firebase_uid === null) platform.users.linkFirebase(user.id, identity.uid, platform.now())
    if (identity.appleSub) platform.users.linkApple(user.id, identity.appleSub)
    const secret = `sac_${randomBytes(32).toString("base64url")}`
    platform.accounts.start(user.id, hashSecret(secret), identity.authTime, ACCOUNT_LIFETIME_MS)
    setCookie(c, ACCOUNT_COOKIE, secret, { httpOnly: true, secure, sameSite: "Lax", path: "/account", maxAge: ACCOUNT_LIFETIME_MS / 1000 })
    platform.audit({ actor: identity.email, action: "account.signed_in", target: user.id, detail: { provider: identity.provider }, ip: ipOf(c) })
    return c.json(await view(platform.users.get(user.id) ?? user))
  })

  app.get("/api/me", async (c) => {
    const found = account(c)
    if (!found) return c.json({ error: "Sign in first" }, 401)
    return c.json(await view(found.user))
  })

  app.post("/api/organizations", async (c) => {
    const found = account(c)
    if (!found) return c.json({ error: "Sign in first" }, 401)
    const tooMany = limited(c, `create-org-user:${found.user.id}`, 5, DAY) ?? limited(c, `create-org-ip:${ipOf(c)}`, 20, DAY)
    if (tooMany) return tooMany
    const input = z.object({ kind: z.enum(["personal", "team"]), name: z.string().trim().max(120).optional() }).parse(await c.req.json())
    const current = await view(found.user)
    if (input.kind === "personal" && !current.canCreatePersonal) return c.json({ error: "You already have a personal workspace" }, 409)
    if (input.kind === "team" && !input.name) return c.json({ error: "Name your organization" }, 400)
    const { org } = platform.createOrganization({
      name: input.kind === "personal" ? `${found.user.email} personal` : (input.name ?? ""),
      kind: input.kind === "personal" ? "personal" : "customer",
      plan: SIGN_UP_PLAN[input.kind],
      owner: { email: found.user.email },
      actor: found.user.email,
    })
    return c.json({ ...(await view(found.user)), created: org.id }, 201)
  })

  app.post("/api/enter", async (c) => {
    const found = account(c)
    if (!found) return c.json({ error: "Sign in first" }, 401)
    const tooMany = limited(c, `enter-user:${found.user.id}`, 60, 10 * MINUTE)
    if (tooMany) return tooMany
    const input = z.object({ orgId: z.string().min(1).max(100), returnTo: z.string().max(2_000).optional() }).parse(await c.req.json())
    const membership = platform.users.memberships(found.user.id).find((item) => item.org_id === input.orgId)
    const org = membership ? platform.row(membership.org_id) : undefined
    if (!membership || !org || org.kind === "internal") return c.json({ error: "No such organization" }, 404)
    const refused = refusal(org)
    if (refused) return c.json({ error: refused.message }, refused.status)
    const runtime = await runtimeFor(org.id)
    const member = runtime ? getMember(runtime.db, membership.member_id) : undefined
    if (!runtime || !member) return c.json({ error: "No such organization" }, 404)
    if (member.status !== "active") return c.json({ error: "Your account in this organization is suspended. Ask its owner." }, 403)
    const settings = readSettings(runtime.db)
    if (settings.domains.length && !settings.domains.includes(emailDomain(member.email)))
      return c.json({ error: `This organization only lets in ${settings.domains.map((domain) => `@${domain}`).join(", ")} addresses` }, 403)
    const { secret } = issueKey(runtime.db, { memberId: member.id, kind: "session", name: "console", lifetimeMs: settings.sessionHours * 3_600_000 })
    audit(runtime.db, { actor: member.email, action: "auth.signed_in", detail: { method: "firebase" }, ip: ipOf(c) })
    setCookie(c, SESSION_COOKIE, secret, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: settings.sessionHours * 3600 })
    return c.json({ redirect: safeReturn(input.returnTo) })
  })

  app.post("/api/sign-out", async (c) => {
    const secret = getCookie(c, ACCOUNT_COOKIE)
    if (secret) platform.accounts.end(hashSecret(secret))
    deleteCookie(c, ACCOUNT_COOKIE, { path: "/account" })
    return c.body(null, 204)
  })

  app.post("/api/delete-account", async (c) => {
    const found = account(c)
    if (!found) return c.json({ error: "Sign in first" }, 401)
    if (found.session.auth_time < platform.now() - FRESH_SIGN_IN_MS) return c.json({ error: "Sign in again to delete your account" }, 403)
    const input = z.object({ confirm: z.string().trim().toLowerCase() }).parse(await c.req.json())
    if (input.confirm !== found.user.email) return c.json({ error: "Type your email address to confirm" }, 400)
    const result = platform.deleteAccount(found.user.id, { actor: found.user.email, force: false, reason: "account deleted" })
    deleteCookie(c, ACCOUNT_COOKIE, { path: "/account" })
    deleteCookie(c, SESSION_COOKIE, { path: "/" })
    return c.json({ deleted: result.deleted, purgeAfter: platform.now() + PURGE_AFTER_MS })
  })

  app.get("/api/export", async (c) => {
    const found = account(c)
    if (!found) return c.json({ error: "Sign in first" }, 401)
    const tooMany = limited(c, `export-user:${found.user.id}`, 10, DAY)
    if (tooMany) return tooMany
    platform.audit({ actor: found.user.email, action: "account.exported", target: found.user.id, ip: ipOf(c) })
    c.header("content-disposition", `attachment; filename="seyali-account.json"`)
    return c.json(await exportAccount(platform, runtimeFor, found.user))
  })

  app.post("/api/org/invites", async (c) => {
    const context = await orgAuth(c)
    if (context instanceof Response) return context
    const { org, runtime, auth } = context
    if (!permissionsOf(runtime.db, auth.member).has("members.manage")) return c.json({ error: "You need the members.manage permission" }, 403)
    if (org.kind === "personal") return c.json({ error: "A personal workspace is for one person. Create a team organization to invite people." }, 400)
    const tooMany = limited(c, `invite-org:${org.id}`, 50, DAY) ?? limited(c, `invite-ip:${ipOf(c)}`, 100, DAY)
    if (tooMany) return tooMany
    const input = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(["member", "admin"]).default("member") }).parse(await c.req.json())
    const settings = readSettings(runtime.db)
    const member =
      findMemberByEmail(runtime.db, input.email) ??
      createMemberByRule(runtime.db, { email: input.email, role: input.role }, settings.domains, { via: "invite", actor: auth.member.email, ip: ipOf(c) })
    audit(runtime.db, { actor: auth.member.email, action: "member.invited", target: member.email, detail: { role: member.role } })
    const sent = options.firebase ? await sendSignInLink(options.firebase, input.email, `https://${platform.publicHost}/account/sign-in`, fetcher) : false
    return c.json({ member: { id: member.id, email: member.email, role: member.role }, emailed: sent }, 201)
  })

  app.delete("/api/org", async (c) => {
    const context = await orgAuth(c)
    if (context instanceof Response) return context
    const { org, auth } = context
    if (auth.member.role !== "owner") return c.json({ error: "Only an owner can delete the organization" }, 403)
    const deleted = platform.softDelete(org.id, auth.member.email)
    deleteCookie(c, SESSION_COOKIE, { path: "/" })
    return c.json({ organization: { id: deleted.id, status: deleted.status, purgeAfter: deleted.purge_after } })
  })

  app.get("/api/org/export", async (c) => {
    const context = await orgAuth(c)
    if (context instanceof Response) return context
    const { org, runtime, auth } = context
    if (!permissionsOf(runtime.db, auth.member).has("compliance.export")) return c.json({ error: "You need the compliance.export permission" }, 403)
    audit(runtime.db, { actor: auth.member.email, action: "organization.exported", target: org.id })
    c.header("content-disposition", `attachment; filename="seyali-${org.id}.json"`)
    return c.json(exportOrganization(org, runtime.db))
  })

  return app
}

export async function exportAccount(platform: Platform, runtimeFor: Runtimes, user: User) {
  const organizations = []
  for (const membership of platform.users.memberships(user.id)) {
    const org = platform.row(membership.org_id)
    if (!org || org.kind === "internal" || org.purged_at !== null) continue
    const runtime = await runtimeFor(org.id)
    const member = runtime ? getMember(runtime.db, membership.member_id) : undefined
    if (!runtime || !member) continue
    organizations.push({
      id: org.id,
      name: org.name,
      kind: org.kind,
      plan: org.plan,
      status: org.status,
      member: { id: member.id, email: member.email, name: member.name, role: member.role, status: member.status, joinedAt: member.created_at },
      groups: memberGroupIds(runtime.db, member.id),
      keys: listKeys(runtime.db, member.id).map((key) => ({ name: key.name, kind: key.kind, createdAt: key.created_at, expiresAt: key.expires_at, revokedAt: key.revoked_at, lastUsedAt: key.last_used_at })),
      usage: many(UsageExportRow, runtime.db.prepare("SELECT id, ts, member_id, model, client, input_tokens, output_tokens, cost_usd, status, verdict FROM usage WHERE member_id = ? ORDER BY ts").all(member.id)),
    })
  }
  return {
    exportedAt: new Date(platform.now()).toISOString(),
    user: {
      id: user.id,
      email: user.email,
      emailVerifiedAt: user.email_verified_at,
      createdAt: user.created_at,
      signIn: { firebase: user.firebase_uid !== null, apple: user.apple_sub !== null },
      appleRelayMail: user.apple_mail,
    },
    organizations,
  }
}

export function exportOrganization(org: Organization, db: Db) {
  const events = []
  let after = 0
  for (;;) {
    const page = listAudit(db, { after, limit: 5_000 })
    events.push(...page)
    const last = page.at(-1)
    if (!last || page.length < 5_000) break
    after = last.seq
  }
  return {
    exportedAt: new Date().toISOString(),
    organization: { id: org.id, name: org.name, kind: org.kind, plan: org.plan, createdAt: org.created_at },
    members: listMembers(db).map((member) => ({ ...member, groups: memberGroupIds(db, member.id) })),
    groups: listGroups(db),
    roles: listRoles(db),
    settings: redactSettings(readOwnSettings(db)),
    policies: many(PolicyExportRow, db.prepare("SELECT kind, scope_type, scope_id, body, updated_at FROM policies ORDER BY kind, scope_type, scope_id").all()),
    audit: events,
    usage: many(UsageExportRow, db.prepare("SELECT id, ts, member_id, model, client, input_tokens, output_tokens, cost_usd, status, verdict FROM usage ORDER BY ts").all()),
  }
}

async function sendSignInLink(firebase: FirebaseConfig, email: string, continueUrl: string, fetcher: typeof fetch) {
  try {
    const response = await fetcher(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(firebase.apiKey)}`, {
      method: "POST",
      headers: { "content-type": "application/json", referer: `${new URL(continueUrl).origin}/` },
      body: JSON.stringify({ requestType: "EMAIL_SIGNIN", email, continueUrl, canHandleCodeInApp: true }),
      signal: AbortSignal.timeout(10_000),
    })
    return response.ok
  } catch {
    return false
  }
}
