import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto"
import { Hono } from "hono"
import { getCookie, setCookie } from "hono/cookie"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { createMember, emailDomain, findMemberByEmail, issueKey } from "./identity.ts"
import { now } from "./ids.ts"
import { ipAllowed, readSettings, type Settings } from "./settings.ts"

export const SESSION_COOKIE = "atlas_session"
const ATTEMPT_LIFETIME_MS = 10 * 60_000

interface Discovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
}

export class SsoError extends Error {}

/**
 * Console sign-in with OpenID Connect (authorization code flow with PKCE, state, and nonce). The ID token is
 * verified against the provider's published keys; the email must be verified and on a company domain.
 */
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
      ...(settings.domains.length === 1 ? { hd: settings.domains[0] as string } : {}),
    }).toString()
    return c.redirect(url.toString())
  })

  app.get("/callback", async (c) => {
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.text(`Requests from ${ip} are not allowed by your organization`, 403)
    const sso = configured(settings)
    const state = c.req.query("state") ?? ""
    const attempt = db.prepare("SELECT * FROM sign_in_attempts WHERE state = ?").get(state) as
      | { state: string; nonce: string; verifier: string; return_to: string; created_at: number }
      | undefined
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
    const { id_token: idToken } = (await token.json()) as { id_token?: string }
    if (!idToken) return c.text("Your identity provider returned no ID token", 502)

    let claims: IdClaims
    try {
      claims = await verifyIdToken(idToken, { discovery, clientId: sso.clientId, nonce: attempt.nonce, fetcher })
    } catch (error) {
      audit(db, { actor: "unknown", action: "auth.sign_in_failed", detail: { reason: (error as Error).message }, ip })
      return c.text("Sign-in could not be verified", 401)
    }
    const email = claims.email.toLowerCase()
    if (settings.domains.length && !settings.domains.includes(emailDomain(email))) {
      audit(db, { actor: email, action: "auth.sign_in_refused", detail: { reason: "domain" }, ip })
      return c.text(`Only ${settings.domains.map((domain) => `@${domain}`).join(", ")} accounts can sign in`, 403)
    }
    let member = findMemberByEmail(db, email)
    if (!member) {
      if (!settings.autoJoin) {
        audit(db, { actor: email, action: "auth.sign_in_refused", detail: { reason: "not_a_member" }, ip })
        return c.text("You are not a member of this organization. Ask an admin to add you.", 403)
      }
      member = createMember(db, { email, name: claims.name ?? "", source: "sso" }, settings.domains)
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

/** Only same-origin paths, so a sign-in link cannot send people elsewhere afterwards. */
function safeReturn(value: string | undefined) {
  return value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value : "/"
}

const discoveries = new Map<string, { at: number; value: Discovery }>()

async function discover(issuer: string, fetcher: typeof fetch): Promise<Discovery> {
  const cached = discoveries.get(issuer)
  if (cached && now() - cached.at < 3_600_000) return cached.value
  const response = await fetcher(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`)
  if (!response.ok) throw new SsoError(`Could not read ${issuer}'s OpenID configuration`)
  const value = (await response.json()) as Discovery
  discoveries.set(issuer, { at: now(), value })
  return value
}

export interface IdClaims {
  iss: string
  aud: string | string[]
  exp: number
  nonce?: string
  email: string
  email_verified?: boolean | string
  name?: string
}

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
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString()) as { alg?: string; kid?: string }
  const algorithm = header.alg ? ALGORITHMS[header.alg] : undefined
  if (!algorithm) throw new SsoError(`Unsupported ID token algorithm ${header.alg}`)
  const jwks = (await (await input.fetcher(input.discovery.jwks_uri)).json()) as { keys?: (JsonWebKey & { kid?: string })[] }
  const jwk = jwks.keys?.find((key) => key.kid === header.kid) ?? (jwks.keys?.length === 1 ? jwks.keys[0] : undefined)
  if (!jwk) throw new SsoError("The ID token's signing key is not published by the provider")
  const valid = verify(
    algorithm.hash,
    Buffer.from(`${headerPart}.${payloadPart}`),
    algorithm.dsaEncoding ? { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: algorithm.dsaEncoding } : createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(signaturePart, "base64url"),
  )
  if (!valid) throw new SsoError("The ID token signature is invalid")
  const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString()) as IdClaims
  const at = (input.at ?? now()) / 1000
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (claims.iss !== input.discovery.issuer) throw new SsoError("The ID token is from another issuer")
  if (!audiences.includes(input.clientId)) throw new SsoError("The ID token is for another application")
  if (typeof claims.exp !== "number" || claims.exp + 60 < at) throw new SsoError("The ID token has expired")
  if (claims.nonce !== input.nonce) throw new SsoError("The ID token does not match this sign-in")
  if (!claims.email) throw new SsoError("The ID token has no email address")
  if (claims.email_verified !== undefined && claims.email_verified !== true && claims.email_verified !== "true")
    throw new SsoError("The email address is not verified")
  return claims
}
