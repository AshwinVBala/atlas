import { readFile } from "node:fs/promises"
import { Hono, type Context, type MiddlewareHandler } from "hono"
import { adminRoutes } from "./admin-api.ts"
import { artifactWebRoutes } from "./artifact-web.ts"
import type { Db } from "./db.ts"
import { denCompatibleRoutes, desktopWebRoutes } from "./desktop-api.ts"
import { guardRoutes, type GuardOptions } from "./guard.ts"
import { mcpRoutes } from "./mcp.ts"
import { memberRoutes } from "./member-api.ts"
import { createServices, type Services } from "./remote-sessions-api.ts"
import { scimRoutes } from "./scim.ts"
import { securityScanRoutes } from "./security-scan-api.ts"
import { SsoError, ssoRoutes } from "./sso.ts"
import type { TxtResolver } from "./cyber-access.ts"
import { isCustomerOrg } from "./tenant.ts"

export type AppOptions = GuardOptions & { services?: Services; resolveTxt?: TxtResolver }

export function createApp(db: Db, options: AppOptions = {}) {
  const services = options.services ?? createServices(db)
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof SsoError) return c.text(error.message, 503)
    console.error(error)
    return c.text("Internal error", 500)
  })
  app.get("/healthz", (c) => c.json({ ok: true }))

  app.use("*", securityHeaders)
  app.get("/", async (c) => {
    if (c.req.query("desktopAuth") === "1") {
      const scheme = c.req.query("desktopScheme")
      return c.redirect(`/desktop/sign-in${scheme ? `?desktopScheme=${encodeURIComponent(scheme)}` : ""}`)
    }
    return c.html(await readFile(UI.index, "utf8"))
  })
  app.get("/ui/:file", serveUiFile)
  app.route("/", desktopWebRoutes(db))
  app.route("/", artifactWebRoutes(db, options.fetcher))
  app.route("/api/den", denCompatibleRoutes(db, services, options.fetcher))
  app.route("/mcp", mcpRoutes(db, options.fetcher))
  app.route("/v1/security-scans", securityScanRoutes(db, services.scans))
  app.route("/v1", guardRoutes(db, options))
  app.route("/seyali/v1", memberRoutes(db, options.resolveTxt))
  app.route("/api/v1", adminRoutes(db, services, options.fetcher, options.resolveTxt))
  if (!isCustomerOrg(db)) app.route("/auth", ssoRoutes(db, options.fetcher))
  app.route("/scim/v2", scimRoutes(db))
  return app
}

export async function serveUiFile(c: Context) {
  const name = c.req.param("file") ?? c.req.path.replace(/^\/ui\//, "")
  const file = Object.hasOwn(UI_FILES, name) ? UI_FILES[name] : undefined
  if (!file) return c.notFound()
  return c.body(await readFile(file.path, "utf8"), 200, { "content-type": file.type, "cache-control": "no-cache" })
}

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next()
  c.header("x-content-type-options", "nosniff")
  c.header("referrer-policy", "same-origin")
  if (!c.res.headers.has("x-frame-options")) c.header("x-frame-options", "DENY")
  if (c.res.headers.get("content-type")?.startsWith("text/html") && !c.res.headers.has("content-security-policy"))
    c.header("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
}

const UI = { index: new URL("./ui/index.html", import.meta.url) }
const UI_FILES: Record<string, { path: URL; type: string }> = {
  "app.js": { path: new URL("./ui/app.js", import.meta.url), type: "text/javascript; charset=utf-8" },
  "app.css": { path: new URL("./ui/app.css", import.meta.url), type: "text/css; charset=utf-8" },
  "artifact-host.js": { path: new URL("./ui/artifact-host.js", import.meta.url), type: "text/javascript; charset=utf-8" },
  "logo.svg": { path: new URL("./ui/logo.svg", import.meta.url), type: "image/svg+xml" },
}

