import { createPrivateKey } from "node:crypto"
import { z } from "zod"
import type { Db } from "./db.ts"
import { one } from "./json.ts"
import { ValueRow } from "./rows.ts"
import { tenantOf } from "./tenant.ts"

export const MIN_RETENTION_DAYS = 30
export const MIN_AUDIT_RETENTION_DAYS = 180

const domain = z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/, "Not a domain")
const cidr = z
  .string()
  .trim()
  .refine((value) => parseCidr(value) !== undefined, "Not an IPv4 or IPv6 address or CIDR range")

export const DEFAULT_BUNDLE_ID = "org.paraframes.seyali-agent.ios"

export const MIB = 1024 * 1024
export const GIB = 1024 * MIB
export const HANDOFF_FOLDER_CEILING = 20 * GIB
export const HANDOFF_FILE_CEILING = 2 * GIB

function isApnsKey(value: string) {
  try {
    const key = createPrivateKey(value)
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1"
  } catch {
    return false
  }
}

const appleId = z.string().trim().regex(/^[A-Z0-9]{10}$/, "Ten capital letters or digits, as Apple shows it")

export const DomainRuleSchema = z.object({
  domain,
  groupIds: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  seat: z.enum(["standard", "premium"]).default("standard"),
})
export type DomainRule = z.infer<typeof DomainRuleSchema>

export const SettingsSchema = z.object({
  orgName: z.string().trim().min(1).max(120).default("ParaFrames"),
  domains: z.array(domain).default([]),
  autoJoin: z.boolean().default(true),
  blockPersonalAccounts: z.boolean().default(true),
  ipAllowlist: z.array(cidr).default([]),
  trustedProxyHops: z.number().int().min(0).max(5).default(0),
  sessionHours: z.number().int().min(1).max(24 * 30).default(12),
  keyLifetimeDays: z.number().int().min(0).max(365).default(90),
  sso: z
    .object({
      issuer: z.string().url().nullable().default(null),
      clientId: z.string().nullable().default(null),
      clientSecret: z.string().nullable().default(null),
      publicUrl: z.string().url().nullable().default(null),
    })
    .default({ issuer: null, clientId: null, clientSecret: null, publicUrl: null }),
  modelPrices: z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) })).default({}),
  dlp: z
    .object({
      url: z.string().url().nullable().default(null),
      secret: z.string().nullable().default(null),
      timeoutMs: z.number().int().min(100).max(30_000).default(3_000),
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
  privacy: z
    .object({
      hideDetails: z.boolean().default(true),
      ownProviders: z.boolean().default(false),
    })
    .default({ hideDetails: true, ownProviders: false }),
  zeroDataRetention: z.boolean().default(false),
  zdrAllowRetainingModels: z.boolean().default(false),
  onlyZeroRetentionModels: z.boolean().default(false),
  retentionDays: z
    .object({
      transcripts: z.number().int().min(MIN_RETENTION_DAYS).max(3650).default(365),
      usage: z.number().int().min(MIN_RETENTION_DAYS).max(3650).default(730),
      audit: z.number().int().min(MIN_AUDIT_RETENTION_DAYS).max(3650).default(365),
    })
    .default({ transcripts: 365, usage: 730, audit: 365 }),
  slack: z
    .object({
      enabled: z.boolean().default(false),
      appToken: z.string().trim().startsWith("xapp-", "The app-level token starts with xapp-").nullable().default(null),
      botToken: z.string().trim().startsWith("xoxb-", "The bot token starts with xoxb-").nullable().default(null),
    })
    .default({ enabled: false, appToken: null, botToken: null }),
  collaboration: z
    .object({
      connectorDomains: z.array(domain).default([]),
    })
    .default({ connectorDomains: [] }),
  mobileApp: z
    .object({
      teamId: appleId.nullable().default(null),
      keyId: appleId.nullable().default(null),
      privateKey: z.string().trim().max(4_096).refine(isApnsKey, "Paste the whole .p8 key from Apple, including its BEGIN and END lines").nullable().default(null),
      bundleId: z.string().trim().regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, "Not a bundle ID").default(DEFAULT_BUNDLE_ID),
      environment: z.enum(["sandbox", "production"]).default("production"),
    })
    .default({ teamId: null, keyId: null, privateKey: null, bundleId: DEFAULT_BUNDLE_ID, environment: "production" }),
  remoteSessions: z
    .object({
      ceiling: z.enum(["off", "created", "all"]).default("all"),
      optIn: z.boolean().default(false),
    })
    .default({ ceiling: "all", optIn: false }),
  handoff: z
    .object({
      enabled: z.boolean().default(true),
      maxFolderBytes: z.number().int().min(MIB).max(HANDOFF_FOLDER_CEILING).default(2 * GIB),
      maxFileBytes: z.number().int().min(MIB).max(HANDOFF_FILE_CEILING).default(100 * MIB),
    })
    .default({ enabled: true, maxFolderBytes: 2 * GIB, maxFileBytes: 100 * MIB }),
  sandbox: z
    .object({
      enabled: z.boolean().nullable().default(null),
    })
    .default({ enabled: null }),
  vettedAccess: z
    .object({
      restrictedModels: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
      grantDays: z.number().int().min(30).max(730).default(365),
      renewWithinDays: z.number().int().min(1).max(180).default(30),
      spikeFactor: z.number().min(1.5).max(100).default(5),
      spikeMinRequests: z.number().int().min(1).max(100_000).default(50),
      maxDistinctIps: z.number().int().min(1).max(1_000).default(5),
      internalGroups: z
        .array(z.object({ model: z.string().trim().min(1).max(200), groupIds: z.array(z.string().trim().min(1).max(100)).max(100) }))
        .max(50)
        .default([]),
    })
    .default({ restrictedModels: [], grantDays: 365, renewWithinDays: 30, spikeFactor: 5, spikeMinRequests: 50, maxDistinctIps: 5, internalGroups: [] }),
  domainRules: z
    .array(DomainRuleSchema)
    .max(200)
    .refine((rules) => new Set(rules.map((rule) => rule.domain)).size === rules.length, "Each domain has one rule")
    .default([]),
})

export type Settings = z.infer<typeof SettingsSchema>

export function readOwnSettings(db: Db): Settings {
  const row = one(ValueRow, db.prepare("SELECT value FROM settings WHERE key = 'org'").get())
  return SettingsSchema.parse(row ? JSON.parse(row.value) : {})
}

export function readSettings(db: Db): Settings {
  const own = readOwnSettings(db)
  return tenantOf(db)?.settings(own) ?? own
}

export function updateSettings(db: Db, patch: unknown): Settings {
  const next = SettingsSchema.parse(merge(readOwnSettings(db), patch))
  db.prepare("INSERT INTO settings (key, value) VALUES ('org', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(next),
  )
  return tenantOf(db)?.settings(next) ?? next
}

export function redactSettings(settings: Settings) {
  const set = (secret: string | null) => (secret ? "set" : null)
  return {
    ...settings,
    sso: { ...settings.sso, clientSecret: set(settings.sso.clientSecret) },
    dlp: { ...settings.dlp, secret: set(settings.dlp.secret) },
    slack: { ...settings.slack, appToken: set(settings.slack.appToken), botToken: set(settings.slack.botToken) },
    siem: { ...settings.siem, secret: set(settings.siem.secret) },
    mobileApp: { ...settings.mobileApp, privateKey: set(settings.mobileApp.privateKey) },
  }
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
