import type { Context } from "hono"
import { Hono } from "hono"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { consultDlp, inspectionOf } from "./dlp.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { newId } from "./ids.ts"
import { effectiveModelAccess, resolveEffort } from "./policy.ts"
import { budgetStates, recordUsage, type UsageRecord } from "./spend.ts"
import { storeTranscript } from "./compliance.ts"
import { ipAllowed, readSettings, type Settings } from "./settings.ts"
import { clientIp, type NodeBindings } from "./http.ts"

const MAX_BODY_BYTES = 32 * 1024 * 1024

type Json = Record<string, unknown>

export interface GuardOptions {
  fetcher?: typeof fetch
}

/**
 * Atlas Guard: the OpenAI-compatible endpoint every Atlas client calls (`PARAFRAMES_MODEL_BASE_URL`). It
 * authenticates the member's own key, applies network, model, effort, budget, and data protection policy, then
 * forwards to the upstream (the Den AI Gateway or a self-hosted server) and records usage and the transcript.
 */
export function guardRoutes(db: Db, options: GuardOptions = {}) {
  const fetcher = options.fetcher ?? fetch
  const app = new Hono<GuardEnv>()

  app.use("*", async (c, next) => {
    const secret = bearer(c)
    const auth = secret ? authenticate(db, secret, ["personal", "session"]) : undefined
    if (!auth) return error(c, 401, "invalid_api_key", "Sign in again: this Atlas key is missing, expired, or revoked")
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) {
      audit(db, { actor: auth.member.email, action: "guard.network_blocked", detail: { ip }, ip })
      record(db, auth, "", c, 403, "blocked_network")
      return error(c, 403, "network_blocked", `Requests from ${ip} are not allowed by your organization`)
    }
    if (!settings.upstream.baseURL) return error(c, 503, "not_configured", "No model endpoint is configured in the Atlas Admin Console")
    c.set("auth", auth)
    c.set("settings", settings)
    await next()
  })

  app.get("/models", async (c) => {
    const auth = c.get("auth")
    const settings = c.get("settings")
    const upstream = await fetcher(`${base(settings)}/models`, { headers: upstreamHeaders(settings) })
    if (!upstream.ok) return passError(upstream)
    const body = (await upstream.json()) as { data?: Json[] }
    const access = effectiveModelAccess(db, auth.member)
    const data = (body.data ?? []).filter((model) => access.allowed(String(model.id)).ok)
    return c.json({ object: "list", data })
  })

  app.post("/chat/completions", async (c) => {
    const auth = c.get("auth")
    const settings = c.get("settings")
    const length = Number(c.req.header("content-length") ?? 0)
    if (length > MAX_BODY_BYTES) return error(c, 413, "too_large", "The request is too large")
    let body: Json
    try {
      body = (await c.req.json()) as Json
    } catch {
      return error(c, 400, "invalid_json", "The request body is not JSON")
    }

    const access = effectiveModelAccess(db, auth.member)
    if (typeof body.model !== "string" || body.model === "" || body.model === "default") {
      if (!access.defaultModel) return error(c, 400, "no_model", "Name a model; your organization has no default model")
      body.model = access.defaultModel
    }
    const model = body.model as string
    const allowed = access.allowed(model)
    if (!allowed.ok) {
      record(db, auth, model, c, 403, "blocked_policy")
      return error(c, 403, "model_not_allowed", allowed.reason)
    }
    const effort = resolveEffort(typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined, access)
    if (effort) body.reasoning_effort = effort

    const budgets = budgetStates(db, auth.member)
    const hard = budgets.find((state) => state.exceeded && state.budget.mode === "hard")
    if (hard) {
      record(db, auth, model, c, 429, "blocked_budget")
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
      record(db, auth, model, c, 403, "blocked_dlp")
      return error(c, 403, "blocked_by_dlp", dlp.reason)
    }
    if (dlp.action === "redact") {
      body.messages = dlp.messages
      verdict = "redacted_dlp"
      audit(db, { actor: auth.member.email, action: "guard.dlp_redacted", target: model, detail: { requestId, reason: dlp.reason } })
    }

    const stream = body.stream === true
    if (stream) body.stream_options = { ...((body.stream_options as Json | undefined) ?? {}), include_usage: true }
    const upstream = await fetcher(`${base(settings)}/chat/completions`, {
      method: "POST",
      headers: { ...upstreamHeaders(settings), "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const headers = new Headers({ "x-atlas-request-id": requestId })
    if (soft.length) headers.set("x-atlas-budget-warning", soft.map((state) => `${state.budget.scope_type}:${state.budget.period}`).join(","))
    if (!upstream.ok) {
      record(db, auth, model, c, upstream.status, "upstream_error")
      return passError(upstream)
    }

    const finish = (usage: { input: number; output: number }, text: string) => {
      const { id } = recordUsage(db, { member: auth.member, model, client: client(c), inputTokens: usage.input, outputTokens: usage.output, status: 200, verdict })
      storeTranscript(db, { usageId: id, member: auth.member, model, request: body, response: text })
    }

    if (!stream) {
      const reply = (await upstream.json()) as Json
      finish(usageOf(reply), replyText(reply))
      headers.set("content-type", "application/json")
      return new Response(JSON.stringify(reply), { status: 200, headers })
    }

    headers.set("content-type", upstream.headers.get("content-type") ?? "text/event-stream")
    headers.set("cache-control", "no-cache")
    const collector = sseCollector(finish)
    return new Response(upstream.body?.pipeThrough(collector) ?? null, { status: 200, headers })
  })

  app.all("*", (c) => error(c, 404, "not_found", `${c.req.method} ${c.req.path} is not available through Atlas Guard`))
  return app
}

type GuardEnv = { Bindings: NodeBindings; Variables: { auth: Authenticated; settings: Settings } }

const PERIOD = { day: "daily", week: "weekly", month: "monthly" } as const

function bearer(c: Context) {
  const header = c.req.header("authorization")
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim()
  return c.req.header("x-api-key")?.trim()
}

function base(settings: Settings) {
  return (settings.upstream.baseURL as string).replace(/\/+$/, "")
}

function upstreamHeaders(settings: Settings): Record<string, string> {
  return settings.upstream.apiKey ? { authorization: `Bearer ${settings.upstream.apiKey}` } : {}
}

function client(c: Context) {
  const named = c.req.header("x-atlas-client")?.slice(0, 40)
  if (named) return named
  return c.req.header("user-agent")?.toLowerCase().startsWith("atlas/") ? "atlas" : "other"
}

function record(db: Db, auth: Authenticated, model: string, c: Context, status: number, verdict: UsageRecord["verdict"]) {
  recordUsage(db, { member: auth.member, model: model || "(none)", client: client(c), inputTokens: 0, outputTokens: 0, status, verdict })
}

function describeBudget(db: Db, budget: { scope_type: string; scope_id: string }) {
  if (budget.scope_type === "org") return "organization's"
  if (budget.scope_type === "tier") return `${budget.scope_id} seat`
  if (budget.scope_type === "group") {
    const group = db.prepare("SELECT name FROM groups WHERE id = ?").get(budget.scope_id) as { name: string } | undefined
    return `${group?.name ?? "group"} group`
  }
  return "personal"
}

function error(c: Context, status: 400 | 401 | 403 | 404 | 413 | 429 | 503, code: string, message: string) {
  return c.json({ error: { message, type: "atlas_guard", code } }, status)
}

async function passError(upstream: Response) {
  const text = await upstream.text()
  return new Response(text, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } })
}

function usageOf(reply: Json) {
  const usage = (reply.usage ?? {}) as Json
  return { input: Number(usage.prompt_tokens ?? 0), output: Number(usage.completion_tokens ?? 0) }
}

function replyText(reply: Json) {
  const choices = Array.isArray(reply.choices) ? (reply.choices as Json[]) : []
  return choices
    .map((choice) => {
      const message = (choice.message ?? {}) as Json
      const calls = Array.isArray(message.tool_calls) ? `\n${JSON.stringify(message.tool_calls)}` : ""
      return `${typeof message.content === "string" ? message.content : ""}${calls}`
    })
    .join("\n")
}

/** Passes the event stream through unchanged while collecting the reply text, tool calls, and token usage. */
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
      chunk = JSON.parse(data) as Json
    } catch {
      return
    }
    if (chunk.usage) {
      const next = usageOf(chunk)
      usage.input = next.input || usage.input
      usage.output = next.output || usage.output
    }
    for (const choice of Array.isArray(chunk.choices) ? (chunk.choices as Json[]) : []) {
      const delta = (choice.delta ?? {}) as Json
      if (typeof delta.content === "string") text += delta.content
      for (const call of Array.isArray(delta.tool_calls) ? (delta.tool_calls as Json[]) : []) {
        const index = Number(call.index ?? 0)
        const fn = (call.function ?? {}) as Json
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
