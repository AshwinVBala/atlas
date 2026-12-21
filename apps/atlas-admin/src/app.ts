import { Hono } from "hono"
import { adminRoutes } from "./admin-api.ts"
import type { Db } from "./db.ts"
import { guardRoutes, type GuardOptions } from "./guard.ts"
import { memberRoutes } from "./member-api.ts"

/**
 * One service, four surfaces:
 * - `/v1/*`: Atlas Guard, the model endpoint Atlas clients use.
 * - `/atlas/v1/*`: policy and activity for Atlas clients, with the member's key.
 * - `/api/v1/*`: the admin API, with an admin key or console session.
 * - `/healthz`.
 */
export function createApp(db: Db, options: GuardOptions = {}) {
  const app = new Hono()
  app.get("/healthz", (c) => c.json({ ok: true }))
  app.route("/v1", guardRoutes(db, options))
  app.route("/atlas/v1", memberRoutes(db))
  app.route("/api/v1", adminRoutes(db))
  return app
}
