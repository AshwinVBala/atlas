import { createApp } from "../src/app.ts"
import { openDb } from "../src/db.ts"
import { createMember, issueKey, type Member } from "../src/identity.ts"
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

/** A fake upstream (OpenAI-compatible), DLP service, and SIEM, recording every call. */
export function fakeNetwork() {
  const calls: Call[] = []
  const handlers: Respond[] = []
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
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
      const request = body as { model: string; stream?: boolean }
      if (request.stream) {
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
  }) as typeof fetch
  return { calls, handlers, fetcher, upstreamCalls: () => calls.filter((call) => call.url.startsWith(UPSTREAM)) }
}

export function setup() {
  const db = openDb(":memory:")
  updateSettings(db, { domains: ["paraframes.org"], upstream: { baseURL: UPSTREAM, apiKey: "upstream-secret" } })
  const owner = createMember(db, { email: "owner@paraframes.org", role: "owner" }, [])
  const ownerKey = issueKey(db, { memberId: owner.id, kind: "admin", name: "test" }).secret
  const network = fakeNetwork()
  const app = createApp(db, { fetcher: network.fetcher })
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
      { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "atlas/latest/0.1.0/cli" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env(ip),
    )

  const atlas = (key: string, path: string, body?: unknown) =>
    app.request(
      `/atlas/v1${path}`,
      { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env("10.0.0.1"),
    )

  return { db, owner, ownerKey, network, app, admin, member, guard, atlas }
}

export function chat(model: string, extra: Record<string, unknown> = {}) {
  return { model, messages: [{ role: "user", content: "Refactor auth.ts" }], ...extra }
}

export type Setup = ReturnType<typeof setup>
export type { Member }
