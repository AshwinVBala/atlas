import { z } from "zod"

export const ProviderRetentionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("provider"),
    days: z.number().int().min(1).max(3650).nullable().default(null),
    note: z.string().trim().max(300).optional(),
  }),
])
export type ProviderRetention = z.infer<typeof ProviderRetentionSchema>

export const UNKNOWN_RETENTION: ProviderRetention = { kind: "provider", days: null }
export const OPENAI_HOST = "api.openai.com"
export const OPENAI_RETENTION: ProviderRetention = { kind: "provider", days: 30, note: "OpenAI keeps API requests for abuse monitoring" }

const LOOPBACK_V4 = /^127(\.\d{1,3}){3}$/

export function isLoopbackHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || LOOPBACK_V4.test(host) || host === "::1" || host === "::ffff:127.0.0.1"
}

function hostOf(baseURL: string | null) {
  if (!baseURL) return undefined
  try {
    return new URL(baseURL).hostname
  } catch {
    return undefined
  }
}

export function isLoopbackURL(baseURL: string | null) {
  const host = hostOf(baseURL)
  return host !== undefined && isLoopbackHost(host)
}

export function isOpenAIURL(baseURL: string | null) {
  return hostOf(baseURL)?.toLowerCase() === OPENAI_HOST
}

export function migratedRetention(baseURL: string | null): ProviderRetention {
  if (isLoopbackURL(baseURL)) return { kind: "none" }
  if (isOpenAIURL(baseURL)) return OPENAI_RETENTION
  return UNKNOWN_RETENTION
}

export function keepsNothing(retention: ProviderRetention) {
  return retention.kind === "none"
}

export function publishedRetention(retention: ProviderRetention) {
  const days = retention.kind === "none" ? 0 : retention.days
  return { kind: retention.kind, days, label: retentionLabel(retention) }
}

export function retentionLabel(retention: ProviderRetention) {
  if (retention.kind === "none") return "Not kept"
  if (retention.days === null) return "Kept by the model provider for an unknown time"
  return `Kept by the model provider for up to ${retention.days} ${retention.days === 1 ? "day" : "days"}`
}
