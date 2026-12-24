import type { Context } from "hono"
import { Hono } from "hono"
import { deleteCookie, getCookie } from "hono/cookie"
import { APPLE_NOTIFICATIONS_PATH } from "./apple.ts"
import { createApp, securityHeaders, serveUiFile, type AppOptions } from "./app.ts"
import type { Db } from "./db.ts"
import { DEN_API_PATH, ORG_ID } from "./den.ts"
import type { NodeBindings } from "./http.ts"
import { authenticate, revokeKey } from "./identity.ts"
import { hashSecret } from "./ids.ts"
import { isRecord } from "./json.ts"
import { refusal, type Platform } from "./platform.ts"
import { createServices, type Services } from "./remote-sessions-api.ts"
import { addressBits } from "./settings.ts"
import { SESSION_COOKIE } from "./sso.ts"
import { STAFF_API, staffRoutes } from "./staff-api.ts"

export type Audience = "internal" | "public"
export type OrgRuntime = { orgId: string; db: Db; services: Services; app: ReturnType<typeof createApp> }

export interface PlatformAppOptions extends AppOptions {
  internalServices: Services
  orgServices?: (orgId: string, db: Db) => Promise<Services>
  trustCloudflare?: boolean
  account?: (platform: Platform, runtimeFor: (orgId: string) => Promise<OrgRuntime | undefined>) => Hono<{ Bindings: NodeBindings }>
  apple?: (platform: Platform) => Hono<{ Bindings: NodeBindings }>
}

export const PUBLIC_HOST_ROUTES = [
  "GET /healthz",
  "OPTIONS /healthz",
  "ALL /staff/*",
  "ALL /account/*",
  `POST ${APPLE_NOTIFICATIONS_PATH}`,
  "GET /ui/:file",
  "GET /api/runtime-config",
  "GET /auth/login",
  "POST /auth/logout",
  "ALL /auth/*",
  "ALL *",
] as const

export const ACCOUNT_PATH = "/account"
const EXCHANGE_PATH = `${DEN_API_PATH}/v1/auth/desktop-handoff/exchange`

export function hostOf(url: string) {
  return new URL(url).hostname.toLowerCase().replace(/\.$/, "")
}

export function audienceOf(platform: Pick<Platform, "internalHost" | "publicHost">, host: string): Audience | undefined {
  if (host === platform.internalHost) return "internal"
  if (host === platform.publicHost) return "public"
  return undefined
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)

export const isStaffPath = (path: string) => under(path, "/staff")

function isLoopback(address: string) {
  const bits = addressBits(address)
  if (!bits) return false
  return bits.length === 32 ? bits.startsWith("01111111") : bits === `${"0".repeat(127)}1`
}

export function publicClientIp(c: Context<{ Bindings: NodeBindings }>, trustCloudflare: boolean) {
  const socket = c.env?.incoming?.socket?.remoteAddress ?? ""
  const forwarded = c.req.header("cf-connecting-ip")?.trim() ?? ""
  if (trustCloudflare && isLoopback(socket) && addressBits(forwarded)) return forwarded
  return socket
}

async function credentialOf(c: Context<{ Bindings: NodeBindings }>) {
  const header = c.req.header("authorization")
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim()
  const apiKey = c.req.header("x-api-key")?.trim()
  if (apiKey) return apiKey
  if (c.req.method === "POST" && c.req.path === EXCHANGE_PATH) {
    const body: unknown = await c.req.raw.clone().json().catch(() => null)
    const grant = isRecord(body) && typeof body.grant === "string" ? body.grant.trim() : ""
    if (grant) return grant
  }
  return getCookie(c, SESSION_COOKIE)
}

export function wantsHtml(c: Context) {
  return c.req.method === "GET" && (c.req.header("accept") ?? "").includes("text/html")
}

export function createPlatformApp(platform: Platform, options: PlatformAppOptions) {
  const internal: OrgRuntime = {
    orgId: ORG_ID,
    db: platform.internalDb,
    services: options.internalServices,
    app: createApp(platform.internalDb, { ...options, services: options.internalServices }),
  }
  const runtimes = new Map<string, Promise<OrgRuntime>>()
  const runtimeFor = (orgId: string): Promise<OrgRuntime | undefined> => {
    if (orgId === ORG_ID) return Promise.resolve(internal)
    const cached = runtimes.get(orgId)
    if (cached) return cached
    const db = platform.orgDb(orgId)
    if (!db) return Promise.resolve(undefined)
    const started = (async (): Promise<OrgRuntime> => {
      const services = options.orgServices ? await options.orgServices(orgId, db) : createServices(db)
      return { orgId, db, services, app: createApp(db, { ...options, services }) }
    })()
    runtimes.set(orgId, started)
    started.catch(() => runtimes.delete(orgId))
    return started
  }
  platform.onPurge((orgId) => void runtimes.delete(orgId))

  const staff = staffRoutes(platform, options)
  const account = options.account?.(platform, runtimeFor)
  const apple = options.apple?.(platform)
  const trustCloudflare = options.trustCloudflare === true

  const app = new Hono<{ Bindings: NodeBindings }>()
  app.use("*", securityHeaders)
  const publicOrigin = `https://${platform.publicHost}`
  const healthCors = (c: Context<{ Bindings: NodeBindings }>) => {
    c.header("vary", "origin")
    if (c.req.header("origin") !== publicOrigin) return false
    c.header("access-control-allow-origin", publicOrigin)
    return true
  }
  app.get("/healthz", (c) => {
    healthCors(c)
    c.header("cache-control", "no-store")
    return c.json({ ok: true })
  })
  app.options("/healthz", (c) => {
    if (healthCors(c)) {
      c.header("access-control-allow-methods", "GET")
      c.header("access-control-allow-private-network", "true")
      c.header("access-control-max-age", "600")
    }
    return c.body(null, 204)
  })
  app.all("*", async (c) => {
    const audience = audienceOf(platform, hostOf(c.req.url))
    if (!audience) return c.text("This console does not serve that host name", 421)
    const path = c.req.path
    if (audience === "internal") {
      if (trustCloudflare && c.req.header("cf-ray")) return c.text("This console does not serve that host name", 421)
      if (under(path, STAFF_API)) return staff.fetch(rebase(c.req.raw, STAFF_API), c.env)
      if (isStaffPath(path) || under(path, ACCOUNT_PATH) || path === APPLE_NOTIFICATIONS_PATH) return c.notFound()
      return internal.app.fetch(c.req.raw, c.env)
    }

    const env: NodeBindings = { incoming: c.env?.incoming, clientIp: publicClientIp(c, trustCloudflare), keepalive: true }
    if (isStaffPath(path)) return c.notFound()
    if (under(path, ACCOUNT_PATH)) return account ? account.fetch(c.req.raw, env) : c.notFound()
    if (path === APPLE_NOTIFICATIONS_PATH) return apple && c.req.method === "POST" ? apple.fetch(c.req.raw, env) : c.notFound()
    if (path.startsWith("/ui/")) return serveUiFile(c)
    if (path === "/api/runtime-config") return c.json({ denApiUrl: DEN_API_PATH })
    if (path === "/auth/login") return c.redirect(`${ACCOUNT_PATH}/sign-in?${new URLSearchParams({ return_to: c.req.query("return_to") ?? "/" })}`)
    if (path === "/auth/logout" && c.req.method === "POST") return signOut(c)
    if (under(path, "/auth")) return c.notFound()

    const secret = await credentialOf(c)
    const orgId = secret ? platform.routeOf(hashSecret(secret), secret) : undefined
    const org = orgId ? platform.row(orgId) : undefined
    if (!org) return signedOut(c, path)
    if (org.kind === "internal") return c.notFound()
    const refused = refusal(org)
    if (refused) return wantsHtml(c) ? c.text(refused.message, refused.status) : c.json({ error: refused.message, code: "organization_unavailable", message: refused.message }, refused.status)
    const runtime = await runtimeFor(org.id)
    if (!runtime) return c.notFound()
    return runtime.app.fetch(c.req.raw, env)
  })

  const signedOut = (c: Context<{ Bindings: NodeBindings }>, path: string) => {
    if (c.req.method === "GET" && (path === "/" || path === "/desktop/sign-in" || path.startsWith("/artifacts/"))) {
      const url = new URL(c.req.url)
      if (path === "/" && c.req.query("desktopAuth") === "1") {
        const scheme = c.req.query("desktopScheme")
        return c.redirect(`/desktop/sign-in${scheme ? `?${new URLSearchParams({ desktopScheme: scheme })}` : ""}`)
      }
      return c.redirect(`${ACCOUNT_PATH}/sign-in?${new URLSearchParams({ return_to: `${url.pathname}${url.search}` })}`)
    }
    if (path === EXCHANGE_PATH) return c.json({ error: "invalid_grant", message: "This sign-in code has expired or was already used. Sign in again." }, 400)
    return c.json({ error: "Sign in again: this Seyali key is missing, expired, or revoked", message: "Sign in again: this Seyali key is missing, expired, or revoked" }, 401)
  }

  const signOut = async (c: Context<{ Bindings: NodeBindings }>) => {
    const secret = getCookie(c, SESSION_COOKIE)
    const orgId = secret ? platform.routeOf(hashSecret(secret), secret) : undefined
    const runtime = orgId && orgId !== ORG_ID ? await runtimeFor(orgId) : undefined
    const auth = secret && runtime ? authenticate(runtime.db, secret, ["session"]) : undefined
    if (auth && runtime) revokeKey(runtime.db, auth.key.id)
    deleteCookie(c, SESSION_COOKIE, { path: "/" })
    return c.body(null, 204)
  }

  return {
    app,
    runtimeFor,
    async runtimes(): Promise<OrgRuntime[]> {
      const started = await Promise.all([...runtimes.values()].map((runtime) => runtime.catch(() => undefined)))
      return [internal, ...started.filter((runtime): runtime is OrgRuntime => runtime !== undefined)]
    },
  }
}

function rebase(request: Request, prefix: string) {
  const url = new URL(request.url)
  url.pathname = url.pathname.slice(prefix.length) || "/"
  return new Request(url, request)
}

