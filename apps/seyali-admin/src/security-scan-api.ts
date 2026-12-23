import type { Context } from "hono"
import { Hono } from "hono"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { ScanError, type SecurityScans } from "./security-scans.ts"
import { ipAllowed, readSettings } from "./settings.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated } }

function refusal(c: Context<Env>, error: unknown) {
  if (error instanceof ScanError) return c.json({ error: error.message }, error.status)
  throw error
}

async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

export function securityScanRoutes(db: Db, scans: SecurityScans) {
  const app = new Hono<Env>()
  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal", "session"]) : undefined
    if (!auth) return c.json({ error: "Sign in again: this Seyali key is missing, expired, or revoked" }, 401)
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.json({ error: `Requests from ${ip} are not allowed by your organization` }, 403)
    c.set("auth", auth)
    await next()
  })
  app.post("/", async (c) => {
    const { member } = c.get("auth")
    const access = scans.access(member)
    if (!access.ok) {
      audit(db, { actor: member.email, action: "security_scan.refused", detail: { reason: "model_access" } })
      return c.json({ error: access.reason }, 403)
    }
    const declared = Number(c.req.header("content-length") ?? 0)
    const limit = scans.maxUploadBytes
    const tooLarge = () => c.json({ error: `The project is over the ${Math.round(limit / 1_000_000)} MB upload limit.` }, 413)
    if (declared > limit) return tooLarge()
    const upload = await readCapped(c.req.raw.body, limit)
    if (!upload) return tooLarge()
    try {
      return c.json(scans.submit(member, upload), 202)
    } catch (error) {
      return refusal(c, error)
    }
  })
  app.get("/:id", (c) => {
    try {
      return c.json(scans.state(c.get("auth").member, c.req.param("id")))
    } catch (error) {
      return refusal(c, error)
    }
  })
  app.get("/:id/result", (c) => {
    try {
      const result = scans.take(c.get("auth").member, c.req.param("id"))
      return new Response(new Uint8Array(result), { headers: { "content-type": "application/gzip", "content-length": String(result.byteLength), "cache-control": "no-store" } })
    } catch (error) {
      return refusal(c, error)
    }
  })
  return app
}
