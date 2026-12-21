import { Hono } from "hono"
import { adminRoutes } from "./admin-api.ts"
import type { Db } from "./db.ts"
import { guardRoutes, type GuardOptions } from "./guard.ts"
import { memberRoutes } from "./member-api.ts"
import { scimRoutes } from "./scim.ts"
import { SsoError, ssoRoutes } from "./sso.ts"

/**
 * One service:
 * - `/v1/*`: Atlas Guard, the model endpoint Atlas clients use.
 * - `/atlas/v1/*`: policy and activity for Atlas clients, with the member's key.
 * - `/api/v1/*`: the admin API, with an admin key or a console session.
 * - `/auth/*`: console sign-in with OpenID Connect.
 * - `/scim/v2/*`: provisioning from the identity provider.
 */
export function createApp(db: Db, options: GuardOptions = {}) {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof SsoError) return c.text(error.message, 503)
    console.error(error)
    return c.text("Internal error", 500)
  })
  app.get("/healthz", (c) => c.json({ ok: true }))
  app.route("/v1", guardRoutes(db, options))
  app.route("/atlas/v1", memberRoutes(db))
  app.route("/api/v1", adminRoutes(db))
  app.route("/auth", ssoRoutes(db, options.fetcher))
  app.route("/scim/v2", scimRoutes(db))
  return app
}
