import { createApp } from "../src/app.ts"
import { isRecord, record } from "../src/json.ts"
import { openDb } from "../src/db.ts"
import { createMember, issueKey, type Member } from "../src/identity.ts"
import { createProvider } from "../src/providers.ts"
import type { ApnsRequest, ApnsResponse, ApnsTransport } from "../src/push.ts"
import type { HandoffOptions } from "../src/handoff.ts"
import type { GuardOptions } from "../src/guard.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { updateSettings } from "../src/settings.ts"

export const UPSTREAM = "http://upstream.test/v1"
export const DLP = "http://dlp.test/inspect"
export const SIEM = "http://siem.test/ingest"

export interface Call {
  url: string
  headers: Record<string, string>
  body: unknown
}

export type Respond = (url: string, init: RequestInit, body: unknown) => Response | Promise<Response> | undefined

export function fakeNetwork() {
  const calls: Call[] = []
  const handlers: Respond[] = []
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    const text = typeof init.body === "string" ? init.body : ""
    let body: unknown = text
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      body = text
    }
    calls.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body })
    for (const handler of handlers) {
      const response = await handler(url, init, body)
      if (response) return response
    }
    if (url === `${UPSTREAM}/models`)
      return Response.json({ object: "list", data: ["qwen-coder", "gpt-5", "claude-opus"].map((id) => ({ id, object: "model" })) })
    if (url === `${UPSTREAM}/chat/completions`) {
      const request = record(body)
      if (request.stream === true) {
        const chunks = [
          { choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }] },
          { choices: [{ index: 0, delta: { content: "world" } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "read", arguments: '{"path":' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] },
          { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } },
        ]
        const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({
        id: "c1",
        model: request.model,
        choices: [{ index: 0, message: { role: "assistant", content: `reply from ${request.model}` } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      })
    }
    return new Response("not found", { status: 404 })
  }
  return { calls, handlers, fetcher, upstreamCalls: () => calls.filter((call) => call.url.startsWith(UPSTREAM)) }
}

export type SetupOptions = { handoff?: HandoffOptions; guard?: GuardOptions }

export function setup(options: SetupOptions = {}) {
  const db = openDb(":memory:")
  updateSettings(db, { domains: ["paraframes.org"] })
  createProvider(db, { name: "Upstream", kind: "openai", baseURL: UPSTREAM, apiKey: "upstream-secret", retention: { kind: "none" } })
  const owner = createMember(db, { email: "owner@paraframes.org", role: "owner" }, [])
  const ownerKey = issueKey(db, { memberId: owner.id, kind: "admin", name: "test" }).secret
  const network = fakeNetwork()
  const clock = { offset: 0, now: () => Date.now() + clock.offset }
  const pushed: ApnsRequest[] = []
  const apnsReplies = new Map<string, ApnsResponse>()
  const transport: ApnsTransport = async (request) => {
    pushed.push(request)
    return apnsReplies.get(request.path.split("/").at(-1) ?? "") ?? { status: 200, reason: null }
  }
  const services = createServices(db, { now: clock.now, push: { transport, now: clock.now, onError: () => {} }, ...(options.handoff ? { handoff: options.handoff } : {}) })
  const app = createApp(db, { fetcher: network.fetcher, services, ...options.guard })
  const env = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } })

  const admin = async (method: string, path: string, body?: unknown, key = ownerKey, ip = "10.0.0.1") =>
    app.request(
      `/api/v1${path}`,
      { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env(ip),
    )

  const member = (email: string, extra: { role?: "admin" | "member"; seatTier?: "standard" | "premium" } = {}) => {
    const record = createMember(db, { email, ...extra }, ["paraframes.org"])
    return { record, key: issueKey(db, { memberId: record.id, kind: "personal", name: "cli" }).secret }
  }

  const guard = (key: string, path: string, body?: unknown, ip = "10.0.0.1") =>
    app.request(
      `/v1${path}`,
      { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "seyali/latest/0.1.0/cli" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env(ip),
    )

  const seyali = (key: string, path: string, body?: unknown) =>
    app.request(
      `/seyali/v1${path}`,
      { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env("10.0.0.1"),
    )

  return { db, owner, ownerKey, network, app, admin, member, guard, seyali, services, clock, pushed, apnsReplies }
}

export function chat(model: string, extra: Record<string, unknown> = {}) {
  return { model, messages: [{ role: "user", content: "Refactor auth.ts" }], ...extra }
}

export type Setup = ReturnType<typeof setup>
export type { Member }

export const PUBLIC_URL = "https://seyali-admin.internal.paraframes.org"

export function automationSetup(options: SetupOptions = {}) {
  const t = setup(options)
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  const denOn = (app: typeof t.app) => async (path: string, token: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await app.request(`/api/den${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-openwork-org-id": "org_seyali",
        "x-openwork-automation-model-attention": "model_attention_v1",
        "x-openwork-automation-schedule-kinds": "once,daily,weekly,interval,calendar",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  const den = denOn(t.app)
  const restart = () => {
    const services = createServices(t.db, { now: t.clock.now, push: { transport: async () => ({ status: 200, reason: null }), now: t.clock.now, onError: () => {} } })
    const app = createApp(t.db, { fetcher: t.network.fetcher, services })
    return { app, services, den: denOn(app) }
  }
  const registration = (runnerId = "runner-dev-laptop-1") => ({
    runnerId,
    protocolVersion: 1,
    supportedExecutionTargets: ["desktop"],
    capabilities: ["model_attention_v1", "remote_session_v1", "remote_session_control_v1"],
    appVersion: "0.1.0",
    platform: "darwin",
    concurrency: 1,
  })
  const desktopBody = (extra: Record<string, unknown> = {}) => ({
    name: "Morning summary",
    instructions: "Summarize yesterday's commits in the payments repo",
    schedule: { kind: "daily", timezone: "Asia/Kolkata", hour: 9, minute: 0 },
    model: { providerId: "lpr_seyali", modelId: "qwen-coder" },
    ...extra,
  })
  return { ...t, den, restart, registration, desktopBody }
}

export async function clientSchema(specifier: string, name: string) {
  const loaded: unknown = await import(specifier)
  const schema = isRecord(loaded) ? loaded[name] : undefined
  const parse = isRecord(schema) ? schema.parse : undefined
  if (typeof parse !== "function") throw new Error(`${specifier} has no ${name}`)
  return (value: unknown): unknown => Reflect.apply(parse, schema, [value])
}
