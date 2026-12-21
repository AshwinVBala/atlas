import { z } from "zod"
import type { Db } from "./db.ts"

export const MIN_RETENTION_DAYS = 30
export const MIN_AUDIT_RETENTION_DAYS = 180

const domain = z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/, "Not a domain")
const cidr = z
  .string()
  .trim()
  .refine((value) => parseCidr(value) !== undefined, "Not an IPv4 or IPv6 address or CIDR range")

export const SettingsSchema = z.object({
  orgName: z.string().trim().min(1).max(120).default("ParaFrames"),
  /** Domain capture: verified company domains. Sign-in and membership are limited to these. */
  domains: z.array(domain).default([]),
  /** New people signing in with SSO on a company domain join automatically. */
  autoJoin: z.boolean().default(true),
  /** Pushed to Atlas Agent: only the company organization may sign in on managed machines. */
  blockPersonalAccounts: z.boolean().default(true),
  /** Requests from other addresses are refused. Empty allows any address. */
  ipAllowlist: z.array(cidr).default([]),
  /** How many reverse proxies in front of the console append to X-Forwarded-For. 0 trusts only the socket. */
  trustedProxyHops: z.number().int().min(0).max(5).default(0),
  /** Console sign-in lifetime. */
  sessionHours: z.number().int().min(1).max(24 * 30).default(12),
  /** Lifetime of new personal keys; 0 never expires. */
  keyLifetimeDays: z.number().int().min(0).max(365).default(90),
  /** OpenID Connect sign-in for the console: Okta, Microsoft Entra ID, Google Workspace, or any OIDC provider. */
  sso: z
    .object({
      issuer: z.string().url().nullable().default(null),
      clientId: z.string().nullable().default(null),
      clientSecret: z.string().nullable().default(null),
      /** The console's public URL; the provider redirects back to `<publicUrl>/auth/callback`. */
      publicUrl: z.string().url().nullable().default(null),
    })
    .default({ issuer: null, clientId: null, clientSecret: null, publicUrl: null }),
  upstream: z
    .object({
      baseURL: z.string().url().nullable().default(null),
      apiKey: z.string().nullable().default(null),
    })
    .default({ baseURL: null, apiKey: null }),
  /** USD per million tokens. */
  modelPrices: z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) })).default({}),
  dlp: z
    .object({
      url: z.string().url().nullable().default(null),
      secret: z.string().nullable().default(null),
      timeoutMs: z.number().int().min(100).max(30_000).default(3_000),
      /** Refuse the request when the DLP service cannot answer. */
      failClosed: z.boolean().default(true),
      inspect: z
        .object({ prompts: z.boolean().default(true), files: z.boolean().default(true), toolCalls: z.boolean().default(true) })
        .default({ prompts: true, files: true, toolCalls: true }),
    })
    .default({ url: null, secret: null, timeoutMs: 3_000, failClosed: true, inspect: { prompts: true, files: true, toolCalls: true } }),
  siem: z
    .object({
      url: z.string().url().nullable().default(null),
      secret: z.string().nullable().default(null),
      include: z
        .object({ audit: z.boolean().default(true), usage: z.boolean().default(true), transcripts: z.boolean().default(false) })
        .default({ audit: true, usage: true, transcripts: false }),
    })
    .default({ url: null, secret: null, include: { audit: true, usage: true, transcripts: false } }),
  /** Zero data retention: prompts and replies are never stored, for everyone. Usage metadata is still kept. */
  zeroDataRetention: z.boolean().default(false),
  retentionDays: z
    .object({
      transcripts: z.number().int().min(MIN_RETENTION_DAYS).max(3650).default(365),
      usage: z.number().int().min(MIN_RETENTION_DAYS).max(3650).default(730),
      audit: z.number().int().min(MIN_AUDIT_RETENTION_DAYS).max(3650).default(365),
    })
    .default({ transcripts: 365, usage: 730, audit: 365 }),
  collaboration: z
    .object({
      publicSharing: z.boolean().default(false),
      /** Connectors (remote MCP servers) may only use these domains. Empty allows none. */
      connectorDomains: z.array(domain).default([]),
      feedbackSharing: z.boolean().default(false),
    })
    .default({ publicSharing: false, connectorDomains: [], feedbackSharing: false }),
})

export type Settings = z.infer<typeof SettingsSchema>

const SECRET_PATHS = [
  ["sso", "clientSecret"],
  ["upstream", "apiKey"],
  ["dlp", "secret"],
  ["siem", "secret"],
] as const

export function readSettings(db: Db): Settings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'org'").get() as { value: string } | undefined
  return SettingsSchema.parse(row ? JSON.parse(row.value) : {})
}

/** Deep-merges a patch into the stored settings and validates the result as a whole. */
export function updateSettings(db: Db, patch: unknown): Settings {
  const next = SettingsSchema.parse(merge(readSettings(db), patch))
  db.prepare("INSERT INTO settings (key, value) VALUES ('org', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(next),
  )
  return next
}

/** Settings as an admin may read them: secrets become `"set"` or null. */
export function redactSettings(settings: Settings) {
  const copy = structuredClone(settings) as unknown as Record<string, Record<string, unknown>>
  for (const [group, key] of SECRET_PATHS) {
    const section = copy[group]
    if (section) section[key] = section[key] ? "set" : null
  }
  return copy
}

function merge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) out[key] = merge(base[key], value)
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** IPv4 or IPv6 address or CIDR range as a bit string, or undefined when it does not parse. */
export function parseCidr(value: string): { bits: string; length: number } | undefined {
  const [address, lengthText] = value.split("/")
  if (!address) return undefined
  const bits = addressBits(address)
  if (!bits) return undefined
  const length = lengthText === undefined ? bits.length : Number(lengthText)
  if (!Number.isInteger(length) || length < 0 || length > bits.length) return undefined
  return { bits, length }
}

export function addressBits(address: string): string | undefined {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  const value = mapped?.[1] ?? address
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const parts = value.split(".").map(Number)
    if (parts.some((part) => part > 255)) return undefined
    return parts.map((part) => part.toString(2).padStart(8, "0")).join("")
  }
  if (!value.includes(":")) return undefined
  const [head = "", tail = ""] = value.split("::")
  if (value.split("::").length > 2) return undefined
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const fill = value.includes("::") ? 8 - left.length - right.length : 0
  const groups = [...left, ...Array(fill).fill("0"), ...right]
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return undefined
  return groups.map((group) => parseInt(group, 16).toString(2).padStart(16, "0")).join("")
}

export function ipAllowed(ip: string, allowlist: readonly string[]) {
  if (!allowlist.length) return true
  const bits = addressBits(ip)
  if (!bits) return false
  return allowlist.some((entry) => {
    const range = parseCidr(entry)
    return range !== undefined && range.bits.length === bits.length && bits.slice(0, range.length) === range.bits.slice(0, range.length)
  })
}
