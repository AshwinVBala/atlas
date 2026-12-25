import { createSign } from "node:crypto"
import { z } from "zod"
import type { Db } from "./db.ts"
import { EgressError, egressFetch, REFUSED_ADDRESS, verifiedAddresses } from "./egress.ts"
import { newId } from "./ids.ts"
import { many, one, parseJson, record, records, text } from "./json.ts"
import { ProviderRow } from "./rows.ts"
import { toResponsesRequest } from "./openai-responses.ts"
import { MODELS_UNAVAILABLE } from "./upstream-errors.ts"
import { planOffers, planRules } from "./plans.ts"
import { tenantOf } from "./tenant.ts"
import { isLoopbackURL, ProviderRetentionSchema, UNKNOWN_RETENTION } from "./provider-retention.ts"

const now = () => Date.now()
const DISCOVERY_TTL_MS = 60_000
const DISCOVERY_TIMEOUT_MS = 4_000
const prefixPattern = /^[a-z0-9][a-z0-9._-]{0,39}$/

const ServiceAccountSchema = z.object({
  client_email: z.string().email(),
  private_key: z.string().min(1),
  token_uri: z.string().url().default("https://oauth2.googleapis.com/token"),
})

const VertexSchema = z.object({
  project: z.string().trim().regex(/^[a-z][a-z0-9-]{4,29}$/, "Not a Google Cloud project ID"),
  location: z.string().trim().regex(/^[a-z0-9-]+$/, "Not a Vertex AI location").default("global"),
  serviceAccount: z.string().min(1),
})

export const OMITTABLE_FIELDS = [
  "reasoning_effort",
  "temperature",
  "top_p",
  "parallel_tool_calls",
  "tool_choice",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "seed",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "logprobs",
  "top_logprobs",
  "response_format",
  "user",
  "verbosity",
] as const

export const ModelLimitsSchema = z.object({
  context: z.number().int().min(1024).nullable().default(null),
  output: z.number().int().min(1).nullable().default(null),
})

export type ModelLimits = z.infer<typeof ModelLimitsSchema>

export const CreditPriceSchema = z.object({
  input: z.number().min(0).max(1_000_000),
  output: z.number().min(0).max(1_000_000),
})
export type CreditPrice = z.infer<typeof CreditPriceSchema>

export const ProviderSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["openai", "vertex"]),
    baseURL: z.string().trim().url().nullable().default(null),
    apiKey: z.string().nullable().default(null),
    vertex: VertexSchema.nullable().default(null),
    prefix: z.string().trim().toLowerCase().regex(prefixPattern, "Use lowercase letters, digits, dots, dashes or underscores").nullable().default(null),
    models: z.array(z.string().trim().min(1).max(200)).max(500).default([]),
    imageInput: z.record(z.string().trim().min(1).max(200), z.boolean()).default({}),
    modelLimits: z.record(z.string().trim().min(1).max(200), ModelLimitsSchema).default({}),
    omitFields: z.array(z.enum(OMITTABLE_FIELDS)).max(OMITTABLE_FIELDS.length).default([]),
    retention: ProviderRetentionSchema.default(UNKNOWN_RETENTION),
    credits: z.record(z.string().trim().min(1).max(200), CreditPriceSchema).default({}),
    enabled: z.boolean().default(true),
  })
  .superRefine((provider, context) => {
    if (provider.kind === "openai" && !provider.baseURL) context.addIssue({ code: "custom", path: ["baseURL"], message: "An OpenAI-compatible provider needs its base URL" })
    if (provider.kind === "vertex") {
      if (!provider.vertex) context.addIssue({ code: "custom", path: ["vertex"], message: "A Vertex AI provider needs a project, a location and a service account key" })
      else if (!ServiceAccountSchema.safeParse(safeJson(provider.vertex.serviceAccount)).success)
        context.addIssue({ code: "custom", path: ["vertex", "serviceAccount"], message: "Paste the service account's JSON key" })
      if (!provider.models.length) context.addIssue({ code: "custom", path: ["models"], message: "List the Vertex AI models to offer, such as google/gemini-2.5-pro" })
    }
    for (const [model, limits] of Object.entries(provider.modelLimits)) {
      if (limits.context !== null && limits.output !== null && limits.output >= limits.context)
        context.addIssue({ code: "custom", path: ["modelLimits", model, "output"], message: `Max output for ${model} must be less than its context window` })
    }
  })

export type ProviderConfig = z.infer<typeof ProviderSchema>

export interface Provider extends ProviderConfig {
  id: string
  position: number
  updatedAt: number
}

export interface CatalogEntry {
  id: string
  upstream: string
  provider: Provider
  images: boolean
  imagesSetByAdmin: boolean
  limits: ModelLimits
}

const IMAGE_MODEL_PATTERN = /^(gpt-4o|gpt-4\.1|gpt-5|gpt-6)/

export function imagesByDefault(upstream: string) {
  return IMAGE_MODEL_PATTERN.test(upstream.toLowerCase().split("/").at(-1) ?? "")
}

export function acceptsImages(provider: Provider, upstream: string) {
  return provider.imageInput[upstream] ?? imagesByDefault(upstream)
}

export function inputModalities(entry: CatalogEntry) {
  return entry.images ? ["text", "image"] : ["text"]
}

function entryOf(provider: Provider, upstream: string): CatalogEntry {
  return {
    id: provider.prefix ? `${provider.prefix}/${upstream}` : upstream,
    upstream,
    provider,
    images: acceptsImages(provider, upstream),
    imagesSetByAdmin: provider.imageInput[upstream] !== undefined,
    limits: provider.modelLimits[upstream] ?? { context: null, output: null },
  }
}

export function creditPrice(entry: Pick<CatalogEntry, "provider" | "upstream">): CreditPrice | null {
  const set = entry.provider.credits[entry.upstream]
  if (set) return set
  return isLoopbackURL(entry.provider.kind === "openai" ? entry.provider.baseURL : null) ? { input: 0, output: 0 } : null
}

export function engineLimit(entry: CatalogEntry) {
  const { context, output } = entry.limits
  if (context === null && output === null) return {}
  return { limit: { ...(context === null ? {} : { context }), ...(output === null ? {} : { output }) } }
}

export function publishedLimits(entry: CatalogEntry) {
  return {
    ...(entry.limits.context === null ? {} : { context_window: entry.limits.context }),
    ...(entry.limits.output === null ? {} : { max_output_tokens: entry.limits.output }),
  }
}

export class ProviderError extends Error {
  readonly status: 400 | 404 | 502
  constructor(status: 400 | 404 | 502, message: string) {
    super(message)
    this.status = status
  }
}

function safeJson(value: string): unknown {
  try {
    return parseJson(value)
  } catch {
    return undefined
  }
}

function fromRow(row: z.infer<typeof ProviderRow>): Provider {
  return { ...ProviderSchema.parse(parseJson(row.config)), id: row.id, position: row.position, updatedAt: row.updated_at }
}

export function listProviders(db: Db): Provider[] {
  return many(ProviderRow, db.prepare("SELECT id, position, config, updated_at FROM providers ORDER BY position, created_at").all()).map(fromRow)
}

export function guardProviders(db: Db): Provider[] {
  const tenant = tenantOf(db)
  const own = listProviders(db)
  if (!tenant || tenant.kind === "internal") return own
  return [...(planRules(tenant.plan()).ownProviders ? own : []), ...tenant.platformProviders()]
}

export function isPlatformProvider(db: Db, provider: Pick<Provider, "id">) {
  const tenant = tenantOf(db)
  return !!tenant && tenant.kind !== "internal" && tenant.platformProviders().some((item) => item.id === provider.id)
}

export function isCustomerOwnProvider(db: Db, provider: Pick<Provider, "id">) {
  const tenant = tenantOf(db)
  return !!tenant && tenant.kind !== "internal" && !isPlatformProvider(db, provider)
}

export function providerFetcher(db: Db, provider: Pick<Provider, "id">, fetcher: typeof fetch): typeof fetch {
  const egress = isCustomerOwnProvider(db, provider) ? tenantOf(db)?.egress() : undefined
  return egress ? egressFetch(egress) : fetcher
}

const refusalsLogged = new Map<string, number>()
const REFUSAL_LOG_EVERY_MS = 60_000

export function logEgressRefusal(db: Db, error: EgressError, context: Record<string, unknown>) {
  const key = `${tenantOf(db)?.orgId ?? ""}:${JSON.stringify(context)}:${JSON.stringify(error.detail)}`
  const last = refusalsLogged.get(key) ?? 0
  if (now() - last < REFUSAL_LOG_EVERY_MS) return
  refusalsLogged.set(key, now())
  tenantOf(db)?.staffLog("guard.provider_address_refused", { ...context, ...error.detail })
}

export async function checkOwnProvider(db: Db, config: ProviderConfig) {
  const egress = tenantOf(db)?.kind === "internal" ? undefined : tenantOf(db)?.egress()
  if (!egress) return
  const urls = [config.kind === "openai" ? config.baseURL : null]
  if (config.kind === "vertex" && config.vertex) {
    urls.push(providerBase({ ...config, id: "", position: 0, updatedAt: 0 }))
    const account = ServiceAccountSchema.safeParse(safeJson(config.vertex.serviceAccount))
    if (account.success) urls.push(account.data.token_uri)
  }
  for (const url of urls) if (url) await verifiedAddresses(new URL(url), egress)
}

function planAllows(db: Db, entry: CatalogEntry) {
  const tenant = tenantOf(db)
  if (!tenant || tenant.kind === "internal") return true
  const fromPlatform = tenant.platformProviders().some((provider) => provider.id === entry.provider.id)
  return fromPlatform ? planOffers(tenant.plan(), entry.id) : planRules(tenant.plan()).ownProviders
}

export function getProvider(db: Db, id: string): Provider | undefined {
  const row = one(ProviderRow, db.prepare("SELECT id, position, config, updated_at FROM providers WHERE id = ?").get(id))
  return row ? fromRow(row) : undefined
}

export function createProvider(db: Db, input: unknown): Provider {
  const config = ProviderSchema.parse(input)
  const id = newId("prv")
  const position = one(z.object({ next: z.number() }), db.prepare("SELECT coalesce(max(position), -1) + 1 AS next FROM providers").get())?.next ?? 0
  db.prepare("INSERT INTO providers (id, position, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, position, JSON.stringify(config), now(), now())
  const created = getProvider(db, id)
  if (!created) throw new ProviderError(404, "The provider was not saved")
  return created
}

export function mergeProviderPatch(current: Provider, patch: unknown): ProviderConfig {
  const changes = record(patch)
  const config = configOf(current)
  const merged: Record<string, unknown> = { ...config, ...changes }
  delete merged.position
  if (changes.apiKey === undefined || changes.apiKey === "") merged.apiKey = config.apiKey
  const vertexPatch = changes.vertex === undefined || changes.vertex === null ? undefined : record(changes.vertex)
  if (vertexPatch && config.vertex && !text(vertexPatch.serviceAccount)) merged.vertex = { ...vertexPatch, serviceAccount: config.vertex.serviceAccount }
  return ProviderSchema.parse(merged)
}

export function updateProvider(db: Db, id: string, patch: unknown): Provider {
  const current = getProvider(db, id)
  if (!current) throw new ProviderError(404, "No such provider")
  const changes = record(patch)
  const next = mergeProviderPatch(current, patch)
  const nextPosition = typeof changes.position === "number" && Number.isInteger(changes.position) ? changes.position : current.position
  db.prepare("UPDATE providers SET config = ?, position = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), nextPosition, Math.max(now(), current.updatedAt + 1), id)
  const updated = getProvider(db, id)
  if (!updated) throw new ProviderError(404, "No such provider")
  return updated
}

function configOf(provider: Provider): ProviderConfig {
  return {
    name: provider.name,
    kind: provider.kind,
    baseURL: provider.baseURL,
    apiKey: provider.apiKey,
    vertex: provider.vertex,
    prefix: provider.prefix,
    models: provider.models,
    imageInput: provider.imageInput,
    modelLimits: provider.modelLimits,
    omitFields: provider.omitFields,
    retention: provider.retention,
    credits: provider.credits,
    enabled: provider.enabled,
  }
}

export function deleteProvider(db: Db, id: string) {
  return db.prepare("DELETE FROM providers WHERE id = ?").run(id).changes > 0
}

export function redactProvider(provider: Provider) {
  return {
    ...provider,
    apiKey: provider.apiKey ? "set" : null,
    vertex: provider.vertex ? { ...provider.vertex, serviceAccount: "set" } : null,
  }
}

export function providerBase(provider: Provider) {
  if (provider.kind === "vertex" && provider.vertex) {
    const { project, location } = provider.vertex
    const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`
    return `https://${host}/v1/projects/${project}/locations/${location}/endpoints/openapi`
  }
  return (provider.baseURL ?? "").replace(/\/+$/, "")
}

const RESPONSES_HOSTS = new Set(["api.openai.com"])

export function usesOpenAIResponses(provider: Provider) {
  if (provider.kind !== "openai" || !provider.baseURL) return false
  try {
    return RESPONSES_HOSTS.has(new URL(provider.baseURL).hostname)
  } catch {
    return false
  }
}

export type UpstreamRequest = { api: "responses" | "chat"; url: string; body: Record<string, unknown> }

const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens"] as const

function cappedOutput(body: Record<string, unknown>, sent: Record<string, unknown>, cap: number | null, omitted: Set<string>) {
  if (cap === null) return sent
  const asked = OUTPUT_FIELDS.flatMap((field) => {
    const value = body[field]
    return typeof value === "number" && value > 0 ? [value] : []
  })
  const allowed = Math.min(cap, ...asked)
  const kept = OUTPUT_FIELDS.filter((field) => !omitted.has(field))
  const present = kept.filter((field) => typeof sent[field] === "number")
  const fields = present.length ? present : kept.slice(0, 1)
  return { ...sent, ...Object.fromEntries(fields.map((field) => [field, allowed])) }
}

export function upstreamRequest(provider: Provider, body: Record<string, unknown>, model: string): UpstreamRequest {
  const omitted = new Set<string>(provider.omitFields)
  const filtered = omitted.size ? Object.fromEntries(Object.entries(body).filter(([key]) => !omitted.has(key))) : body
  const sent = cappedOutput(body, filtered, provider.modelLimits[model]?.output ?? null, omitted)
  if (usesOpenAIResponses(provider)) return { api: "responses", url: `${providerBase(provider)}/responses`, body: toResponsesRequest(sent, model) }
  return { api: "chat", url: `${providerBase(provider)}/chat/completions`, body: { ...sent, model } }
}

const tokens = new Map<string, { token: string; expiresAt: number }>()

async function vertexToken(provider: Provider, fetcher: typeof fetch) {
  const cacheKey = `${provider.id}:${provider.updatedAt}`
  const cached = tokens.get(cacheKey)
  if (cached && cached.expiresAt > now() + 60_000) return cached.token
  const account = ServiceAccountSchema.parse(safeJson(provider.vertex?.serviceAccount ?? ""))
  const issued = Math.floor(now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: account.token_uri,
    iat: issued,
    exp: issued + 3600,
  })}`
  const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key).toString("base64url")
  const response = await fetcher(account.token_uri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
  })
  if (!response.ok) throw new ProviderError(502, `Google refused the ${provider.name} service account (${response.status})`)
  const body = record(await response.json())
  const token = text(body.access_token)
  if (!token) throw new ProviderError(502, `Google sent no access token for ${provider.name}`)
  tokens.set(cacheKey, { token, expiresAt: now() + Number(body.expires_in ?? 3600) * 1000 })
  return token
}

export async function providerHeaders(provider: Provider, fetcher: typeof fetch): Promise<Record<string, string>> {
  if (provider.kind === "vertex") return { authorization: `Bearer ${await vertexToken(provider, fetcher)}` }
  return provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}
}

const discovered = new Map<string, { at: number; ids: string[] }>()
const refreshing = new Map<string, Promise<string[]>>()

async function fetchModels(provider: Provider, fetcher: typeof fetch, cacheKey: string): Promise<string[]> {
  const response = await fetcher(`${providerBase(provider)}/models`, {
    headers: await providerHeaders(provider, fetcher),
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  })
  if (!response.ok) throw new ProviderError(502, `${provider.name} did not list its models (${response.status})`)
  const ids = records(record(await response.json()).data).flatMap((model) => {
    const id = text(model.id)
    return id ? [id] : []
  })
  discovered.set(cacheKey, { at: now(), ids })
  return ids
}

function refresh(provider: Provider, fetcher: typeof fetch, cacheKey: string): Promise<string[]> {
  const running = refreshing.get(cacheKey)
  if (running) return running
  const started = fetchModels(provider, fetcher, cacheKey).finally(() => refreshing.delete(cacheKey))
  refreshing.set(cacheKey, started)
  return started
}

async function upstreamModels(provider: Provider, fetcher: typeof fetch): Promise<string[]> {
  if (provider.models.length) return provider.models
  const cacheKey = `${provider.id}:${provider.updatedAt}`
  const cached = discovered.get(cacheKey)
  if (!cached) return refresh(provider, fetcher, cacheKey)
  if (now() - cached.at >= DISCOVERY_TTL_MS) void refresh(provider, fetcher, cacheKey).catch(() => undefined)
  return cached.ids
}

export async function warmCatalog(db: Db, fetcher: typeof fetch) {
  await catalog(db, fetcher)
}

export async function providerCatalog(provider: Provider, fetcher: typeof fetch): Promise<CatalogEntry[]> {
  const ids = await upstreamModels(provider, fetcher)
  return ids.map((upstream) => entryOf(provider, upstream))
}

export type CatalogFailure = { provider: string; providerId: string; platform: boolean; message: string }

export async function catalog(db: Db, fetcher: typeof fetch): Promise<{ entries: CatalogEntry[]; failures: CatalogFailure[] }> {
  const entries: CatalogEntry[] = []
  const failures: CatalogFailure[] = []
  const seen = new Set<string>()
  const providers = guardProviders(db).filter((item) => item.enabled)
  const results = await Promise.allSettled(providers.map((provider) => providerCatalog(provider, providerFetcher(db, provider, fetcher))))
  results.forEach((result, index) => {
    const provider = providers[index]
    if (!provider) return
    if (result.status === "rejected") {
      failures.push({ provider: provider.name, providerId: provider.id, platform: isPlatformProvider(db, provider), message: failureMessage(db, provider, result.reason) })
      return
    }
    for (const entry of result.value) {
      if (seen.has(entry.id) || !planAllows(db, entry)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
  })
  return { entries, failures }
}

export function failureMessage(db: Db, provider: Provider, error: unknown) {
  if (error instanceof EgressError) {
    logEgressRefusal(db, error, { providerId: provider.id, during: "model discovery" })
    return REFUSED_ADDRESS
  }
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
  return timedOut ? `${provider.name} took too long to list its models` : error instanceof Error ? error.message : String(error)
}

export async function route(db: Db, model: string, fetcher: typeof fetch): Promise<CatalogEntry> {
  const { entries } = await catalog(db, fetcher)
  const entry = entries.find((item) => item.id === model)
  if (entry) return entry
  for (const provider of guardProviders(db).filter((item) => item.enabled && item.prefix && !item.models.length)) {
    const upstream = model.startsWith(`${provider.prefix}/`) ? model.slice(`${provider.prefix}/`.length) : ""
    const entry = { ...entryOf(provider, upstream), id: model }
    if (upstream && planAllows(db, entry)) return entry
  }
  throw new ProviderError(404, `No model provider offers ${model}`)
}

export function visibleFailures(failures: CatalogFailure[]) {
  return { failures: failures.filter((failure) => !failure.platform), notice: failures.some((failure) => failure.platform) ? MODELS_UNAVAILABLE : null }
}

export function shownProviderName(db: Db, provider: Provider) {
  return isPlatformProvider(db, provider) ? "seyali" : provider.name
}
