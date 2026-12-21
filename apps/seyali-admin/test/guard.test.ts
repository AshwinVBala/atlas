import assert from "node:assert/strict"
import { test } from "node:test"
import { applyRetention } from "../src/compliance.ts"
import { flushSiem } from "../src/events.ts"
import { chat, DLP, setup, SIEM } from "./helpers.ts"

test("refuses missing, revoked, signed-out, and suspended keys", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  assert.equal((await t.guard("sey_nope", "/models")).status, 401)
  assert.equal((await t.guard(dev.key, "/models")).status, 200)

  assert.equal((await t.admin("POST", `/members/${dev.record.id}/sign-out`)).status, 200)
  assert.equal((await t.guard(dev.key, "/models")).status, 401, "signed out everywhere")
  const fresh = await (await t.admin("POST", `/members/${dev.record.id}/keys`, { name: "laptop" })).json() as { secret: string }
  assert.equal((await t.guard(fresh.secret, "/models")).status, 200, "a key issued after sign-out works")

  await t.admin("PATCH", `/members/${dev.record.id}`, { status: "suspended" })
  assert.equal((await t.guard(fresh.secret, "/models")).status, 401, "suspended")
})

test("lists and serves only the models a member is entitled to", async () => {
  const t = setup()
  await t.admin("PUT", "/policies/models", { allow: ["qwen-*"], premium: ["claude-*"], defaultModel: "qwen-coder" })
  const senior = (await (await t.admin("POST", "/groups", { name: "Senior engineers" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${senior.group.id}/policies/models`, { allow: ["gpt-*", "claude-*"] })

  const intern = t.member("intern@paraframes.org")
  const lead = t.member("lead@paraframes.org", { seatTier: "premium" })
  const dev = t.member("dev@paraframes.org")
  await t.admin("PUT", `/groups/${senior.group.id}/members`, { members: [lead.record.id, dev.record.id] })

  const ids = async (key: string) => ((await (await t.guard(key, "/models")).json()) as { data: { id: string }[] }).data.map((model) => model.id)
  assert.deepEqual(await ids(intern.key), ["qwen-coder"])
  assert.deepEqual(await ids(lead.key), ["qwen-coder", "gpt-5", "claude-opus"])
  assert.deepEqual(await ids(dev.key), ["qwen-coder", "gpt-5"], "claude needs a Premium seat")

  const blocked = await t.guard(intern.key, "/chat/completions", chat("gpt-5"))
  assert.equal(blocked.status, 403)
  assert.match(((await blocked.json()) as { error: { message: string } }).error.message, /not enabled for you/)
  assert.equal(t.network.upstreamCalls().filter((call) => call.url.endsWith("/chat/completions")).length, 0)

  const premium = await t.guard(dev.key, "/chat/completions", chat("claude-opus"))
  assert.match(((await premium.json()) as { error: { message: string } }).error.message, /Premium seat/)

  const ok = await t.guard(intern.key, "/chat/completions", chat("default"))
  assert.equal(ok.status, 200)
  const forwarded = t.network.upstreamCalls().at(-1)
  assert.equal((forwarded?.body as { model: string }).model, "qwen-coder", "the default model fills in")
  assert.equal(forwarded?.headers.authorization, "Bearer upstream-secret", "the member's key never reaches the upstream")
})

test("applies the default effort and caps it at the maximum", async () => {
  const t = setup()
  await t.admin("PUT", "/policies/models", { defaultEffort: "low", maxEffort: "medium" })
  const dev = t.member("dev@paraframes.org")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  assert.equal((t.network.upstreamCalls().at(-1)?.body as { reasoning_effort: string }).reasoning_effort, "low")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder", { reasoning_effort: "high" }))
  assert.equal((t.network.upstreamCalls().at(-1)?.body as { reasoning_effort: string }).reasoning_effort, "medium")
})

test("enforces the IP allowlist for Guard and the admin API", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { ipAllowlist: ["10.0.0.0/8", "2001:db8::/32"] })
  const dev = t.member("dev@paraframes.org")
  assert.equal((await t.guard(dev.key, "/models", undefined, "10.20.30.40")).status, 200)
  assert.equal((await t.guard(dev.key, "/models", undefined, "::ffff:10.1.1.1")).status, 200)
  assert.equal((await t.guard(dev.key, "/models", undefined, "2001:db8::42")).status, 200)
  assert.equal((await t.guard(dev.key, "/models", undefined, "192.168.1.9")).status, 403)
  assert.equal((await t.admin("GET", "/members", undefined, t.ownerKey, "203.0.113.7")).status, 403)
})

test("hard budgets block, soft budgets warn, and group budgets pool spend", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { modelPrices: { "qwen-*": { input: 1, output: 2 } } })
  const team = (await (await t.admin("POST", "/groups", { name: "Platform" })).json()) as { group: { id: string } }
  const a = t.member("a@paraframes.org")
  const b = t.member("b@paraframes.org")
  await t.admin("PUT", `/groups/${team.group.id}/members`, { members: [a.record.id, b.record.id] })
  // One request costs 1000 * $1/M + 500 * $2/M = $0.002.
  await t.admin("POST", "/budgets", { scopeType: "group", scopeId: team.group.id, period: "month", limitUsd: 0.003, mode: "hard", pooled: true })
  await t.admin("POST", "/budgets", { scopeType: "tier", scopeId: "standard", period: "day", limitUsd: 0.001, mode: "soft" })

  const first = await t.guard(a.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(first.status, 200)
  assert.equal(first.headers.get("x-seyali-budget-warning"), null)
  const second = await t.guard(a.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(second.status, 200)
  assert.equal(second.headers.get("x-seyali-budget-warning"), "tier:day", "a's own seat allowance is used up: warned, still served")
  const third = await t.guard(b.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(third.status, 429, "b has spent nothing, but the pooled group budget is shared")
  assert.match(((await third.json()) as { error: { message: string } }).error.message, /Platform group monthly budget/)
})

test("DLP blocks, redacts, and fails closed", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { dlp: { url: DLP, secret: "dlp-secret" } })
  const dev = t.member("dev@paraframes.org")
  let verdict: unknown = { action: "block", reason: "Contains a customer SSN" }
  t.network.handlers.push((url) => (url === DLP ? Response.json(verdict) : undefined))

  const request = {
    model: "qwen-coder",
    messages: [
      { role: "user", content: [{ type: "text", text: "Summarize" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", tool_calls: [{ id: "t1", function: { name: "shell", arguments: '{"cmd":"cat .env"}' } }] },
      { role: "tool", tool_call_id: "t1", content: "API_KEY=sk-live" },
    ],
  }
  const blocked = await t.guard(dev.key, "/chat/completions", request)
  assert.equal(blocked.status, 403)
  assert.match(((await blocked.json()) as { error: { message: string } }).error.message, /SSN/)
  const inspection = t.network.calls.find((call) => call.url === DLP)
  assert.ok(inspection?.headers["x-seyali-signature"]?.startsWith("sha256="))
  const sent = inspection?.body as { prompts: unknown[]; files: { mediaType: string }[]; toolCalls: { name: string }[]; toolResults: { content: string }[] }
  assert.equal(sent.files[0]?.mediaType, "image/png")
  assert.equal(sent.toolCalls[0]?.name, "shell")
  assert.equal(sent.toolResults[0]?.content, "API_KEY=sk-live")
  assert.equal(t.network.upstreamCalls().filter((call) => call.url.endsWith("/chat/completions")).length, 0, "nothing reached the model")

  verdict = { action: "redact", messages: [{ role: "user", content: "Summarize [REDACTED]" }] }
  assert.equal((await t.guard(dev.key, "/chat/completions", request)).status, 200)
  assert.deepEqual((t.network.upstreamCalls().at(-1)?.body as { messages: unknown }).messages, [{ role: "user", content: "Summarize [REDACTED]" }])

  t.network.handlers.unshift((url) => (url === DLP ? new Response("down", { status: 503 }) : undefined))
  assert.equal((await t.guard(dev.key, "/chat/completions", request)).status, 403, "fails closed by default")
  await t.admin("PATCH", "/settings", { dlp: { failClosed: false } })
  assert.equal((await t.guard(dev.key, "/chat/completions", request)).status, 200, "fails open when configured")
})

test("streams replies through while recording usage and the transcript", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  const response = await t.guard(dev.key, "/chat/completions", chat("qwen-coder", { stream: true }))
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /Hello /)
  assert.match(text, /\[DONE\]/)
  assert.equal((t.network.upstreamCalls().at(-1)?.body as { stream_options: { include_usage: boolean } }).stream_options.include_usage, true)
  const usage = t.db.prepare("SELECT input_tokens, output_tokens, client FROM usage").get() as Record<string, unknown>
  assert.deepEqual({ ...usage }, { input_tokens: 1000, output_tokens: 500, client: "seyali" })
  const transcript = t.db.prepare("SELECT response FROM transcripts").get() as { response: string }
  assert.equal(transcript.response, 'Hello world\n[{"name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}]')
})

test("zero data retention, retention schedules, and legal holds", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  const legal = t.member("counsel@paraframes.org")
  const regulated = (await (await t.admin("POST", "/groups", { name: "Regulated" })).json()) as { group: { id: string } }
  await t.admin("PUT", `/groups/${regulated.group.id}/members`, { members: [legal.record.id] })
  await t.admin("PUT", `/groups/${regulated.group.id}/policies/retention`, { zeroDataRetention: true })
  assert.equal((await t.admin("PATCH", "/settings", { retentionDays: { transcripts: 7 } })).status, 400, "minimum 30 days")

  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  await t.guard(legal.key, "/chat/completions", chat("qwen-coder"))
  const count = () => (t.db.prepare("SELECT count(*) AS n FROM transcripts").get() as { n: number }).n
  assert.equal(count(), 1, "the ZDR group's transcript was never stored")
  assert.equal((t.db.prepare("SELECT count(*) AS n FROM usage").get() as { n: number }).n, 2, "usage metadata is kept")

  const hold = (await (await t.admin("POST", "/compliance/legal-holds", { memberId: dev.record.id, reason: "Case 1" })).json()) as { id: string }
  const later = Date.now() + 400 * 86_400_000
  assert.equal(applyRetention(t.db, later).transcripts, 0, "held")
  await t.admin("DELETE", `/compliance/legal-holds/${hold.id}`)
  assert.equal(applyRetention(t.db, later).transcripts, 1)

  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  await t.admin("PATCH", "/settings", { zeroDataRetention: true })
  assert.equal(applyRetention(t.db).transcripts, 1, "turning on ZDR deletes what is stored")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(count(), 0)
})

test("streams audit, usage, and transcripts to the SIEM, signed, at least once", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { siem: { url: SIEM, secret: "siem-secret", include: { transcripts: true } } })
  const dev = t.member("dev@paraframes.org")
  await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))

  let up = false
  t.network.handlers.push((url) => (url === SIEM ? new Response(null, { status: up ? 204 : 500 }) : undefined))
  const failed = await flushSiem(t.db, t.network.fetcher)
  assert.equal(failed.delivered, 0)
  assert.ok(failed.error)
  up = true
  const sent = await flushSiem(t.db, t.network.fetcher)
  assert.ok(sent.delivered >= 3)
  const batch = t.network.calls.filter((call) => call.url === SIEM).at(-1)
  assert.match(batch?.headers["x-seyali-signature"] ?? "", /^sha256=[0-9a-f]{64}$/)
  const kinds = String(batch?.body)
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { kind: string }).kind)
  assert.ok(kinds.includes("audit") && kinds.includes("usage") && kinds.includes("transcript"))
  assert.equal((await flushSiem(t.db, t.network.fetcher)).delivered, 0, "delivered events leave the outbox")
})

test("refuses endpoints Guard does not govern", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  assert.equal((await t.guard(dev.key, "/embeddings", { input: "x" })).status, 404)
})

test("follows the upstream's content type, and answers 502 for a reply it cannot read", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  let reply = () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  t.network.handlers.push((url) => (url.endsWith("/chat/completions") ? reply() : undefined))
  const streamed = await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(streamed.status, 200)
  assert.match(await streamed.text(), /\[DONE\]/)
  assert.deepEqual({ ...(t.db.prepare("SELECT input_tokens, output_tokens FROM usage").get() as object) }, { input_tokens: 3, output_tokens: 1 })
  reply = () => new Response("<html>gateway error</html>", { headers: { "content-type": "text/html" } })
  const broken = await t.guard(dev.key, "/chat/completions", chat("qwen-coder"))
  assert.equal(broken.status, 502)
  assert.equal((t.db.prepare("SELECT verdict FROM usage ORDER BY ts DESC LIMIT 1").get() as { verdict: string }).verdict, "upstream_error")
})

