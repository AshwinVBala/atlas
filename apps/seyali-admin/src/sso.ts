import { createHash, createPublicKey, randomBytes, verify } from "node:crypto"
import { z } from "zod"
import { Hono } from "hono"
import { getCookie, setCookie } from "hono/cookie"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { createMemberByRule } from "./domain-rules.ts"
import { emailDomain, findMemberByEmail, issueKey } from "./identity.ts"
import { now } from "./ids.ts"
import { ipAllowed, readSettings, type Settings } from "./settings.ts"
import { one, parseJson, record, text } from "./json.ts"
import { SignInAttemptRow } from "./rows.ts"

export const SESSION_COOKIE = "seyali_session"
const ATTEMPT_LIFETIME_MS = 10 * 60_000

const DiscoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  jwks_uri: z.string().url(),
})
type Discovery = z.infer<typeof DiscoverySchema>
const HeaderSchema = z.object({ alg: z.string().optional(), kid: z.string().optional() })
const JwkSchema = z
  .object({
    kty: z.string(),
    kid: z.string().optional(),
    alg: z.string().optional(),
    use: z.string().optional(),
    n: z.string().optional(),
    e: z.string().optional(),
    crv: z.string().optional(),
    x: z.string().optional(),
    y: z.string().optional(),
  })
  .loose()
const JwksSchema = z.object({ keys: z.array(JwkSchema).default([]) })
const ClaimsSchema = z
  .object({
    iss: z.string(),
    aud: z.union([z.string(), z.array(z.string())]),
    exp: z.number(),
    nonce: z.string().optional(),
    email: z.string().optional(),
    email_verified: z.union([z.boolean(), z.string()]).optional(),
    hd: z.string().optional(),
    name: z.string().optional(),
  })
  .loose()

export class SsoError extends Error {}

const GOOGLE_ISSUER = "https://accounts.google.com"

function hostedDomainHint(issuer: string, domains: readonly string[], blockPersonalAccounts: boolean): Record<string, string> {
  if (issuer !== GOOGLE_ISSUER) return {}
  if (domains.length === 1 && domains[0]) return { hd: domains[0] }
  return blockPersonalAccounts ? { hd: "*" } : {}
}

export function signInRefusal(
  claims: Pick<IdClaims, "email" | "hd">,
  settings: { issuer: string; domains: readonly string[]; blockPersonalAccounts: boolean },
) {
  const domain = emailDomain(claims.email.toLowerCase())
  if (settings.domains.length && !settings.domains.includes(domain)) return "domain"
  if (settings.blockPersonalAccounts && settings.issuer === GOOGLE_ISSUER) {
    const hosted = claims.hd?.toLowerCase()
    if (!hosted || (settings.domains.length && !settings.domains.includes(hosted))) return "personal_account"
  }
  return undefined
}

export function ssoRoutes(db: Db, fetcher: typeof fetch = fetch) {
  const app = new Hono<{ Bindings: NodeBindings }>()

  app.get("/login", async (c) => {
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.text(`Requests from ${ip} are not allowed by your organization`, 403)
    const sso = configured(settings)
    const discovery = await discover(sso.issuer, fetcher)
    const state = randomBytes(24).toString("base64url")
    const nonce = randomBytes(24).toString("base64url")
    const verifier = randomBytes(48).toString("base64url")
    const returnTo = safeReturn(c.req.query("return_to"))
    db.prepare("DELETE FROM sign_in_attempts WHERE created_at < ?").run(now() - ATTEMPT_LIFETIME_MS)
    db.prepare("INSERT INTO sign_in_attempts (state, nonce, verifier, return_to, created_at) VALUES (?, ?, ?, ?, ?)").run(state, nonce, verifier, returnTo, now())
    const url = new URL(discovery.authorization_endpoint)
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: sso.clientId,
      redirect_uri: `${sso.publicUrl}/auth/callback`,
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...hostedDomainHint(discovery.issuer, settings.domains, settings.blockPersonalAccounts),
    }).toString()
    return c.redirect(url.toString())
  })

  app.get("/callback", async (c) => {
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.text(`Requests from ${ip} are not allowed by your organization`, 403)
    const sso = configured(settings)
    const state = c.req.query("state") ?? ""
    const attempt = one(SignInAttemptRow, db.prepare("SELECT * FROM sign_in_attempts WHERE state = ?").get(state))
    db.prepare("DELETE FROM sign_in_attempts WHERE state = ?").run(state)
    if (!attempt || now() - attempt.created_at > ATTEMPT_LIFETIME_MS) return c.text("This sign-in expired. Start again.", 400)
    if (c.req.query("error")) return c.text(`Your identity provider refused sign-in: ${c.req.query("error")}`, 403)

    const discovery = await discover(sso.issuer, fetcher)
    const token = await fetcher(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: c.req.query("code") ?? "",
        redirect_uri: `${sso.publicUrl}/auth/callback`,
        client_id: sso.clientId,
        client_secret: sso.clientSecret,
        code_verifier: attempt.verifier,
      }),
    })
    if (!token.ok) return c.text("Your identity provider did not complete sign-in", 502)
    const idToken = text(record(await token.json()).id_token)
    if (!idToken) return c.text("Your identity provider returned no ID token", 502)

    let claims: IdClaims
    try {
      claims = await verifyIdToken(idToken, { discovery, clientId: sso.clientId, nonce: attempt.nonce, fetcher })
    } catch (error) {
      audit(db, { actor: "unknown", action: "auth.sign_in_failed", detail: { reason: error instanceof Error ? error.message : String(error) }, ip })
      return c.text("Sign-in could not be verified", 401)
    }
    const email = claims.email.toLowerCase()
    const refusal = signInRefusal(claims, { issuer: discovery.issuer, domains: settings.domains, blockPersonalAccounts: settings.blockPersonalAccounts })
    if (refusal) {
      audit(db, { actor: email, action: "auth.sign_in_refused", detail: { reason: refusal }, ip })
      return c.text(
        refusal === "domain"
          ? `Only ${settings.domains.map((domain) => `@${domain}`).join(", ")} accounts can sign in`
          : "Sign in with your company Google Workspace account, not a personal Google account",
        403,
      )
    }
    let member = findMemberByEmail(db, email)
    if (!member) {
      if (!settings.domains.length) {
        audit(db, { actor: email, action: "auth.sign_in_refused", detail: { reason: "no_domains" }, ip })
        return c.text("Your organization has not set which email domains can join. Ask an admin to add them under Security.", 403)
      }
      if (!settings.autoJoin) {
        audit(db, { actor: email, action: "auth.sign_in_refused", detail: { reason: "not_a_member" }, ip })
        return c.text("You are not a member of this organization. Ask an admin to add you.", 403)
      }
      member = createMemberByRule(db, { email, name: claims.name ?? "", source: "sso" }, settings.domains, { via: "sso", actor: email, ip })
      audit(db, { actor: email, action: "member.joined_by_sso", target: email, ip })
    }
    if (member.status !== "active") return c.text("Your account is suspended", 403)
    const { secret } = issueKey(db, { memberId: member.id, kind: "session", name: "console", lifetimeMs: settings.sessionHours * 3_600_000 })
    audit(db, { actor: email, action: "auth.signed_in", detail: { method: "oidc" }, ip })
    setCookie(c, SESSION_COOKIE, secret, {
      httpOnly: true,
      secure: sso.publicUrl.startsWith("https://"),
      sameSite: "Lax",
      path: "/",
      maxAge: settings.sessionHours * 3600,
    })
    return c.redirect(attempt.return_to)
  })

  app.post("/logout", (c) => {
    const secret = getCookie(c, SESSION_COOKIE)
    if (secret) db.prepare("UPDATE keys SET revoked_at = ? WHERE hash = ? AND kind = 'session'").run(now(), createHash("sha256").update(secret).digest("hex"))
    setCookie(c, SESSION_COOKIE, "", { path: "/", maxAge: 0 })
    return c.redirect("/")
  })

  return app
}

function configured(settings: Settings) {
  const { issuer, clientId, clientSecret, publicUrl } = settings.sso
  if (!issuer || !clientId || !clientSecret || !publicUrl) throw new SsoError("Single sign-on is not set up. Set it in Settings › Security.")
  return { issuer, clientId, clientSecret, publicUrl: publicUrl.replace(/\/+$/, "") }
}

function safeReturn(value: string | undefined) {
  return value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value : "/"
}

const discoveries = new Map<string, { at: number; value: Discovery }>()

async function discover(issuer: string, fetcher: typeof fetch): Promise<Discovery> {
  const cached = discoveries.get(issuer)
  if (cached && now() - cached.at < 3_600_000) return cached.value
  const response = await fetcher(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`)
  if (!response.ok) throw new SsoError(`Could not read ${issuer}'s OpenID configuration`)
  const value = DiscoverySchema.parse(await response.json())
  discoveries.set(issuer, { at: now(), value })
  return value
}

export type IdClaims = z.infer<typeof ClaimsSchema> & { email: string }

const ALGORITHMS: Record<string, { hash: string; dsaEncoding?: "ieee-p1363" }> = {
  RS256: { hash: "sha256" },
  RS384: { hash: "sha384" },
  RS512: { hash: "sha512" },
  ES256: { hash: "sha256", dsaEncoding: "ieee-p1363" },
  ES384: { hash: "sha384", dsaEncoding: "ieee-p1363" },
}

export async function verifyIdToken(
  token: string,
  input: { discovery: Discovery; clientId: string; nonce: string; fetcher: typeof fetch; at?: number },
): Promise<IdClaims> {
  const [headerPart, payloadPart, signaturePart] = token.split(".")
  if (!headerPart || !payloadPart || !signaturePart) throw new SsoError("Malformed ID token")
  const header = HeaderSchema.parse(parseJson(Buffer.from(headerPart, "base64url").toString()))
  const algorithm = header.alg ? ALGORITHMS[header.alg] : undefined
  if (!algorithm) throw new SsoError(`Unsupported ID token algorithm ${header.alg}`)
  const jwks = JwksSchema.parse(await (await input.fetcher(input.discovery.jwks_uri)).json())
  const jwk = jwks.keys.find((key) => key.kid === header.kid) ?? (jwks.keys.length === 1 ? jwks.keys[0] : undefined)
  if (!jwk) throw new SsoError("The ID token's signing key is not published by the provider")
  const valid = verify(
    algorithm.hash,
    Buffer.from(`${headerPart}.${payloadPart}`),
    algorithm.dsaEncoding ? { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: algorithm.dsaEncoding } : createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(signaturePart, "base64url"),
  )
  if (!valid) throw new SsoError("The ID token signature is invalid")
  const claims = ClaimsSchema.parse(parseJson(Buffer.from(payloadPart, "base64url").toString()))
  const at = (input.at ?? now()) / 1000
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (claims.iss !== input.discovery.issuer) throw new SsoError("The ID token is from another issuer")
  if (!audiences.includes(input.clientId)) throw new SsoError("The ID token is for another application")
  if (typeof claims.exp !== "number" || claims.exp + 60 < at) throw new SsoError("The ID token has expired")
  if (claims.nonce !== input.nonce) throw new SsoError("The ID token does not match this sign-in")
  const email = claims.email
  if (!email) throw new SsoError("The ID token has no email address")
  if (claims.email_verified !== undefined && claims.email_verified !== true && claims.email_verified !== "true")
    throw new SsoError("The email address is not verified")
  return { ...claims, email }
}
