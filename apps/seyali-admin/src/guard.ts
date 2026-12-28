import type { Context } from "hono"
import { Hono } from "hono"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { consultDlp, inspectionOf } from "./dlp.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { newId } from "./ids.ts"
import { effectiveModelAccess, effectiveRetention, resolveEffort } from "./policy.ts"
import { budgetStates, describeBudget, recordUsage, type UsageRecord } from "./spend.ts"
import { storeTranscript } from "./compliance.ts"
import { ipAllowed, readSettings, type Settings } from "./settings.ts"
import { catalog, creditPrice, guardProviders, inputModalities, isPlatformProvider, logEgressRefusal, ProviderError, providerFetcher, providerHeaders, publishedLimits, route, shownProviderName, upstreamRequest, visibleFailures, type CatalogEntry, type UpstreamRequest } from "./providers.ts"
import { isOpenAIURL, publishedRetention } from "./provider-retention.ts"
import { entryVerdict, usableEntries } from "./model-gate.ts"
import { admit, creditsFor, creditsLeft, rateLimit, release, resetAt, settle, type Refusal } from "./credits.ts"
import { EgressError, REFUSED_ADDRESS } from "./egress.ts"
import { failureDetail, plainErrorBody, plainStream, plainUpstreamMessage, scrubbed, upstreamDetail } from "./upstream-errors.ts"
import { tenantOf } from "./tenant.ts"
import { chatErrorBody, chatStreamFromResponses, fromResponsesResponse, ResponsesTranslationError } from "./openai-responses.ts"
import { isRecord, parseJson, record, records, text, type Json } from "./json.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { formatBytes } from "./media-placeholders.ts"
import { noteGrantUse } from "./cyber-grants.ts"
import { COMMIT_AFTER_MS, keepResponseAlive, KEEPALIVE_EVERY_MS } from "./keepalive.ts"
import { cacheKeyHasher, memberNames, PRIVACY_FAILED, PRIVACY_TIMEOUT_MS, PrivacyCheckError, privacyLog, privacyPlan, protectRequest, redactionHeader, REDACTIONS_HEADER, restoreReply, restoringStream, workerDetector, type Detector, type Tally, type Vault } from "./privacy.ts"

const MAX_BODY_BYTES = 32 * 1024 * 1024
const TOO_LARGE = `The request is larger than the ${formatBytes(MAX_BODY_BYTES)} Seyali Guard accepts. Send fewer or smaller images or files, or start a new session.`

export interface GuardOptions {
  fetcher?: typeof fetch
  keepaliveMs?: number
  commitAfterMs?: number
  privacy?: { detector?: Detector; timeoutMs?: number }
}

export function guardRoutes(db: Db, options: GuardOptions = {}) {
  const fetcher = options.fetcher ?? fetch
  const detector = options.privacy?.detector ?? workerDetector
  const privacyTimeoutMs = options.privacy?.timeoutMs ?? PRIVACY_TIMEOUT_MS
  const app = new Hono<GuardEnv>()

  app.use("*", async (c, next) => {
    const secret = bearer(c)
    const auth = secret ? authenticate(db, secret, ["personal", "session"]) : undefined
    if (!auth) return error(c, 401, "invalid_api_key", "Sign in again: this Seyali key is missing, expired, or revoked")
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) {
      audit(db, { actor: auth.member.email, action: "guard.network_blocked", detail: { ip }, ip })
      recordRefusal(db, auth, "", c, 403, "blocked_network")
      return error(c, 403, "network_blocked", `Requests from ${ip} are not allowed by your organization`)
    }
    if (!guardProviders(db).some((provider) => provider.enabled)) return error(c, 503, "not_configured", "No model provider is configured in the Seyali Admin Console")
    c.set("auth", auth)
    c.set("settings", settings)
    c.set("ip", ip)
    await next()
  })

  app.get("/models", async (c) => {
    const auth = c.get("auth")
    const { entries, failures } = await catalog(db, fetcher)
    if (!entries.length && failures.length) {
      const visible = visibleFailures(failures)
      return error(c, 502, "providers_unavailable", [...visible.failures.map((failure) => failure.message), ...(visible.notice ? [visible.notice] : [])].join("; "))
    }
    const data = usableEntries(db, auth.member, entries).map((entry) => ({
      id: entry.id,
      object: "model",
      owned_by: shownProviderName(db, entry.provider),
      input_modalities: inputModalities(entry),
      ...publishedLimits(entry),
      retention: publishedRetention(entry.provider.retention),
    }))
    return c.json({ object: "list", data })
  })

  app.post("/chat/completions", async (c) => {
    const auth = c.get("auth")
    const settings = c.get("settings")
    const length = Number(c.req.header("content-length") ?? 0)
    if (length > MAX_BODY_BYTES) return error(c, 413, "too_large", TOO_LARGE)
    const raw = await readLimited(c.req.raw.body, MAX_BODY_BYTES)
    if (raw === undefined) return error(c, 413, "too_large", TOO_LARGE)
    let body: Json
    try {
      const parsed: unknown = parseJson(raw)
      if (!isRecord(parsed)) return error(c, 400, "invalid_json", "The request body must be a JSON object")
      body = parsed
    } catch {
      return error(c, 400, "invalid_json", "The request body is not JSON")
    }

    const access = effectiveModelAccess(db, auth.member)
    let model = text(body.model) ?? ""
    if (model === "" || model === "default") {
      if (!access.defaultModel) return error(c, 400, "no_model", "Name a model; your organization has no default model")
      model = access.defaultModel
    }
    body.model = model
    const allowed = access.allowed(model)
    if (!allowed.ok) {
      recordRefusal(db, auth, model, c, 403, "blocked_policy")
      return error(c, 403, allowed.code ?? "model_not_allowed", allowed.reason)
    }
    if (allowed.grantId) noteGrantUse(db, allowed.grantId, c.get("ip"))
    const effort = resolveEffort(typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined, access)
    if (effort) body.reasoning_effort = effort

    const budgets = budgetStates(db, auth.member)
    const hard = budgets.find((state) => state.exceeded && state.budget.mode === "hard")
    if (hard) {
      recordRefusal(db, auth, model, c, 429, "blocked_budget")
      return error(c, 429, "budget_exceeded", `The ${describeBudget(db, hard.budget)} ${PERIOD[hard.budget.period]} budget of $${hard.budget.limit_usd} is used up`)
    }
    const soft = budgets.filter((state) => state.exceeded && state.budget.mode === "soft")
    const metered = rateLimit(db, auth.member)
    if (!metered.ok) return refuse(c, db, auth, model, metered)
    const left = creditsLeft(db)
    if (!left.ok) return refuse(c, db, auth, model, left)

    const requestId = newId("req")
    const dlp = await consultDlp(
      settings.dlp,
      inspectionOf(body, { requestId, member: { id: auth.member.id, email: auth.member.email } }, settings.dlp.inspect),
      fetcher,
    )
    let verdict: UsageRecord["verdict"] = "allowed"
    if (dlp.action === "block") {
      audit(db, { actor: auth.member.email, action: "guard.dlp_blocked", target: model, detail: { requestId, reason: dlp.reason } })
      recordRefusal(db, auth, model, c, 403, "blocked_dlp")
      return error(c, 403, "blocked_by_dlp", dlp.reason)
    }
    if (dlp.action === "redact") {
      body.messages = dlp.messages
      verdict = "redacted_dlp"
      audit(db, { actor: auth.member.email, action: "guard.dlp_redacted", target: model, detail: { requestId, reason: dlp.reason } })
    }

    let target
    try {
      target = await route(db, model, fetcher)
    } catch (failure) {
      if (!(failure instanceof ProviderError)) throw failure
      recordRefusal(db, auth, model, c, failure.status, "upstream_error")
      return error(c, failure.status, failure.status === 404 ? "model_not_found" : "provider_unavailable", failure.message)
    }
    const standing = effectiveRetention(db, auth.member).modelsKeepNothing
    const gate = entryVerdict(db, target, standing)
    if (!gate.ok) {
      recordRefusal(db, auth, model, c, 403, "blocked_policy")
      return error(c, 403, gate.code, gate.reason)
    }
    const platformTarget = isPlatformProvider(db, target.provider)
    if (platformTarget) attributeRequest(db, auth, target, body)
    const price = creditPrice(target) ?? { input: 0, output: 0 }
    const admission = admit(db, auth.member, model, creditsFor(price, estimateInput(raw, target), estimateOutput(body, target)))
    if (!admission.ok) return refuse(c, db, auth, model, admission)
    const holdId = admission.holdId
    const stream = body.stream === true
    if (stream) body.stream_options = { ...record(body.stream_options), include_usage: true }
    const ids: Record<string, string> = { "x-seyali-request-id": requestId }
    const plan = privacyPlan(db, target.provider, settings)
    let outgoing = body
    let vault: Vault | undefined
    const tally: Tally = { unmatched: 0 }
    if (plan) {
      try {
        outgoing = structuredClone(body)
        const shielded = await protectRequest(outgoing, { personal: plan.personal, names: plan.personal ? memberNames(db) : [], detector, timeoutMs: privacyTimeoutMs, cacheKey: cacheKeyHasher(db) })
        vault = shielded.vault
        ids[REDACTIONS_HEADER] = redactionHeader(shielded.counts)
      } catch (failure) {
        release(db, holdId)
        recordRefusal(db, auth, model, c, 503, "blocked_privacy")
        privacyLog(db, "guard.privacy_check_failed", { requestId, model, reason: failure instanceof PrivacyCheckError ? failure.message : "unexpected error" })
        return error(c, 503, "privacy_check_failed", PRIVACY_FAILED, ids)
      }
    }
    let request: UpstreamRequest
    try {
      request = upstreamRequest(target.provider, outgoing, target.upstream)
    } catch (failure) {
      release(db, holdId)
      if (!(failure instanceof ResponsesTranslationError)) throw failure
      recordRefusal(db, auth, model, c, 400, "upstream_error")
      return error(c, 400, "unsupported_request", failure.message)
    }
    const send = providerFetcher(db, target.provider, fetcher)
    const zeroDataRetention = effectiveRetention(db, auth.member).zeroDataRetention
    const report = (detail: Record<string, unknown>) =>
      tenantOf(db)?.staffLog("guard.upstream_failed", { requestId, model, providerId: target.provider.id, ...detail })
    const unreachable = (failure: unknown) => {
      release(db, holdId)
      recordRefusal(db, auth, model, c, 502, "upstream_error")
      const headers = { ...ids }
      if (failure instanceof EgressError) {
        logEgressRefusal(db, failure, { requestId, model, providerId: target.provider.id })
        return error(c, 502, "provider_unavailable", REFUSED_ADDRESS, headers)
      }
      if (platformTarget) {
        report(failureDetail(failure, zeroDataRetention))
        return error(c, 502, "provider_unavailable", plainUpstreamMessage(model, 502), headers)
      }
      return error(c, 502, "provider_unavailable", failure instanceof Error ? failure.message : `${target.provider.name} could not be reached`, headers)
    }
    const handle = async (upstream: Response): Promise<Response> => {
      const headers = new Headers(ids)
      if (soft.length) headers.set("x-seyali-budget-warning", soft.map((state) => `${state.budget.scope_type}:${state.budget.period}`).join(","))
      if (admission.percent !== null) {
        headers.set("x-seyali-credits-warning", String(admission.percent))
        headers.set("x-seyali-credits-reset", new Date(resetAt()).toISOString())
      }
      if (!upstream.ok) {
        release(db, holdId)
        recordRefusal(db, auth, model, c, upstream.status, "upstream_error")
        if (!platformTarget) return passError(upstream, request.api, headers)
        report(upstreamDetail(upstream.status, await upstream.text(), zeroDataRetention))
        headers.set("content-type", "application/json")
        return new Response(plainErrorBody(model, upstream.status), { status: upstream.status, headers })
      }

      const finish = (usage: { input: number; output: number }, text: string) => {
        if (tally.unmatched) privacyLog(db, "guard.privacy_unmatched", { requestId, model, count: tally.unmatched })
        const { id } = recordUsage(db, { member: auth.member, model, client: client(c), inputTokens: usage.input, outputTokens: usage.output, status: 200, verdict })
        settle(db, holdId, { member: auth.member, model, price, inputTokens: usage.input, outputTokens: usage.output, usageId: id })
        storeTranscript(db, { usageId: id, member: auth.member, model, request: body, response: text })
      }

      const streamed = upstream.headers.get("content-type")?.includes("text/event-stream") ?? stream
      if (!streamed) {
        let reply: Json
        try {
          const parsed: unknown = await upstream.json()
          if (!isRecord(parsed)) throw new TypeError("not an object")
          reply = parsed
        } catch {
          release(db, holdId)
          recordRefusal(db, auth, model, c, 502, "upstream_error")
          if (platformTarget) report({ status: 502, message: "The reply was not JSON" })
          return error(c, 502, "bad_upstream_reply", platformTarget ? plainUpstreamMessage(model, 502) : "The model endpoint sent a reply that is not JSON", ids)
        }
        if (request.api === "responses") {
          const translated = fromResponsesResponse(reply, target.upstream)
          if (!translated.ok) {
            release(db, holdId)
            recordRefusal(db, auth, model, c, 502, "upstream_error")
            if (platformTarget) report({ status: 502, message: zeroDataRetention ? null : scrubbed(translated.message) })
            return error(c, 502, "bad_upstream_reply", platformTarget ? plainUpstreamMessage(model, 502) : translated.message, ids)
          }
          reply = translated.completion
        }
        if (vault) {
          try {
            restoreReply(reply, vault, tally)
          } catch {
            release(db, holdId)
            recordRefusal(db, auth, model, c, 502, "upstream_error")
            privacyLog(db, "guard.privacy_restore_failed", { requestId, model })
            return error(c, 502, "bad_upstream_reply", plainUpstreamMessage(model, 502), ids)
          }
        }
        finish(usageOf(reply), replyText(reply))
        headers.set("content-type", "application/json")
        return new Response(JSON.stringify(reply), { status: 200, headers })
      }

      headers.set("cache-control", "no-cache")
      const collector = sseCollector(finish)
      const translated = request.api === "responses" ? upstream.body?.pipeThrough(chatStreamFromResponses({ model: target.upstream, includeUsage: true })) : upstream.body
      const plain = translated && platformTarget ? plainStream(translated, model, report, zeroDataRetention) : translated
      const events = plain && vault ? plain.pipeThrough(restoringStream(vault, tally, () => `data: ${plainErrorBody(model, 502)}\n\ndata: [DONE]\n\n`)) : plain
      headers.set("content-type", request.api === "responses" ? "text/event-stream" : (upstream.headers.get("content-type") ?? "text/event-stream"))
      return new Response(events?.pipeThrough(collector) ?? null, { status: 200, headers })
    }
    const headers = new Headers(ids)
    const pending = (async () => {
      const providerAuth = await providerHeaders(target.provider, send)
      return send(request.url, { method: "POST", headers: { ...providerAuth, "content-type": "application/json" }, body: JSON.stringify(request.body) })
    })().then(handle, unreachable)
    if (!c.env?.keepalive) return pending
    return keepResponseAlive(pending, stream, headers, { everyMs: options.keepaliveMs ?? KEEPALIVE_EVERY_MS, commitAfterMs: options.commitAfterMs ?? COMMIT_AFTER_MS })
  })

  app.all("*", (c) => error(c, 404, "not_found", `${c.req.method} ${c.req.path} is not available through Seyali Guard`))
  return app
}

type GuardEnv = { Bindings: NodeBindings; Variables: { auth: Authenticated; settings: Settings; ip: string } }

const PERIOD = { day: "daily", week: "weekly", month: "monthly" } as const

async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number) {
  if (!stream) return ""
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

function bearer(c: Context) {
  const header = c.req.header("authorization")
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim()
  return c.req.header("x-api-key")?.trim()
}

function client(c: Context) {
  const named = c.req.header("x-seyali-client")?.slice(0, 40)
  if (named) return named
  return c.req.header("user-agent")?.toLowerCase().startsWith("seyali/") ? "seyali" : "other"
}

function recordRefusal(db: Db, auth: Authenticated, model: string, c: Context, status: number, verdict: UsageRecord["verdict"]) {
  recordUsage(db, { member: auth.member, model: model || "(none)", client: client(c), inputTokens: 0, outputTokens: 0, status, verdict })
}

function refuse(c: Context, db: Db, auth: Authenticated, model: string, refusal: Refusal) {
  recordRefusal(db, auth, model, c, refusal.status, "blocked_budget")
  return error(c, refusal.status, refusal.code, refusal.message, refusal.retryAfter === undefined ? {} : { "retry-after": String(refusal.retryAfter) })
}

export const SAFETY_ID_FIELD = z.enum(["safety_identifier", "user"]).catch("safety_identifier").parse(process.env.SEYALI_SAFETY_ID_FIELD?.trim() || "safety_identifier")
const CLIENT_IDENTIFIERS = ["user", "safety_identifier"] as const
const PLATFORM_ONLY_FIELDS = ["service_tier"] as const

function attributeRequest(db: Db, auth: Authenticated, target: CatalogEntry, body: Json) {
  for (const field of CLIENT_IDENTIFIERS) delete body[field]
  for (const field of PLATFORM_ONLY_FIELDS) delete body[field]
  if (target.provider.kind !== "openai" || !isOpenAIURL(target.provider.baseURL)) return
  const id = tenantOf(db)?.safetyIdentifier(auth.member.id)
  if (id) body[SAFETY_ID_FIELD] = id
}

const DEFAULT_OUTPUT_ESTIMATE = 4_096

function estimateInput(raw: string, target: CatalogEntry) {
  const tokens = Math.ceil(Buffer.byteLength(raw) / 4)
  return target.limits.context === null ? tokens : Math.min(tokens, target.limits.context)
}

function estimateOutput(body: Json, target: CatalogEntry) {
  const asked = [body.max_tokens, body.max_completion_tokens].flatMap((value) => (typeof value === "number" && value > 0 ? [value] : []))
  return Math.min(target.limits.output ?? DEFAULT_OUTPUT_ESTIMATE, ...asked)
}

function error(c: Context, status: 400 | 401 | 402 | 403 | 404 | 413 | 429 | 502 | 503, code: string, message: string, headers: Record<string, string> = {}) {
  return c.json({ error: { message, type: "seyali_guard", code } }, status, headers)
}

async function passError(upstream: Response, api: UpstreamRequest["api"], headers: Headers) {
  const text = await upstream.text()
  if (api === "responses") {
    headers.set("content-type", "application/json")
    return new Response(chatErrorBody(upstream.status, text), { status: upstream.status, headers })
  }
  headers.set("content-type", upstream.headers.get("content-type") ?? "application/json")
  return new Response(text, { status: upstream.status, headers })
}

function usageOf(reply: Json) {
  const usage = record(reply.usage)
  return { input: Number(usage.prompt_tokens ?? 0), output: Number(usage.completion_tokens ?? 0) }
}

function replyText(reply: Json) {
  const choices = records(reply.choices)
  return choices
    .map((choice) => {
      const message = record(choice.message)
      const calls = Array.isArray(message.tool_calls) ? `\n${JSON.stringify(message.tool_calls)}` : ""
      return `${typeof message.content === "string" ? message.content : ""}${calls}`
    })
    .join("\n")
}

export function sseCollector(finish: (usage: { input: number; output: number }, text: string) => void) {
  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  const toolCalls = new Map<number, { name: string; arguments: string }>()
  const usage = { input: 0, output: 0 }
  const consume = (line: string) => {
    if (!line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") return
    let chunk: Json
    try {
      chunk = record(parseJson(data))
    } catch {
      return
    }
    if (chunk.usage) {
      const next = usageOf(chunk)
      usage.input = next.input || usage.input
      usage.output = next.output || usage.output
    }
    for (const choice of records(chunk.choices)) {
      const delta = record(choice.delta)
      if (typeof delta.content === "string") text += delta.content
      for (const call of records(delta.tool_calls)) {
        const index = Number(call.index ?? 0)
        const fn = record(call.function)
        const entry = toolCalls.get(index) ?? { name: "", arguments: "" }
        if (typeof fn.name === "string") entry.name += fn.name
        if (typeof fn.arguments === "string") entry.arguments += fn.arguments
        toolCalls.set(index, entry)
      }
    }
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      controller.enqueue(bytes)
      buffer += decoder.decode(bytes, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) consume(line)
    },
    flush() {
      if (buffer) consume(buffer)
      const calls = toolCalls.size ? `\n${JSON.stringify([...toolCalls.values()])}` : ""
      finish(usage, text + calls)
    },
  })
}
