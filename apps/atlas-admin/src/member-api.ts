import { Hono } from "hono"
import { recordCodingEvent } from "./analytics.ts"
import type { Db } from "./db.ts"
import { memberEnginePolicy } from "./engine-policy.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { ipAllowed, readSettings } from "./settings.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated } }

/** Endpoints the Atlas CLI and desktop engine call with the member's own key. */
export function memberRoutes(db: Db) {
  const app = new Hono<Env>()
  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal", "session"]) : undefined
    if (!auth) return c.json({ error: "Sign in again: this Atlas key is missing, expired, or revoked" }, 401)
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.json({ error: `Requests from ${ip} are not allowed by your organization` }, 403)
    c.set("auth", auth)
    await next()
  })
  app.get("/whoami", (c) => {
    const { member } = c.get("auth")
    return c.json({ id: member.id, email: member.email, name: member.name, seatTier: member.seat_tier })
  })
  app.get("/policy", (c) => c.json(memberEnginePolicy(db, c.get("auth").member)))
  app.post("/coding-events", async (c) => {
    recordCodingEvent(db, c.get("auth").member, await c.req.json())
    return c.body(null, 204)
  })
  return app
}
