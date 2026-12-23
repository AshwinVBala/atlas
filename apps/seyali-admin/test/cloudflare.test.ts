import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { MAX_WAIT_MS } from "../src/remote-sessions.ts"
import { RETURN_WAIT_MAX_MS, SESSION_MAX_BYTES } from "../src/handoff.ts"
import { KEEPALIVE_MS } from "../src/sse.ts"
import { KEEPALIVE_EVERY_MS } from "../src/keepalive.ts"
import { readSettings, updateSettings } from "../src/settings.ts"
import { CLOUDFLARE_BODY_BYTES } from "../src/tenant.ts"
import { platformSetup, PLATFORM_UPSTREAM, PUBLIC_HOST } from "./platform-helpers.ts"

const CLOUDFLARE_IDLE_MS = 100_000
const CLOUDFLARE_MAX_BODY = 100_000_000

test("CF-Connecting-IP counts only for requests through the tunnel, with SEYALI_TRUST_CLOUDFLARE on", async () => {
  for (const trustCloudflare of [true, false]) {
    const t = platformSetup({ extra: { trustCloudflare } })
    const a = t.customer("orga")
    updateSettings(a.db, { ipAllowlist: ["203.0.113.0/24"] })
    const models = (ip: string, headers: Record<string, string>) => t.publicCall("GET", "/v1/models", { bearer: a.colleagueKey, ip, headers })
    assert.equal((await models("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" })).status, trustCloudflare ? 200 : 403, "from the tunnel on loopback")
    assert.equal((await models("::1", { "cf-connecting-ip": "203.0.113.9" })).status, trustCloudflare ? 200 : 403, "loopback over IPv6")
    assert.equal((await models("10.0.0.7", { "cf-connecting-ip": "203.0.113.9" })).status, 403, "the header means nothing from anywhere else")
    assert.equal((await models("127.0.0.1", { "cf-connecting-ip": "not-an-address" })).status, 403)
    assert.equal((await models("127.0.0.1", { "x-forwarded-for": "203.0.113.9" })).status, 403, "customers cannot trust X-Forwarded-For")
    assert.equal(readSettings(a.db).trustedProxyHops, 0)
    const internal = await t.internalCall("GET", "/api/v1/me", { bearer: t.staffKey, headers: { "cf-ray": "8a1b2c3d4e5f-LHR" } })
    assert.equal(internal.status, trustCloudflare ? 421 : 200, "the internal host is never served through Cloudflare")
    t.platform.close()
  }
})

function slowUpstream(t: ReturnType<typeof platformSetup>, delayMs: number, gapMs: number) {
  t.network.handlers.unshift((url, _init, body) => (url === `${PLATFORM_UPSTREAM}/chat/completions` ? slowReply(body, delayMs, gapMs) : undefined))
}

async function slowReply(body: unknown, delayMs: number, gapMs: number) {
  await sleep(delayMs)
  const stream = typeof body === "object" && body !== null && "stream" in body && body.stream === true
  if (!stream) return Response.json({ id: "slow", choices: [{ index: 0, message: { role: "assistant", content: "late reply" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "first" } }] })}\n\n`))
        await sleep(gapMs)
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " second" } }], usage: { prompt_tokens: 1, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`))
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

test("Guard sends SSE keepalive comments while a slow model is silent on the public host", async () => {
  const t = platformSetup({ extra: { keepaliveMs: 20, commitAfterMs: 50 } })
  const a = t.customer("orga")
  slowUpstream(t, 200, 120)
  const ask = (stream: boolean, host = PUBLIC_HOST, bearer = a.colleagueKey) =>
    t.request(host, "POST", "/v1/chat/completions", { bearer, body: { model: "qwen3-coder-30b", stream, messages: [{ role: "user", content: "think hard" }] } })

  const streamed = await ask(true)
  assert.equal(streamed.status, 200)
  assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/)
  const text = await streamed.text()
  const beforeFirst = text.slice(0, text.indexOf("data:"))
  assert.ok((beforeFirst.match(/: keepalive\n\n/g) ?? []).length >= 2, `keepalives while the model is silent: ${JSON.stringify(beforeFirst)}`)
  const between = text.slice(text.indexOf("first"), text.indexOf("second"))
  assert.match(between, /: keepalive\n\n/, "and between events when the model pauses")
  assert.ok(text.includes(" second") && text.trimEnd().endsWith("data: [DONE]"))
  assert.equal(a.db.prepare("SELECT output_tokens AS n FROM usage").get()?.n, 2, "usage is still recorded")

  const plain = await ask(false)
  assert.equal(plain.status, 200)
  const body = await plain.text()
  assert.match(body, /^ +\{/, "a non-streaming reply is held open with whitespace JSON allows")
  assert.equal(JSON.parse(body).choices[0].message.content, "late reply")
  t.platform.close()
})

test("long-lived responses and request bodies fit Cloudflare's limits", async () => {
  for (const interval of [KEEPALIVE_MS, KEEPALIVE_EVERY_MS, MAX_WAIT_MS, RETURN_WAIT_MAX_MS]) assert.ok(interval <= 90_000 && interval < CLOUDFLARE_IDLE_MS, `${interval} ms of silence at most`)
  assert.ok(CLOUDFLARE_BODY_BYTES < CLOUDFLARE_MAX_BODY)
  const t = platformSetup()
  const a = t.customer("orga")
  updateSettings(a.db, { handoff: { maxFileBytes: 1024 * 1024 * 1024 } })
  assert.equal(readSettings(a.db).handoff.maxFileBytes, CLOUDFLARE_BODY_BYTES, "a customer's handoff file limit stays under Cloudflare's body limit")
  assert.ok(readSettings(t.internalDb).handoff.maxFileBytes > CLOUDFLARE_BODY_BYTES || readSettings(t.internalDb).handoff.maxFileBytes === 100 * 1024 * 1024, "the internal organization keeps its own limit")
  const runtime = await t.built.runtimeFor(a.org.id)
  assert.ok(runtime)
  assert.ok(runtime.services.scans.maxUploadBytes <= CLOUDFLARE_BODY_BYTES, "security scan uploads too")
  assert.ok(SESSION_MAX_BYTES > CLOUDFLARE_BODY_BYTES, "the session upload limit needs the cap below")
  t.platform.close()
})
