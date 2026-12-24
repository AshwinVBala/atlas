import { verify, X509Certificate } from "node:crypto"
import { z } from "zod"
import { parseJson } from "./json.ts"

export const FIREBASE_CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com"
const CLOCK_SKEW_S = 60
const MAX_SIGN_IN_AGE_S = 10 * 60
const MAX_TOKEN_LIFETIME_S = 60 * 60
const DEFAULT_CACHE_MS = 3_600_000

export const DEFAULT_FIREBASE_PROVIDERS = ["password", "google.com", "apple.com"] as const
export const PROVIDER_REFUSAL = "Sign in with your email, Google or Apple."

export type FirebaseConfig = { projectId: string; apiKey: string; authDomain: string; providers?: readonly string[] }

export class FirebaseTokenError extends Error {}

const Header = z.object({ alg: z.string(), kid: z.string().min(1), typ: z.string().optional() })
const Claims = z
  .object({
    iss: z.string(),
    aud: z.string(),
    sub: z.string(),
    exp: z.number(),
    iat: z.number(),
    auth_time: z.number(),
    email: z.string().optional(),
    email_verified: z.boolean().optional(),
    name: z.string().optional(),
    firebase: z.object({ sign_in_provider: z.string().optional(), identities: z.record(z.string(), z.unknown()).optional() }).loose().optional(),
  })
  .loose()
const Certs = z.record(z.string(), z.string())

export type FirebaseIdentity = { uid: string; email: string; emailVerified: boolean; name: string; provider: string; authTime: number; appleSub: string | null }

const ProviderIds = z.array(z.string().min(1).max(255)).min(1)

export function appleSubOf(identities: Record<string, unknown> | undefined) {
  const ids = ProviderIds.safeParse(identities?.["apple.com"])
  return ids.success ? (ids.data[0] ?? null) : null
}

export type CertSource = (refresh?: boolean) => Promise<Record<string, string>>

const REFRESH_AFTER_MS = 60_000

export function googleCerts(fetcher: typeof fetch = fetch, clock: () => number = Date.now): CertSource {
  let cached: { certs: Record<string, string>; until: number; fetchedAt: number } | null = null
  return async (refresh = false) => {
    const at = clock()
    if (cached && cached.until > at && !(refresh && at - cached.fetchedAt > REFRESH_AFTER_MS)) return cached.certs
    const response = await fetcher(FIREBASE_CERTS_URL, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) throw new FirebaseTokenError(`Google's sign-in certificates did not load (${response.status})`)
    const certs = Certs.parse(await response.json())
    cached = { certs, until: at + maxAgeMs(response.headers.get("cache-control"), DEFAULT_CACHE_MS), fetchedAt: at }
    return certs
  }
}

export function maxAgeMs(cacheControl: string | null, fallback: number) {
  const maxAge = /(?:^|[,\s])max-age=(\d+)/.exec(cacheControl ?? "")?.[1]
  return maxAge ? Number(maxAge) * 1000 : fallback
}

function decode(part: string): unknown {
  return parseJson(Buffer.from(part, "base64url").toString("utf8"))
}

export async function verifyFirebaseToken(
  token: string,
  projectId: string,
  certs: CertSource,
  nowMs: number = Date.now(),
  providers: readonly string[] = DEFAULT_FIREBASE_PROVIDERS,
): Promise<FirebaseIdentity> {
  const parts = token.split(".")
  const [head, body, signature] = parts
  if (parts.length !== 3 || !head || !body || !signature) throw new FirebaseTokenError("Not a Firebase ID token")
  let header: z.infer<typeof Header>
  let claims: z.infer<typeof Claims>
  try {
    header = Header.parse(decode(head))
    claims = Claims.parse(decode(body))
  } catch {
    throw new FirebaseTokenError("Not a Firebase ID token")
  }
  if (header.alg !== "RS256") throw new FirebaseTokenError("The token is not signed with RS256")
  const pem = (await certs())[header.kid] ?? (await certs(true))[header.kid]
  if (!pem) throw new FirebaseTokenError("The token was signed with a key Google does not publish")
  const key = new X509Certificate(pem).publicKey
  if (!verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))) throw new FirebaseTokenError("The token's signature is wrong")
  const now = Math.floor(nowMs / 1000)
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new FirebaseTokenError("The token is for another Firebase project")
  if (claims.aud !== projectId) throw new FirebaseTokenError("The token is for another Firebase project")
  if (claims.exp <= now - CLOCK_SKEW_S) throw new FirebaseTokenError("The token has expired")
  if (claims.iat > now + CLOCK_SKEW_S) throw new FirebaseTokenError("The token was issued in the future")
  if (claims.exp - claims.iat > MAX_TOKEN_LIFETIME_S) throw new FirebaseTokenError("The token lasts longer than a Firebase ID token can")
  if (claims.auth_time > now + CLOCK_SKEW_S) throw new FirebaseTokenError("The sign-in time is in the future")
  if (claims.auth_time < now - MAX_SIGN_IN_AGE_S) throw new FirebaseTokenError("This sign-in is too old. Sign in again.")
  if (!claims.sub.trim() || claims.sub.length > 128) throw new FirebaseTokenError("The token names no user")
  const email = claims.email?.trim().toLowerCase() ?? ""
  if (!email) throw new FirebaseTokenError("This account has no email address. Use another way to sign in.")
  if (claims.email_verified !== true) throw new FirebaseTokenError("Verify your email address before signing in")
  const provider = claims.firebase?.sign_in_provider ?? ""
  if (!providers.includes(provider)) throw new FirebaseTokenError(PROVIDER_REFUSAL)
  return { uid: claims.sub, email, emailVerified: true, name: claims.name ?? "", provider, authTime: claims.auth_time * 1000, appleSub: appleSubOf(claims.firebase?.identities) }
}

export function firebaseConfigFromEnv(env: Record<string, string | undefined>): FirebaseConfig | null {
  const projectId = env.SEYALI_FIREBASE_PROJECT_ID?.trim()
  const apiKey = env.SEYALI_FIREBASE_API_KEY?.trim()
  const authDomain = env.SEYALI_FIREBASE_AUTH_DOMAIN?.trim()
  return projectId && apiKey && authDomain ? { projectId, apiKey, authDomain, providers: firebaseProvidersFromEnv(env) } : null
}

export function firebaseProvidersFromEnv(env: Record<string, string | undefined>): readonly string[] {
  const listed = (env.SEYALI_FIREBASE_PROVIDERS ?? "").split(",").map((provider) => provider.trim()).filter((provider) => provider.length > 0)
  return listed.length ? [...new Set(listed)] : DEFAULT_FIREBASE_PROVIDERS
}
