import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto"
import type { Context } from "hono"
import { Hono } from "hono"
import { z } from "zod"
import { maxAgeMs } from "./firebase.ts"
import type { NodeBindings } from "./http.ts"
import { parseJson } from "./json.ts"
import type { Platform } from "./platform.ts"

export const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys"
export const APPLE_ISSUER = "https://appleid.apple.com"
export const APPLE_NOTIFICATIONS_PATH = "/v1/apple/notifications"
export const APPLE_EVENT_TYPES = ["email-disabled", "email-enabled", "consent-revoked", "account-delete"] as const

const DEFAULT_CACHE_MS = 3_600_000
const REFRESH_AFTER_MS = 60_000
const MAX_BODY_BYTES = 64 * 1024
const CLOCK_SKEW_S = 300

export class AppleNotificationError extends Error {}

const Header = z.object({ alg: z.string(), kid: z.string().min(1).max(200) })
const RsaJwk = z.object({ kty: z.literal("RSA"), kid: z.string().min(1), n: z.string().min(1), e: z.string().min(1) })
const Jwks = z.object({ keys: z.array(z.unknown()) })
const Claims = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  iat: z.number(),
  exp: z.number().optional(),
  jti: z.string().max(200).optional(),
  events: z.string().max(8_192),
})
const Event = z.object({
  type: z.enum(APPLE_EVENT_TYPES),
  sub: z.string().min(1).max(255),
  event_time: z.number(),
  email: z.string().optional(),
  is_private_email: z.union([z.string(), z.boolean()]).optional(),
})
const Body = z.object({ payload: z.string().min(20).max(MAX_BODY_BYTES) })

export type AppleEvent = z.infer<typeof Event> & { id: string }
export type AppleKeySource = (kid: string) => Promise<KeyObject | undefined>

export function appleKeys(fetcher: typeof fetch = fetch, clock: () => number = Date.now): AppleKeySource {
  let cached: { keys: Map<string, KeyObject>; until: number; fetchedAt: number } | null = null
  const load = async () => {
    const at = clock()
    const response = await fetcher(APPLE_KEYS_URL, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) throw new AppleNotificationError(`Apple's signing keys did not load (${response.status})`)
    const keys = new Map<string, KeyObject>()
    for (const entry of Jwks.parse(await response.json()).keys) {
      const jwk = RsaJwk.safeParse(entry)
      if (jwk.success) keys.set(jwk.data.kid, createPublicKey({ key: { kty: "RSA", n: jwk.data.n, e: jwk.data.e }, format: "jwk" }))
    }
    cached = { keys, until: at + maxAgeMs(response.headers.get("cache-control"), DEFAULT_CACHE_MS), fetchedAt: at }
    return keys
  }
  return async (kid) => {
    const at = clock()
    const fresh = cached && cached.until > at ? cached : null
    const found = fresh?.keys.get(kid)
    if (found) return found
    if (fresh && at - fresh.fetchedAt < REFRESH_AFTER_MS) return undefined
    return (await load()).get(kid)
  }
}

function decode(part: string): unknown {
  return parseJson(Buffer.from(part, "base64url").toString("utf8"))
}

export async function verifyAppleNotification(jws: string, clientIds: readonly string[], keys: AppleKeySource, nowMs: number): Promise<AppleEvent> {
  const parts = jws.split(".")
  const [head, body, signature] = parts
  if (parts.length !== 3 || !head || !body || !signature) throw new AppleNotificationError("The payload is not a JWS")
  let header: z.infer<typeof Header>
  let claims: z.infer<typeof Claims>
  try {
    header = Header.parse(decode(head))
    claims = Claims.parse(decode(body))
  } catch {
    throw new AppleNotificationError("The payload is not a JWS from Apple")
  }
  if (header.alg !== "RS256") throw new AppleNotificationError("The payload is not signed with RS256")
  const key = await keys(header.kid)
  if (!key) throw new AppleNotificationError("The payload was signed with a key Apple does not publish")
  if (!verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))) throw new AppleNotificationError("The payload's signature is wrong")
  if (claims.iss !== APPLE_ISSUER) throw new AppleNotificationError("The payload was not issued by Apple")
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audiences.some((audience) => clientIds.includes(audience))) throw new AppleNotificationError("The payload is for another app")
  const now = Math.floor(nowMs / 1000)
  if (claims.iat > now + CLOCK_SKEW_S) throw new AppleNotificationError("The payload was issued in the future")
  if (claims.exp !== undefined && claims.exp < now - CLOCK_SKEW_S) throw new AppleNotificationError("The payload has expired")
  let event: z.infer<typeof Event>
  try {
    event = Event.parse(parseJson(claims.events))
  } catch {
    throw new AppleNotificationError("The payload's events claim is not an event this console handles")
  }
  const id = claims.jti ?? createHash("sha256").update(`${event.type}\n${event.sub}\n${event.event_time}`).digest("hex")
  return { ...event, id }
}

export function appleClientIdsFromEnv(env: Record<string, string | undefined>) {
  return (env.SEYALI_APPLE_CLIENT_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
}

export interface AppleOptions {
  clientIds: readonly string[]
  keys?: AppleKeySource
  fetcher?: typeof fetch
}

type Env = { Bindings: NodeBindings }

export function appleRoutes(platform: Platform, options: AppleOptions) {
  const keys = options.keys ?? appleKeys(options.fetcher ?? fetch, platform.now)
  const app = new Hono<Env>()
  const refuse = (c: Context<Env>, message: string) => c.json({ error: message }, 400)

  app.post(APPLE_NOTIFICATIONS_PATH, async (c) => {
    const ip = c.env?.clientIp ?? c.env?.incoming?.socket?.remoteAddress ?? ""
    if (!platform.hit(`apple-ip:${ip}`, 300, 60_000)) return c.json({ error: "Too many requests" }, 429)
    if (!options.clientIds.length) return c.json({ error: "Sign in with Apple notifications are not set up on this console" }, 503)
    const declared = Number(c.req.header("content-length") ?? 0)
    if (declared > MAX_BODY_BYTES) return refuse(c, "The body is too large")
    const text = await c.req.text()
    if (text.length > MAX_BODY_BYTES) return refuse(c, "The body is too large")
    let jws: string
    try {
      jws = Body.parse(parseJson(text)).payload
    } catch {
      return refuse(c, "Send {\"payload\": \"<JWS>\"}")
    }
    let event: AppleEvent
    try {
      event = await verifyAppleNotification(jws, options.clientIds, keys, platform.now())
    } catch (error) {
      if (error instanceof AppleNotificationError) {
        platform.audit({ actor: "apple", action: "apple.notification_refused", ip })
        return refuse(c, error.message)
      }
      throw error
    }
    if (!platform.appleEvents.first(event.id, event.type)) return c.json({ ok: true, duplicate: true })
    const user = platform.users.byApple(event.sub)
    if (!user) {
      platform.audit({ actor: "apple", action: "apple.notification_unmatched", detail: { type: event.type }, ip })
      return c.json({ ok: true })
    }
    if (event.type === "email-disabled" || event.type === "email-enabled") {
      platform.users.setAppleMail(user.id, event.type === "email-enabled" ? "enabled" : "disabled", event.event_time)
      platform.audit({ actor: "apple", action: "apple.relay_mail_changed", target: user.id, detail: { type: event.type }, ip })
      return c.json({ ok: true })
    }
    const result = platform.deleteAccount(user.id, { actor: "apple", force: true, reason: event.type })
    platform.audit({ actor: "apple", action: "apple.account_closed", target: user.id, detail: { type: event.type, organizations: result.organizations.length }, ip })
    return c.json({ ok: true })
  })

  return app
}
