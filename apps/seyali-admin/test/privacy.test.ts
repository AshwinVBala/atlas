import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createMember, issueKey } from "../src/identity.ts"
import { OPENAI_RETENTION } from "../src/provider-retention.ts"
import { createProvider } from "../src/providers.ts"
import { setup, UPSTREAM, type Setup, type SetupOptions } from "./helpers.ts"
import { dump, get, platformSetup, PUBLIC_HOST, type CustomerSetup, type PlatformSetup } from "./platform-helpers.ts"

const OUTSIDE = "http://outside.test/v1"
const OPENAI = "https://api.openai.com/v1"
const STAND_IN = /SEYALI_[A-Z]+_\d{4}/g

const join = (...parts: string[]) => parts.join("")
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

const FAKE = {
  pem: join("-----BEGIN ", "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "EXAMPLEONLYFAKE\n-----END ", "PRIVATE KEY-----"),
  openai: join("sk-", "test-", "EXAMPLE", "0".repeat(24), "1"),
  github: join("ghp", "_", "EXAMPLE", "0".repeat(29)),
  githubPat: join("github", "_pat_", "EXAMPLE_", "0".repeat(30)),
  aws: join("AKIA", "EXAMPLE", "000000000"),
  slack: join("xox", "b-", "000000000000-", "EXAMPLE0fake"),
  google: join("AIza", "Sy", "EXAMPLE", "0".repeat(26)),
  stripe: join("sk", "_test_", "EXAMPLE", "0".repeat(16)),
  bearer: join("fake0", "token0", "EXAMPLE00"),
  jwt: [b64({ alg: "HS256", typ: "JWT" }), b64({ sub: "EXAMPLE-user" }), "c2lnbmF0dXJlLWV4YW1wbGU"].join("."),
  basic: Buffer.from("demo:EXAMPLE-pass-1").toString("base64"),
  urlPassword: "Hunter2EXAMPLEpw",
  envPassword: "Example-Pass-99",
  jsonSecret: "EXAMPLEclientSecret123",
  yamlToken: "example-yaml-token-77",
  codeKey: "EXAMPLE-code-key-42",
  email: "avery.quillfeather@quokkamail.dev",
  phone: "+1 415 555 0142",
  phoneUs: "(415) 555-0199",
  card: "4111 1111 1111 1111",
  ssn: "123-45-6789",
  iban: "GB82 WEST 1234 5698 7654 32",
  homeMac: "averyq",
  homeLinux: "quillfa",
  homeWin: "aquill",
  name: "Avery Quillfeather",
  ip: "10.20.30.40",
  ip2: "192.168.7.20",
  ip3: "172.16.5.4",
  ip4: "100.64.1.2",
  ip6: "fd12:3456:789a::1",
  ip6b: "fe80::1",
  host: "build01.internal",
  host2: "nas.local",
  host3: "wiki.corp",
  host4: "printer.lan",
}

const SECRET_VALUES = [FAKE.pem, FAKE.openai, FAKE.github, FAKE.githubPat, FAKE.aws, FAKE.slack, FAKE.google, FAKE.stripe, FAKE.bearer, FAKE.jwt, FAKE.basic, FAKE.urlPassword, FAKE.envPassword, FAKE.jsonSecret, FAKE.yamlToken, FAKE.codeKey]
const PERSONAL_VALUES = [FAKE.email, FAKE.phone, FAKE.phoneUs, FAKE.card, FAKE.ssn, FAKE.iban, `/${FAKE.homeMac}/`, `/${FAKE.homeLinux}/`, `\\${FAKE.homeWin}\\`, FAKE.name, FAKE.ip, FAKE.ip2, FAKE.ip3, FAKE.ip4, FAKE.ip6, FAKE.ip6b, FAKE.host, FAKE.host2, FAKE.host3, FAKE.host4]
const ALL_VALUES = [...SECRET_VALUES, ...PERSONAL_VALUES]

const SECRET_TEXT = [
  FAKE.pem,
  `the old key ${FAKE.openai} still works`,
  `github ${FAKE.github} and ${FAKE.githubPat}`,
  `aws ${FAKE.aws}, slack ${FAKE.slack}, google ${FAKE.google}, stripe ${FAKE.stripe}`,
  `curl -H "Authorization: Bearer ${FAKE.bearer}" https://api.example.com`,
  `session ${FAKE.jwt}`,
  `Authorization: Basic ${FAKE.basic}`,
  `DATABASE_URL=postgres://app:${FAKE.urlPassword}@db.example.net:5432/app`,
  `DB_PASSWORD=${FAKE.envPassword}`,
  `{"client_secret": "${FAKE.jsonSecret}"}`,
  `api_token: ${FAKE.yamlToken}`,
  `const apiKey = "${FAKE.codeKey}"`,
].join("\n")

const PERSONAL_TEXT = [
  `Write to ${FAKE.email} or call ${FAKE.phone} or ${FAKE.phoneUs}.`,
  `Card ${FAKE.card}, SSN ${FAKE.ssn}, IBAN ${FAKE.iban}.`,
  `Paths /Users/${FAKE.homeMac}/projects, /home/${FAKE.homeLinux}/src and C:\\Users\\${FAKE.homeWin}\\Desktop.`,
  `Ask ${FAKE.name} about it.`,
  `Servers ${FAKE.ip} ${FAKE.ip2} ${FAKE.ip3} ${FAKE.ip4} ${FAKE.ip6} ${FAKE.ip6b} ${FAKE.host} ${FAKE.host2} ${FAKE.host3} ${FAKE.host4}.`,
].join("\n")

const TEXT = `${SECRET_TEXT}\n${PERSONAL_TEXT}`
const IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const PDF = "data:application/pdf;base64,JVBERi0xLjQKJcfsj6IKNSAwIG9iago8PC9MZW5ndGggNiAwIFI+PgpzdHJlYW0K"

function everyField(model: string, text: string) {
  return {
    model,
    messages: [
      { role: "system", content: text },
      { role: "system", content: [{ type: "text", text }] },
      { role: "user", name: FAKE.name, content: text },
      { role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: IMAGE } }, { type: "file", file: { filename: `${FAKE.email}.pdf`, file_data: PDF } }] },
      {
        role: "assistant",
        content: text,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: `/Users/${FAKE.homeMac}/notes.txt`, content: text, nested: { list: [FAKE.email, FAKE.openai] } }) } }],
      },
      { role: "tool", tool_call_id: "call_1", content: text },
      { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text }] },
      { role: "assistant", content: [{ type: "text", text }] },
      { role: "user", content: "Go on." },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "write_file",
          description: text,
          parameters: {
            type: "object",
            title: text,
            description: text,
            properties: {
              path: { type: "string", description: text, default: text, enum: [text, FAKE.email] },
              list: { type: "array", items: { type: "string", examples: [text] } },
            },
            required: ["path"],
          },
        },
      },
    ],
    response_format: { type: "json_schema", json_schema: { name: "answer", description: text, schema: { type: "object", properties: { reply: { type: "string", description: text } } } } },
    metadata: { owner: FAKE.email },
    prompt_cache_key: `cache-${FAKE.email}`,
    store: true,
  }
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value)
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === "object" && parsed !== null) strings(parsed, out)
    } catch {
      return out
    }
  } else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (typeof value === "object" && value !== null) for (const [key, item] of Object.entries(value)) strings(item, strings(key, out))
  return out
}

function leaked(value: unknown, values: readonly string[]) {
  const all = strings(value)
  const raw = JSON.stringify(value)
  return values.filter((item) => raw.includes(item) || raw.includes(JSON.stringify(item).slice(1, -1)) || all.some((text) => text.includes(item)))
}

function standIns(value: unknown) {
  return [...new Set(JSON.stringify(value).match(STAND_IN) ?? [])]
}

function chatReply(body: Record<string, unknown>) {
  const tokens = standIns(body)
  return Response.json({
    id: "c1",
    object: "chat.completion",
    model: body.model,
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: `Echo ${tokens.join(" ")}`,
          reasoning_content: `Thinking about ${tokens.join(", ")}`,
          refusal: tokens[0] ? `Not ${tokens[0]}` : null,
          tool_calls: [{ id: "call_9", type: "function", function: { name: "note", arguments: JSON.stringify({ values: tokens }) } }],
        },
      },
    ],
    usage: { prompt_tokens: 900, completion_tokens: 100 },
  })
}

function responsesReply(body: Record<string, unknown>) {
  const tokens = standIns(body)
  return Response.json({
    id: "resp_1",
    object: "response",
    created_at: 1766400000,
    model: "gpt-6.2-sol",
    status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: `Thinking about ${tokens.join(", ")}` }] },
      { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: `Echo ${tokens.join(" ")}` }, { type: "refusal", refusal: tokens[0] ? `Not ${tokens[0]}` : "" }] },
      { type: "function_call", id: "fc_1", call_id: "call_9", name: "note", arguments: JSON.stringify({ values: tokens }) },
    ],
    usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 },
  })
}

type Outside = { reply: (body: Record<string, unknown>) => Response | Promise<Response>; raw: string[] }

function outsideProviders(t: Setup) {
  const outside: Outside = { reply: chatReply, raw: [] }
  const openai: Outside = { reply: responsesReply, raw: [] }
  t.network.handlers.push((url, init, body) => {
    const record = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.fromEntries(Object.entries(body)) : {}
    if (url === `${OUTSIDE}/chat/completions`) {
      outside.raw.push(typeof init.body === "string" ? init.body : "")
      return outside.reply(record)
    }
    if (url === `${OPENAI}/responses`) {
      openai.raw.push(typeof init.body === "string" ? init.body : "")
      return openai.reply(record)
    }
    return undefined
  })
  createProvider(t.db, { name: "Outside", kind: "openai", baseURL: OUTSIDE, apiKey: "outside-test-key", prefix: "outside", models: ["big-model"], retention: { kind: "provider", days: 30 } })
  createProvider(t.db, { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "openai-test-key", prefix: "openai", models: ["gpt-6.2-sol"], retention: OPENAI_RETENTION })
  return { outside, openai }
}

function guarded(options: SetupOptions = {}) {
  const t = setup(options)
  const avery = createMember(t.db, { email: "avery@paraframes.org", name: FAKE.name }, ["paraframes.org"])
  const key = issueKey(t.db, { memberId: avery.id, kind: "personal", name: "cli" }).secret
  const providers = outsideProviders(t)
  const sentTo = (which: Outside): Record<string, unknown> => JSON.parse(which.raw.at(-1) ?? "{}")
  return { ...t, key, ...providers, sentTo }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  return text ? JSON.parse(text) : {}
}

function chunksOf(sse: string) {
  return sse
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && !frame.startsWith("data: [DONE]"))
    .map((frame): Record<string, unknown> => JSON.parse(frame.slice(6)))
}

function assembled(sse: string) {
  let content = ""
  const calls = new Map<number, { name: string; arguments: string }>()
  let finishedAt = -1
  let lastTextAt = -1
  chunksOf(sse).forEach((chunk, at) => {
    for (const choice of (chunk.choices ?? []) as Record<string, unknown>[]) {
      const delta = (choice.delta ?? {}) as Record<string, unknown>
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content
        lastTextAt = at
      }
      for (const call of (delta.tool_calls ?? []) as { index: number; function?: { name?: string; arguments?: string } }[]) {
        const entry = calls.get(call.index) ?? { name: "", arguments: "" }
        entry.name += call.function?.name ?? ""
        entry.arguments += call.function?.arguments ?? ""
        if (call.function?.arguments) lastTextAt = at
        calls.set(call.index, entry)
      }
      if (choice.finish_reason) finishedAt = at
    }
  })
  return { content, calls, finishedAt, lastTextAt }
}

function sseOf(chunks: unknown[]) {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

test("no secret or personal detail in any covered field reaches an outside provider, on the chat and the Responses path", async () => {
  const t = guarded()
  for (const [model, which] of [["outside/big-model", t.outside], ["openai/gpt-6.2-sol", t.openai]] as const) {
    const response = await t.guard(t.key, "/chat/completions", everyField(model, TEXT))
    assert.equal(response.status, 200, await response.clone().text())
    const sent = t.sentTo(which)
    assert.deepEqual(leaked(sent, ALL_VALUES), [], `${model}: real values reached the provider`)
    assert.ok(standIns(sent).length >= 30, `${model}: stand-ins went out instead`)
    assert.ok(which.raw.at(-1)?.includes(IMAGE), `${model}: images go out unchanged`)
    assert.ok(which.raw.at(-1)?.includes(PDF.split(",")[1] ?? ""), `${model}: files go out unchanged`)
    assert.equal(JSON.stringify(sent).includes("metadata"), false, `${model}: metadata is dropped`)
    assert.ok(typeof sent.prompt_cache_key === "string" && !String(sent.prompt_cache_key).includes("cache-"), `${model}: the cache key is a keyed hash`)
    const header = response.headers.get("x-seyali-redactions") ?? ""
    for (const kind of ["secret", "email", "phone", "card", "ssn", "iban", "user", "name", "ip", "host"]) assert.match(header, new RegExp(`(^|,)${kind}=\\d+`), `${model}: ${kind} counted in ${header}`)
    const reply = await json(response)
    assert.deepEqual(standIns(reply), [], `${model}: the reply has no stand-ins left`)
  }
  const chatSent = t.sentTo(t.outside)
  assert.equal("store" in chatSent, false, "the chat path drops the client's store")
  const first = (chatSent.messages as { role: string; content: string }[])[0]
  assert.equal(first?.role, "system")
  assert.match(first?.content ?? "", /stand-ins that start with SEYALI_ and end in four digits/)
  const responsesSent = t.sentTo(t.openai)
  assert.equal(responsesSent.store, false, "the Responses path keeps store: false")
  assert.equal((responsesSent.input as { role: string }[])[0]?.role, "developer")
  assert.equal(t.sentTo(t.outside).prompt_cache_key, t.sentTo(t.openai).prompt_cache_key, "the same key hashes the same way, so caching still works")
})

test("replies come back with the real values, in content, refusals, reasoning and tool call arguments, on both paths", async () => {
  const t = guarded()
  const ask = { role: "user", content: `Mail ${FAKE.email}, key ${FAKE.openai}, phone ${FAKE.phone}` }
  for (const model of ["outside/big-model", "openai/gpt-6.2-sol"]) {
    const response = await t.guard(t.key, "/chat/completions", { model, messages: [ask] })
    const reply = await json(response)
    const message = get(reply, "choices", 0, "message") as Record<string, unknown>
    for (const value of [FAKE.email, FAKE.openai, FAKE.phone]) {
      assert.ok(String(message.content).includes(value), `${model}: content has ${value}`)
      assert.ok(String(message.reasoning_content).includes(value), `${model}: reasoning has ${value}`)
    }
    assert.ok(String(message.refusal).includes(FAKE.email), `${model}: refusal restored`)
    const args = JSON.parse(String(get(message, "tool_calls", 0, "function", "arguments"))) as { values: string[] }
    assert.deepEqual(args.values.sort(), [FAKE.email, FAKE.openai, FAKE.phone].sort())
  }
})

test("a streamed reply is restored when a stand-in is split at every position, and held text is sent before the finish", async () => {
  const t = guarded()
  let split = 1
  t.outside.reply = (body) => {
    const [token = ""] = standIns(body)
    const text = `Hello ${token} bye`
    const cut = "Hello ".length + split
    const end = `${token}`
    const at = Math.min(split, end.length - 1)
    return sseOf([
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { role: "assistant", content: text.slice(0, cut) } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { content: text.slice(cut) } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "first", arguments: "" } }, { index: 1, id: "b", type: "function", function: { name: "second", arguments: "" } }] } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `{"to":"${end.slice(0, at)}` } }] } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: `{"cc":"${end.slice(0, end.length - at)}` } }] } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `${end.slice(at)}"}` } }] } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: `${end.slice(end.length - at)}` } }] } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: { content: ` ${token.slice(0, at)}` } }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "s1", object: "chat.completion.chunk", model: "big-model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ])
  }
  const tokenLength = "SEYALI_EMAIL_0001".length
  for (split = 1; split < tokenLength; split++) {
    const response = await t.guard(t.key, "/chat/completions", { model: "outside/big-model", stream: true, messages: [{ role: "user", content: `Mail ${FAKE.email}` }] })
    const sse = await response.text()
    const { content, calls, finishedAt, lastTextAt } = assembled(sse)
    assert.equal(content, `Hello ${FAKE.email} bye ${"SEYALI_EMAIL_0001".slice(0, split)}`, `split at ${split}`)
    assert.equal(JSON.parse(calls.get(0)?.arguments ?? "").to, FAKE.email, `first call, split at ${split}`)
    assert.equal(calls.get(1)?.arguments, `{"cc":"${FAKE.email}`, `second call, split at ${split}`)
    assert.ok(lastTextAt < finishedAt, `held text comes before the finish chunk, split at ${split}`)
  }
  const transcript = t.db.prepare("SELECT response FROM transcripts ORDER BY rowid DESC LIMIT 1").get() as { response: string }
  assert.ok(transcript.response.includes(FAKE.email), "the transcript keeps the real text")
})

test("the Responses stream is restored after translation and before usage is recorded", async () => {
  const t = guarded()
  t.openai.reply = (body) => {
    const [token = ""] = standIns(body)
    const events = [
      { type: "response.created", response: { id: "resp_s", created_at: 1766400000, model: "gpt-6.2-sol" } },
      { type: "response.output_text.delta", delta: `To ${token.slice(0, 9)}` },
      { type: "response.output_text.delta", delta: `${token.slice(9)} now` },
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "send", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: `{"to":"${token.slice(0, 4)}` },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: `${token.slice(4)}"}` },
      { type: "response.completed", response: { id: "resp_s", status: "completed", output: [], usage: { input_tokens: 70, output_tokens: 7, total_tokens: 77 } } },
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
  }
  const response = await t.guard(t.key, "/chat/completions", { model: "openai/gpt-6.2-sol", stream: true, messages: [{ role: "user", content: `Mail ${FAKE.email}` }] })
  const { content, calls } = assembled(await response.text())
  assert.equal(content, `To ${FAKE.email} now`)
  assert.equal(JSON.parse(calls.get(0)?.arguments ?? "").to, FAKE.email)
  const usage = t.db.prepare("SELECT input_tokens, output_tokens FROM usage ORDER BY ts DESC LIMIT 1").get() as { input_tokens: number; output_tokens: number }
  assert.deepEqual({ ...usage }, { input_tokens: 70, output_tokens: 7 })
})

test("tool call arguments stay valid JSON when the real value has quotes, backslashes and line breaks", async () => {
  const t = guarded()
  const tricky = 'q"uote\\back'
  const code = `password = "${tricky.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n${FAKE.pem}`
  t.outside.reply = (body) => {
    const tokens = standIns(body)
    return Response.json({ id: "c", model: "big-model", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "save", arguments: JSON.stringify({ values: tokens }) } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
  }
  const reply = await json(await t.guard(t.key, "/chat/completions", { model: "outside/big-model", messages: [{ role: "user", content: code }] }))
  const args = JSON.parse(String(get(reply, "choices", 0, "message", "tool_calls", 0, "function", "arguments"))) as { values: string[] }
  assert.deepEqual(args.values.sort(), [tricky.replace(/\\/g, "\\\\").replace(/"/g, '\\"'), FAKE.pem].sort())

  t.outside.reply = (body) => {
    const tokens = standIns(body)
    const args = JSON.stringify({ values: tokens })
    const half = Math.floor(args.length / 2)
    return sseOf([
      { id: "s", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "save", arguments: args.slice(0, half) } }] } }] },
      { id: "s", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] } }] },
      { id: "s", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ])
  }
  const streamed = assembled(await (await t.guard(t.key, "/chat/completions", { model: "outside/big-model", stream: true, messages: [{ role: "user", content: code }] })).text())
  const parsed = JSON.parse(streamed.calls.get(0)?.arguments ?? "") as { values: string[] }
  assert.ok(parsed.values.includes(FAKE.pem), "the PEM block with its line breaks comes back")
})

test("a second turn keeps the earlier stand-ins, the transcript keeps the real text, and usage is recorded as before", async () => {
  const t = guarded()
  const first = [{ role: "user", content: `Mail ${FAKE.email} with key ${FAKE.openai}` }]
  const reply = await json(await t.guard(t.key, "/chat/completions", { model: "outside/big-model", messages: first }))
  const turnOne = t.sentTo(t.outside)
  const answer = get(reply, "choices", 0, "message") as Record<string, unknown>
  const second = [...first, { role: "assistant", content: answer.content }, { role: "user", content: `Also call ${FAKE.phone} and mail ${FAKE.email} again` }]
  await t.guard(t.key, "/chat/completions", { model: "outside/big-model", messages: second })
  const turnTwo = t.sentTo(t.outside)
  const oneMessages = turnOne.messages as unknown[]
  assert.deepEqual((turnTwo.messages as unknown[]).slice(0, oneMessages.length), oneMessages, "the earlier prefix goes out the same, so the provider's prompt cache still works")
  assert.match(JSON.stringify((turnTwo.messages as unknown[]).at(-1)), /SEYALI_PHONE_0001.*SEYALI_EMAIL_0001/)
  const transcripts = t.db.prepare("SELECT request, response FROM transcripts ORDER BY rowid").all() as { request: string; response: string }[]
  assert.equal(transcripts.length, 2)
  for (const row of transcripts) {
    assert.ok(row.request.includes(FAKE.email) && !STAND_IN.test(row.request), "the transcript keeps the customer's real request")
    assert.ok(row.response.includes(FAKE.email), "and the restored reply")
  }
  const usage = t.db.prepare("SELECT input_tokens, output_tokens, verdict FROM usage ORDER BY ts").all().map((row) => ({ ...row }))
  assert.deepEqual(usage, [
    { input_tokens: 900, output_tokens: 100, verdict: "allowed" },
    { input_tokens: 900, output_tokens: 100, verdict: "allowed" },
  ])
})

const LEAVE_ALONE = [
  "commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39 (short 3f2a9c1), id 123e4567-e89b-12d3-a456-426614174000",
  "open http://localhost:3000 or 127.0.0.1:8080 or [::1]:9000",
  "mail admin@example.com, ops@example.org, qa@test.example",
  "const token = process.env.TOKEN; apiKey: env.API_KEY; password: ${DB_PASSWORD}; secret=$SECRET_KEY; key ${API_KEY}",
  "random-looking a8Fk2LmQ9zXw7VbN3cRt, sha e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "version 1.2.3.4 on port 8080, dated 2026-12-28, at 1766400000, build 20261228, max_tokens: 4096",
  '{"password_hint": "ask the admin", "token_count": 12, "api_key": null}',
].join("\n")

test("the leave-alone list goes out exactly as written, with no instruction added", async () => {
  const t = guarded()
  const request = {
    model: "outside/big-model",
    messages: [{ role: "user", content: LEAVE_ALONE }],
    tools: [{ type: "function", function: { name: "read_secret_token", description: "Read a file", parameters: { type: "object", properties: { api_key: { type: "string" }, password: { type: "string" } }, required: ["api_key"] } } }],
  }
  const response = await t.guard(t.key, "/chat/completions", request)
  assert.equal(response.headers.get("x-seyali-redactions"), "none")
  const sent = t.sentTo(t.outside)
  assert.deepEqual(sent.messages, request.messages)
  assert.deepEqual(sent.tools, request.tools)
})

test("a provider that keeps nothing gets the request byte for byte, and so does an Enterprise organization's own provider by default", async () => {
  const t = guarded()
  const raws: string[] = []
  t.network.handlers.unshift((url, init) => {
    if (url === `${UPSTREAM}/chat/completions`) raws.push(typeof init.body === "string" ? init.body : "")
    return undefined
  })
  const request = everyField("qwen-coder", TEXT)
  const response = await t.guard(t.key, "/chat/completions", request)
  assert.equal(response.status, 200)
  assert.equal(raws.at(-1), JSON.stringify(request))
  assert.equal(response.headers.get("x-seyali-redactions"), null)

  const p = platformSetup()
  const ent = p.customer("ent", "enterprise")
  createMember(ent.db, { email: `avery@${ent.domain}`, name: FAKE.name }, [])
  const created = await p.publicCall("POST", "/api/v1/providers", { bearer: ent.credentials.admin, body: { name: "Own", kind: "openai", baseURL: "https://models.ent.example/v1", apiKey: "own-test-key", prefix: "own", models: ["own-model"] } })
  assert.equal(created.status, 201, created.text)
  const own: string[] = []
  p.network.handlers.unshift((url, init) => {
    if (url !== "https://models.ent.example/v1/chat/completions") return undefined
    own.push(typeof init.body === "string" ? init.body : "")
    return Response.json({ id: "o", model: "own-model", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
  })
  const ownRequest = everyField("own/own-model", TEXT)
  const sent = await p.publicCall("POST", "/v1/chat/completions", { bearer: ent.colleagueKey, body: ownRequest })
  assert.equal(sent.status, 200, sent.text)
  assert.equal(own.at(-1), JSON.stringify({ ...ownRequest, model: "own-model" }), "the Enterprise organization's own contract applies")

  const turnedOn = await p.publicCall("PATCH", "/api/v1/settings", { bearer: ent.credentials.admin, body: { privacy: { ownProviders: true } } })
  assert.equal(turnedOn.status, 200, turnedOn.text)
  await p.publicCall("POST", "/v1/chat/completions", { bearer: ent.colleagueKey, body: ownRequest })
  assert.deepEqual(leaked(JSON.parse(own.at(-1) ?? "{}"), ALL_VALUES), [], "an owner turned it on for their own providers")
  assert.ok(audits(ent.db).includes("privacy.own_providers_on"))
  p.platform.close()
})

function audits(db: CustomerSetup["db"]) {
  return (db.prepare("SELECT action FROM audit ORDER BY seq").all() as { action: string }[]).map((row) => row.action)
}

const PLATFORM_OPENAI = { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "platform-openai-test-key", prefix: "openai", models: ["gpt-7-luna"], retention: OPENAI_RETENTION, credits: { "gpt-7-luna": { input: 1, output: 2 } } } as const

function platformWithOpenAI(extra: Parameters<typeof platformSetup>[0] = {}) {
  const p = platformSetup(extra)
  createProvider(p.platform.platformDb, PLATFORM_OPENAI)
  const sent: Record<string, unknown>[] = []
  p.network.handlers.unshift((url, _init, body) => {
    if (url !== `${OPENAI}/responses`) return undefined
    const record = typeof body === "object" && body !== null ? Object.fromEntries(Object.entries(body)) : {}
    sent.push(record)
    return new Promise<Response>((resolve) => setTimeout(() => resolve(responsesReply(record)), Math.random() * 20))
  })
  return { p, sent }
}

const ask = (p: PlatformSetup, key: string, content: string, extra: Record<string, unknown> = {}) =>
  p.publicCall("POST", "/v1/chat/completions", { bearer: key, body: { model: "openai/gpt-7-luna", messages: [{ role: "user", content }], ...extra } })

test("two organizations at the same time never get each other's values, and each one's member names stay its own", async () => {
  const { p, sent } = platformWithOpenAI()
  const a = p.customer("orga")
  const b = p.customer("orgb")
  createMember(a.db, { email: `avery@${a.domain}`, name: "Avery Quillfeather" }, [])
  createMember(b.db, { email: `jordan@${b.domain}`, name: "Jordan Pikeworth" }, [])
  const secretOf = { a: join("sk-", "test-", "ORGA", "0".repeat(24)), b: join("sk-", "test-", "ORGB", "1".repeat(24)) }
  const mailOf = { a: "lead@orga-mail.dev", b: "lead@orgb-mail.dev" }
  const text = (org: "a" | "b") => `From ${org}: Avery Quillfeather and Jordan Pikeworth, key ${secretOf[org]}, mail ${mailOf[org]}`
  const calls = Array.from({ length: 12 }, (_, at) => (at % 2 ? (["b", b] as const) : (["a", a] as const)))
  const replies = await Promise.all(calls.map(([org, setupOf]) => ask(p, setupOf.colleagueKey, text(org)).then((reply) => ({ org, reply }))))
  for (const { org, reply } of replies) {
    assert.equal(reply.status, 200, reply.text)
    const other = org === "a" ? "b" : "a"
    assert.ok(reply.text.includes(secretOf[org]) && reply.text.includes(mailOf[org]), `${org} gets its own values back`)
    assert.equal(reply.text.includes(secretOf[other]) || reply.text.includes(mailOf[other]), false, `${org} never sees ${other}'s values`)
  }
  assert.equal(sent.length, 12)
  for (const body of sent) {
    const raw = JSON.stringify(body)
    const org = raw.includes("From a:") ? "a" : "b"
    assert.deepEqual(leaked(body, [secretOf.a, secretOf.b, mailOf.a, mailOf.b]), [])
    assert.equal(raw.includes("Avery Quillfeather"), org === "b", `Avery is a member of org A only (${org})`)
    assert.equal(raw.includes("Jordan Pikeworth"), org === "a", `Jordan is a member of org B only (${org})`)
    assert.ok(typeof body.safety_identifier === "string" && body.store === false)
  }
  p.platform.close()
})

function captureStderr() {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = function (chunk: unknown, ...rest: unknown[]) {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString())
    return Reflect.apply(original, process.stderr, [chunk, ...rest]) as boolean
  } as typeof process.stderr.write
  return { lines, restore: () => void (process.stderr.write = original) }
}

test("when detection throws or takes too long, nothing is sent, the customer gets a 503 and the credit hold is released, with no value in logs or errors", async () => {
  let mode: "throw" | "hang" = "throw"
  const detector = (_request: unknown, timeoutMs: number) =>
    mode === "throw" ? Promise.reject(new Error(`boom ${FAKE.email}`)) : new Promise<Int32Array>((_resolve, reject) => setTimeout(() => reject(new Error("too slow")), timeoutMs))
  const { p, sent } = platformWithOpenAI({ extra: { privacy: { detector, timeoutMs: 50 } } })
  const a = p.customer("orga")
  const stderr = captureStderr()
  try {
    for (const next of ["throw", "hang"] as const) {
      mode = next
      const reply = await ask(p, a.colleagueKey, TEXT)
      assert.equal(reply.status, 503, `${next}: ${reply.text}`)
      assert.equal(get(reply.body, "error", "code"), "privacy_check_failed")
      assert.match(String(get(reply.body, "error", "message")), /wasn't sent/)
      assert.deepEqual(leaked(reply.text, ALL_VALUES), [])
    }
  } finally {
    stderr.restore()
  }
  assert.equal(sent.length, 0, "the provider got no call")
  const holds = a.db.prepare("SELECT count(*) AS n FROM credit_ledger WHERE kind = 'hold'").get() as { n: number }
  assert.equal(holds.n, 0, "the credit hold was released")
  const verdicts = (a.db.prepare("SELECT verdict, status FROM usage").all() as { verdict: string; status: number }[]).map((row) => `${row.status} ${row.verdict}`)
  assert.deepEqual(verdicts, ["503 blocked_privacy", "503 blocked_privacy"])
  const everything = JSON.stringify([dump(a.db), dump(p.platform.platformDb), dump(p.internalDb), stderr.lines])
  assert.deepEqual(leaked(everything, ALL_VALUES), [], "no real value in the databases, audit entries or logs")
  assert.ok(everything.includes("guard.privacy_check_failed"), "staff see that the check failed")
  p.platform.close()
})

test("the real detector is cut off at its time limit and the request is refused", async () => {
  const t = guarded({ guard: { privacy: { timeoutMs: 1 } } })
  const response = await t.guard(t.key, "/chat/completions", { model: "outside/big-model", messages: [{ role: "user", content: TEXT.repeat(2000) }] })
  assert.equal(response.status, 503)
  assert.equal(t.outside.raw.length, 0)
})

test("owners can stop hiding personal details, secrets stay hidden, staff can pause the whole layer, and each change is audited", async () => {
  const t = guarded()
  const admin = t.member("helper@paraframes.org", { role: "admin" })
  const adminKey = issueKey(t.db, { memberId: admin.record.id, kind: "admin", name: "a" }).secret
  assert.equal((await t.admin("PATCH", "/settings", { privacy: { hideDetails: false } }, adminKey)).status, 403, "only owners change it")
  assert.equal((await t.admin("PATCH", "/settings", { privacy: { hideDetails: false } })).status, 200)
  const response = await t.guard(t.key, "/chat/completions", { model: "outside/big-model", messages: [{ role: "user", content: TEXT }] })
  const sent = t.sentTo(t.outside)
  assert.deepEqual(leaked(sent, SECRET_VALUES), [], "secrets are always hidden")
  assert.deepEqual(leaked(sent, [FAKE.email, FAKE.phone, FAKE.name, FAKE.ip, FAKE.host]), [FAKE.email, FAKE.phone, FAKE.name, FAKE.ip, FAKE.host])
  assert.match(response.headers.get("x-seyali-redactions") ?? "", /^secret=\d+$/)
  assert.equal((await t.admin("PATCH", "/settings", { privacy: { hideDetails: true } })).status, 200)
  const internalAudit = (t.db.prepare("SELECT action FROM audit ORDER BY seq").all() as { action: string }[]).map((row) => row.action)
  assert.ok(internalAudit.includes("privacy.details_not_hidden") && internalAudit.includes("privacy.details_hidden"))

  const { p, sent: platformSent } = platformWithOpenAI()
  const personal = p.customer("solo", "free")
  assert.equal((await p.publicCall("PATCH", "/api/v1/settings", { bearer: personal.credentials.admin, body: { privacy: { hideDetails: false } } })).status, 200, "the person on a personal plan can change it")
  await ask(p, personal.credentials.personal, `${FAKE.email} ${FAKE.openai}`)
  assert.deepEqual(leaked(platformSent.at(-1), [FAKE.email, FAKE.openai]), [FAKE.email])
  assert.ok(audits(personal.db).includes("privacy.details_not_hidden"))

  const team = p.customer("team")
  const staffCall = (method: string, body?: unknown) => p.internalCall(method, "/staff/api/privacy", { bearer: p.staffKey, body })
  assert.equal(get((await staffCall("GET")).body, "privacy", "paused"), false)
  assert.equal((await p.publicCall("PUT", "/staff/api/privacy", { bearer: p.staffKey, body: { paused: true, reason: "x" } })).status, 404, "never on the public host")
  assert.equal((await staffCall("PUT", { paused: true, reason: "Detection is breaking requests" })).status, 200)
  const paused = await p.request(PUBLIC_HOST, "POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "openai/gpt-7-luna", messages: [{ role: "user", content: `${FAKE.email} ${FAKE.openai}` }], metadata: { a: "b" } } })
  assert.equal(paused.status, 200)
  assert.equal(paused.headers.get("x-seyali-redactions"), null)
  assert.deepEqual(leaked(platformSent.at(-1), [FAKE.email, FAKE.openai]), [FAKE.email, FAKE.openai], "paused: the layer is off for everyone")
  assert.deepEqual(platformSent.at(-1)?.metadata, { a: "b" })
  assert.equal(get((await p.publicCall("GET", "/api/v1/me", { bearer: team.credentials.admin })).body, "organization", "privacyPaused"), true)
  assert.equal((await staffCall("PUT", { paused: false, reason: "Fixed" })).status, 200)
  await ask(p, team.colleagueKey, `${FAKE.email} ${FAKE.openai}`)
  assert.deepEqual(leaked(platformSent.at(-1), [FAKE.email, FAKE.openai]), [])
  const platformAudit = (p.platform.platformDb.prepare("SELECT action, actor FROM audit ORDER BY seq").all() as { action: string; actor: string }[]).map((row) => `${row.action} ${row.actor}`)
  assert.ok(platformAudit.includes("platform.privacy_paused owner@paraframes.example") && platformAudit.includes("platform.privacy_resumed owner@paraframes.example"))
  p.platform.close()
})

test("keepalives still reach the client while a protected stream waits", async () => {
  const { p } = platformWithOpenAI({ extra: { keepaliveMs: 15, commitAfterMs: 10 } })
  const a = p.customer("orga")
  p.network.handlers.unshift((url, _init, body) => {
    if (url !== `${OPENAI}/responses`) return undefined
    const [token = ""] = standIns(body)
    const encoder = new TextEncoder()
    const events = [
      { type: "response.created", response: { id: "r", model: "gpt-7-luna" } },
      { type: "response.output_text.delta", delta: `To ${token.slice(0, 5)}` },
      { type: "response.output_text.delta", delta: token.slice(5) },
      { type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 5 } } },
    ]
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, 60))
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
          await new Promise((resolve) => setTimeout(resolve, 40))
        }
        controller.close()
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  })
  const reply = await ask(p, a.colleagueKey, `Mail ${FAKE.email}`, { stream: true })
  assert.match(reply.text, /: keepalive/)
  assert.equal(assembled(reply.text).content, `To ${FAKE.email}`)
  p.platform.close()
})

test("the added delay for a normal, a 500 KB and a crafted request", async (context) => {
  const t = guarded()
  t.outside.reply = () => Response.json({ id: "c", model: "big-model", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
  const normal = `Please refactor auth.ts. ${SECRET_TEXT}\n${PERSONAL_TEXT}\n${"const value = compute(input) // keeps going\n".repeat(60)}`
  const large = `${"export function handler(request) { return fetch(`https://api.example.com/v1/items?id=${request.id}`) }\n".repeat(4200)}${PERSONAL_TEXT}`.slice(0, 500_000)
  const crafted = [
    'password:"'.repeat(10_000),
    "token=".repeat(10_000),
    "eyJ".repeat(20_000),
    "+1 ".repeat(20_000),
    "4111 ".repeat(20_000),
    `${"a".repeat(63)}@`.repeat(1_500),
    "a.".repeat(40_000),
    "fd00:".repeat(20_000),
    Array.from({ length: 3_000 }, (_, at) => `token=EXAMPLE${String(at).padStart(8, "0")}`).join(" "),
    "-----BEGIN PRIVATE KEY-----".repeat(2_000),
  ]
    .join(" ")
    .slice(0, 500_000)
  const craftedNew = [
    '{\\"password\\":\\"'.repeat(8_000),
    `\\"token\\": \\"${"a\\\\b".repeat(20_000)}`,
    "--password ".repeat(8_000),
    '--password "'.repeat(5_000),
    "Avery Quillfeather's ".repeat(4_000),
    "Avery Quillfeather\u2019".repeat(3_000),
    "DB_PASS=".repeat(10_000),
  ]
    .join(" ")
    .slice(0, 500_000)
  const time = async (model: string, content: string) => {
    const started = performance.now()
    const response = await t.guard(t.key, "/chat/completions", { model, messages: [{ role: "user", content }] })
    assert.equal(response.status, 200, await response.text())
    return performance.now() - started
  }
  await time("outside/big-model", "warm up")
  const results: Record<string, number> = {}
  for (const [label, content] of [["normal", normal], ["500 KB", large], ["crafted 500 KB", crafted], ["crafted 500 KB for the new patterns", craftedNew]] as const) {
    const runs = label === "normal" ? 20 : 5
    let on = 0
    let off = 0
    for (let run = 0; run < runs; run++) {
      on += await time("outside/big-model", content)
      off += await time("qwen-coder", content)
    }
    results[label] = (on - off) / runs
    context.diagnostic(`${label} (${Buffer.byteLength(content)} bytes): +${results[label]?.toFixed(1)} ms with the privacy layer (${(on / runs).toFixed(1)} ms vs ${(off / runs).toFixed(1)} ms)`)
  }
  assert.ok((results["crafted 500 KB"] ?? Infinity) < 1_500, "crafted input does not stall Guard")
  assert.ok((results["crafted 500 KB for the new patterns"] ?? Infinity) < 1_500, "input crafted for the new patterns does not stall Guard")
})

test("secret-named keys in tool call arguments are hidden at any depth, in earlier assistant messages and in legacy function calls", async () => {
  const t = guarded()
  const password = "Quokka-Pass-41"
  const envToken = "EXAMPLEenvTokenLetters"
  const basic = Buffer.from("demo:EXAMPLE-pass-4").toString("base64")
  const nested = "EXAMPLEnestedClientSecret"
  const legacy = "legacy passphrase EXAMPLE"
  const values = [password, envToken, basic, nested, legacy]
  const request = {
    model: "outside/big-model",
    messages: [
      { role: "user", content: "Deploy it." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "login", arguments: JSON.stringify({ user: "app", password }) } },
          {
            id: "call_2",
            type: "function",
            function: {
              name: "run",
              arguments: JSON.stringify({ env: { API_TOKEN: envToken, HOME_DIR: "/srv" }, headers: { Authorization: `Basic ${basic}`, Accept: "application/json" }, deep: { list: [{ config: { client_secret: nested } }] } }),
            },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "tool", tool_call_id: "call_2", content: "done" },
      { role: "assistant", content: null, function_call: { name: "unlock", arguments: JSON.stringify({ vault: { passphrase: legacy } }) } },
      { role: "function", name: "unlock", content: "unlocked" },
      { role: "user", content: "Go on." },
    ],
  }
  const response = await t.guard(t.key, "/chat/completions", request)
  assert.equal(response.status, 200, await response.clone().text())
  const sent = t.sentTo(t.outside)
  assert.deepEqual(leaked(sent, values), [], "secret-named values in tool call arguments stay home")
  const messages = sent.messages as { tool_calls?: { function: { arguments: string } }[]; function_call?: { arguments: string } }[]
  const login = JSON.parse(messages[2]?.tool_calls?.[0]?.function.arguments ?? "") as Record<string, unknown>
  const run = JSON.parse(messages[2]?.tool_calls?.[1]?.function.arguments ?? "") as { env: Record<string, string>; headers: Record<string, string> }
  const unlock = JSON.parse(messages[5]?.function_call?.arguments ?? "") as { vault: { passphrase: string } }
  assert.equal(login.user, "app")
  assert.match(String(login.password), /^SEYALI_SECRET_\d{4}$/)
  assert.deepEqual(run.env.HOME_DIR, "/srv")
  assert.match(run.env.API_TOKEN ?? "", /^SEYALI_SECRET_\d{4}$/)
  assert.match(run.headers.Authorization ?? "", /^Basic SEYALI_SECRET_\d{4}$/, "the scheme stays, the credential is hidden")
  assert.equal(run.headers.Accept, "application/json")
  assert.match(unlock.vault.passphrase, /^SEYALI_SECRET_\d{4}$/)
  const reply = await response.text()
  for (const value of [password, envToken, nested, legacy]) assert.ok(reply.includes(value), `the reply gets ${value} back`)
})

test("the legacy functions field is checked like tools on the chat path", async () => {
  const t = guarded()
  const request = {
    model: "outside/big-model",
    messages: [{ role: "user", content: "Send it." }],
    functions: [
      {
        name: "send_mail",
        description: `Send from ${FAKE.email} with key ${FAKE.openai}`,
        parameters: { type: "object", title: `Mail for ${FAKE.name}`, properties: { to: { type: "string", description: `Like ${FAKE.phone}`, default: FAKE.email, enum: [FAKE.host] } }, required: ["to"] },
      },
    ],
  }
  const response = await t.guard(t.key, "/chat/completions", request)
  assert.equal(response.status, 200, await response.clone().text())
  const sent = t.sentTo(t.outside)
  assert.deepEqual(leaked(sent.functions, [FAKE.email, FAKE.openai, FAKE.name, FAKE.phone, FAKE.host]), [])
  const [fn] = sent.functions as { name: string; parameters: { properties: Record<string, unknown>; required: string[] } }[]
  assert.equal(fn?.name, "send_mail")
  assert.deepEqual(Object.keys(fn?.parameters.properties ?? {}), ["to"])
  assert.deepEqual(fn?.parameters.required, ["to"])
})

test("the settings page and the docs don't promise that every password and key is hidden", () => {
  const page = readFileSync(new URL("../src/ui/app.js", import.meta.url), "utf8")
  const docs = readFileSync(new URL("../docs/retention-and-credits.md", import.meta.url), "utf8")
  assert.ok(page.includes("Hidden whenever detected, and this can't be turned off. Detection can miss some."))
  for (const text of [page, docs]) assert.doesNotMatch(text, /always hidden|Secrets, always/i)
})
