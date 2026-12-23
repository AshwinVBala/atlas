import type { Context } from "hono"
import { Hono } from "hono"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { consultDlp, inspectionOf } from "./dlp.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { newId } from "./ids.ts"
import { effectiveModelAccess, resolveEffort } from "./policy.ts"
import { budgetStates, describeBudget, recordUsage, type UsageRecord } from "./spend.ts"
import { storeTranscript } from "./compliance.ts"
import { ipAllowed, readSettings, type Settings } from "./settings.ts"
import { catalog, guardProviders, inputModalities, ProviderError, providerHeaders, publishedLimits, route, upstreamRequest, type UpstreamRequest } from "./providers.ts"
import { chatErrorBody, chatStreamFromResponses, fromResponsesResponse, ResponsesTranslationError } from "./openai-responses.ts"
import { isRecord, parseJson, record, records, text, type Json } from "./json.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { formatBytes } from "./media-placeholders.ts"
import { noteGrantUse } from "./cyber-grants.ts"
import { COMMIT_AFTER_MS, keepResponseAlive, KEEPALIVE_EVERY_MS } from "./keepalive.ts"

const MAX_BODY_BYTES = 32 * 1024 * 1024
const TOO_LARGE = `The request is larger than the ${formatBytes(MAX_BODY_BYTES)} Seyali Guard accepts. Send fewer or smaller images or files, or start a new session.`

export interface GuardOptions {
  fetcher?: typeof fetch
  keepaliveMs?: number
  commitAfterMs?: number
}

export function guardRoutes(db: Db, options: GuardOptions = {}) {
  const fetcher = options.fetcher ?? fetch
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
    if (!entries.length && failures.length) return error(c, 502, "providers_unavailable", failures.map((failure) => failure.message).join("; "))
    const access = effectiveModelAccess(db, auth.member)
    const data = entries
      .filter((entry) => access.allowed(entry.id).ok)
      .map((entry) => ({ id: entry.id, object: "model", owned_by: entry.provider.name, input_modalities: inputModalities(entry), ...publishedLimits(entry) }))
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
    const stream = body.stream === true
    if (stream) body.stream_options = { ...record(body.stream_options), include_usage: true }
    let request: UpstreamRequest
    try {
      request = upstreamRequest(target.provider, body, target.upstream)
    } catch (failure) {
      if (!(failure instanceof ResponsesTranslationError)) throw failure
      recordRefusal(db, auth, model, c, 400, "upstream_error")
      return error(c, 400, "unsupported_request", failure.message)
    }
    const unreachable = (failure: unknown) => {
      recordRefusal(db, auth, model, c, 502, "upstream_error")
      return error(c, 502, "provider_unavailable", failure instanceof Error ? failure.message : `${target.provider.name} could not be reached`)
    }
    const handle = async (upstream: Response): Promise<Response> => {
      const headers = new Headers({ "x-seyali-request-id": requestId })
      if (soft.length) headers.set("x-seyali-budget-warning", soft.map((state) => `${state.budget.scope_type}:${state.budget.period}`).join(","))
      if (!upstream.ok) {
        recordRefusal(db, auth, model, c, upstream.status, "upstream_error")
        return passError(upstream, request.api)
      }

      const finish = (usage: { input: number; output: number }, text: string) => {
        const { id } = recordUsage(db, { member: auth.member, model, client: client(c), inputTokens: usage.input, outputTokens: usage.output, status: 200, verdict })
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
          recordRefusal(db, auth, model, c, 502, "upstream_error")
          return error(c, 502, "bad_upstream_reply", "The model endpoint sent a reply that is not JSON")
        }
        if (request.api === "responses") {
          const translated = fromResponsesResponse(reply, target.upstream)
          if (!translated.ok) {
            recordRefusal(db, auth, model, c, 502, "upstream_error")
            return error(c, 502, "bad_upstream_reply", translated.message)
          }
          reply = translated.completion
        }
        finish(usageOf(reply), replyText(reply))
        headers.set("content-type", "application/json")
        return new Response(JSON.stringify(reply), { status: 200, headers })
      }

      headers.set("cache-control", "no-cache")
      const collector = sseCollector(finish)
      if (request.api === "responses") {
        headers.set("content-type", "text/event-stream")
        const chunks = upstream.body?.pipeThrough(chatStreamFromResponses({ model: target.upstream, includeUsage: true })).pipeThrough(collector)
        return new Response(chunks ?? null, { status: 200, headers })
      }
      headers.set("content-type", upstream.headers.get("content-type") ?? "text/event-stream")
      return new Response(upstream.body?.pipeThrough(collector) ?? null, { status: 200, headers })
    }
    const headers = new Headers({ "x-seyali-request-id": requestId })
    const pending = (async () => {
      const providerAuth = await providerHeaders(target.provider, fetcher)
      return fetcher(request.url, { method: "POST", headers: { ...providerAuth, "content-type": "application/json" }, body: JSON.stringify(request.body) })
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

function error(c: Context, status: 400 | 401 | 403 | 404 | 413 | 429 | 502 | 503, code: string, message: string) {
  return c.json({ error: { message, type: "seyali_guard", code } }, status)
}

async function passError(upstream: Response, api: UpstreamRequest["api"]) {
  const text = await upstream.text()
  if (api === "responses") return new Response(chatErrorBody(upstream.status, text), { status: upstream.status, headers: { "content-type": "application/json" } })
  return new Response(text, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } })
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
