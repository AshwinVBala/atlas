import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { toResponsesRequest } from "../src/openai-responses.ts"
import { setup, UPSTREAM } from "./helpers.ts"

const OPENAI = "https://api.openai.com/v1"

type Reply = (body: Record<string, unknown>) => Response

async function openai(reply: Reply) {
  const t = setup()
  const state = { reply }
  t.network.handlers.push((url, _init, body) => (url === `${OPENAI}/responses` ? state.reply(body as Record<string, unknown>) : undefined))
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai", prefix: "openai", models: ["gpt-6.2-sol"] })
  const dev = t.member("dev@paraframes.org")
  const sent = () => t.network.calls.findLast((call) => call.url === `${OPENAI}/responses`)?.body as Record<string, unknown>
  return { ...t, dev, sent, state }
}

function sse(events: Record<string, unknown>[]) {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("")
  return new Response(text, { headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

function chunks(text: string) {
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice(6))
}

const USAGE = { input_tokens: 1200, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 120 }, total_tokens: 1500 }

const READ_TOOL = {
  type: "function",
  function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
}

const CONVERSATION = {
  model: "openai/gpt-6.2-sol",
  reasoning_effort: "high",
  max_tokens: 1600,
  temperature: 1,
  tool_choice: "auto",
  tools: [READ_TOOL],
  messages: [
    { role: "system", content: "You are Seyali." },
    { role: "user", content: [{ type: "text", text: "Fix auth.ts" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "assistant", content: "Reading it.", reasoning_content: "I should read the file", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"auth.ts"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "export const x = 1" },
  ],
}

const COMPLETED = {
  id: "resp_1",
  object: "response",
  created_at: 1766400000,
  model: "gpt-6.2-sol",
  status: "completed",
  output: [
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Look at both files" }] },
    { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Reading both.", annotations: [] }] },
    { type: "function_call", id: "fc_1", call_id: "call_a", name: "read", arguments: '{"path":"a.ts"}', status: "completed" },
    { type: "function_call", id: "fc_2", call_id: "call_b", name: "read", arguments: '{"path":"b.ts"}', status: "completed" },
  ],
  usage: USAGE,
}

test("a tool-calling conversation with reasoning effort goes to OpenAI's Responses API", async () => {
  const t = await openai(() => Response.json(COMPLETED))
  assert.equal((await t.guard(t.dev.key, "/chat/completions", CONVERSATION)).status, 200)
  assert.equal(t.network.calls.some((call) => call.url === `${OPENAI}/chat/completions`), false)
  const sent = t.sent()
  assert.deepEqual(sent, {
    model: "gpt-6.2-sol",
    store: false,
    temperature: 1,
    max_output_tokens: 1600,
    tool_choice: "auto",
    tools: [{ type: "function", name: "read", description: "Read a file", parameters: READ_TOOL.function.parameters, strict: false }],
    reasoning: { effort: "high" },
    input: [
      { type: "message", role: "developer", content: "You are Seyali." },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Fix auth.ts" }, { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" }] },
      { type: "message", role: "assistant", content: "Reading it." },
      { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"auth.ts"}' },
      { type: "function_call_output", call_id: "call_1", output: "export const x = 1" },
    ],
  })

  await t.guard(t.dev.key, "/chat/completions", { model: "openai/gpt-6.2-sol", max_tokens: 50, max_completion_tokens: 900, messages: [{ role: "user", content: "hi" }] })
  assert.equal(t.sent().max_output_tokens, 900, "an explicit max_completion_tokens wins")

  await t.guard(t.dev.key, "/chat/completions", { model: "qwen-coder", max_tokens: 1600, reasoning_effort: "high", tools: [READ_TOOL], messages: [{ role: "user", content: "hi" }] })
  const local = t.network.calls.findLast((call) => call.url === `${UPSTREAM}/chat/completions`)?.body as Record<string, unknown>
  assert.deepEqual([local.max_tokens, local.reasoning_effort, "input" in local], [1600, "high", false], "other providers still get Chat Completions as sent")
})

test("a Responses reply comes back as a chat completion, with usage recorded", async () => {
  const t = await openai(() => Response.json(COMPLETED))
  const response = await t.guard(t.dev.key, "/chat/completions", CONVERSATION)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    id: "resp_1",
    object: "chat.completion",
    created: 1766400000,
    model: "gpt-6.2-sol",
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "Reading both.",
          reasoning_content: "Look at both files",
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
            { id: "call_b", type: "function", function: { name: "read", arguments: '{"path":"b.ts"}' } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 120 } },
  })
  const usage = t.db.prepare("SELECT model, input_tokens, output_tokens, verdict FROM usage").get() as Record<string, unknown>
  assert.deepEqual({ ...usage }, { model: "openai/gpt-6.2-sol", input_tokens: 1200, output_tokens: 300, verdict: "allowed" })
  const transcript = t.db.prepare("SELECT request, response FROM transcripts").get() as { request: string; response: string }
  assert.match(transcript.response, /^Reading both\.\n.*call_a/)
  assert.equal(JSON.parse(transcript.request).messages.length, 4, "the transcript keeps the request as the member sent it")
})

test("a reply cut off by the output limit finishes with length", async () => {
  const incomplete = { ...COMPLETED, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [COMPLETED.output[1]] }
  const t = await openai((body) =>
    body.stream ? sse([{ type: "response.created", response: { ...incomplete, status: "in_progress", output: [] } }, { type: "response.output_text.delta", delta: "Read" }, { type: "response.incomplete", response: incomplete }]) : Response.json(incomplete),
  )
  const plain = (await (await t.guard(t.dev.key, "/chat/completions", CONVERSATION)).json()) as { choices: { finish_reason: string }[] }
  assert.equal(plain.choices[0]?.finish_reason, "length")
  const streamed = chunks(await (await t.guard(t.dev.key, "/chat/completions", { ...CONVERSATION, stream: true })).text())
  const finishes = streamed.filter((data) => data !== "[DONE]").flatMap((data) => (JSON.parse(data) as { choices: { finish_reason: string | null }[] }).choices.map((choice) => choice.finish_reason))
  assert.deepEqual(finishes.filter(Boolean), ["length"])
  const filtered = { ...incomplete, incomplete_details: { reason: "content_filter" } }
  t.state.reply = () => Response.json(filtered)
  const blocked = (await (await t.guard(t.dev.key, "/chat/completions", CONVERSATION)).json()) as { choices: { finish_reason: string }[] }
  assert.equal(blocked.choices[0]?.finish_reason, "content_filter")
})

const STREAM = [
  { type: "response.created", sequence_number: 0, response: { id: "resp_2", object: "response", created_at: 1766400001, model: "gpt-6.2-sol", status: "in_progress", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Plan the " },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "edit" },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 1, delta: "Then read" },
  { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hello " },
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "world" },
  { type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_a", name: "read", arguments: "", status: "in_progress" } },
  { type: "response.output_item.added", output_index: 3, item: { type: "function_call", id: "fc_2", call_id: "call_b", name: "grep", arguments: "", status: "in_progress" } },
  { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: '{"path":' },
  { type: "response.function_call_arguments.delta", item_id: "fc_2", output_index: 3, delta: '{"pattern":' },
  { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: '"a.ts"}' },
  { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 2, arguments: '{"path":"a.ts"}' },
  { type: "response.function_call_arguments.done", item_id: "fc_2", output_index: 3, arguments: '{"pattern":"TODO"}' },
  { type: "response.output_item.done", output_index: 3, item: { type: "function_call", id: "fc_2", call_id: "call_b", name: "grep", arguments: '{"pattern":"TODO"}', status: "completed" } },
  { type: "response.completed", response: { id: "resp_2", object: "response", created_at: 1766400001, model: "gpt-6.2-sol", status: "completed", output: [], usage: USAGE } },
]

test("a streamed Responses reply becomes chat completion chunks, with tool call indices, usage and [DONE]", async () => {
  const t = await openai((body) => {
    assert.equal(body.stream, true)
    assert.equal("stream_options" in body, false, "Responses has no include_usage option; usage comes with response.completed")
    return sse(STREAM)
  })
  const response = await t.guard(t.dev.key, "/chat/completions", { ...CONVERSATION, stream: true })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  const data = chunks(await response.text())
  assert.equal(data.at(-1), "[DONE]")
  const parsed = data.slice(0, -1).map((item) => JSON.parse(item) as { id: string; object: string; choices: { delta: Record<string, unknown>; finish_reason: string | null }[]; usage?: unknown })
  assert.ok(parsed.every((chunk) => chunk.id === "resp_2" && chunk.object === "chat.completion.chunk"))
  assert.deepEqual(parsed[0]?.choices[0]?.delta, { role: "assistant", content: "" })
  const deltas = parsed.flatMap((chunk) => chunk.choices.map((choice) => choice.delta))
  assert.equal(deltas.map((delta) => delta.content ?? "").join(""), "Hello world")
  assert.equal(deltas.map((delta) => delta.reasoning_content ?? "").join(""), "Plan the edit\n\nThen read")
  const calls = new Map<number, { id?: string; name?: string; arguments: string }>()
  for (const delta of deltas)
    for (const call of (delta.tool_calls ?? []) as { index: number; id?: string; function: { name?: string; arguments?: string } }[]) {
      const entry = calls.get(call.index) ?? { arguments: "" }
      if (call.id) entry.id = call.id
      if (call.function.name) entry.name = call.function.name
      entry.arguments += call.function.arguments ?? ""
      calls.set(call.index, entry)
    }
  assert.deepEqual(Object.fromEntries(calls), {
    0: { id: "call_a", name: "read", arguments: '{"path":"a.ts"}' },
    1: { id: "call_b", name: "grep", arguments: '{"pattern":"TODO"}' },
  })
  assert.deepEqual(parsed.flatMap((chunk) => chunk.choices.map((choice) => choice.finish_reason)).filter(Boolean), ["tool_calls"])
  assert.deepEqual(parsed.at(-1), {
    id: "resp_2",
    object: "chat.completion.chunk",
    created: 1766400001,
    model: "gpt-6.2-sol",
    choices: [],
    usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 120 } },
  })
  const usage = t.db.prepare("SELECT input_tokens, output_tokens, client FROM usage").get() as Record<string, unknown>
  assert.deepEqual({ ...usage }, { input_tokens: 1200, output_tokens: 300, client: "seyali" })
  const transcript = t.db.prepare("SELECT response FROM transcripts").get() as { response: string }
  assert.equal(transcript.response, 'Hello world\n[{"name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"},{"name":"grep","arguments":"{\\"pattern\\":\\"TODO\\"}"}]')
})

test("OpenAI's errors reach the client as chat completion errors with the original status", async () => {
  const t = await openai(() =>
    Response.json({ error: { message: "Invalid value for 'reasoning.effort'", type: "invalid_request_error", param: "reasoning.effort", code: "invalid_value" } }, { status: 400 }),
  )
  const refused = await t.guard(t.dev.key, "/chat/completions", CONVERSATION)
  assert.equal(refused.status, 400)
  assert.deepEqual(await refused.json(), { error: { message: "Invalid value for 'reasoning.effort'", type: "invalid_request_error", param: "reasoning.effort", code: "invalid_value" } })
  assert.equal((t.db.prepare("SELECT verdict FROM usage ORDER BY ts DESC LIMIT 1").get() as { verdict: string }).verdict, "upstream_error")

  t.state.reply = () => new Response("upstream connect error", { status: 503, headers: { "content-type": "text/plain" } })
  const down = await t.guard(t.dev.key, "/chat/completions", CONVERSATION)
  assert.equal(down.status, 503)
  assert.deepEqual(await down.json(), { error: { message: "upstream connect error", type: "upstream_error", param: null, code: null } })

  t.state.reply = () => Response.json({ ...COMPLETED, status: "failed", output: [], error: { code: "server_error", message: "The model crashed" } })
  const failed = await t.guard(t.dev.key, "/chat/completions", CONVERSATION)
  assert.equal(failed.status, 502)
  assert.match(((await failed.json()) as { error: { message: string } }).error.message, /server_error: The model crashed/)

  t.state.reply = () =>
    sse([STREAM[0] ?? {}, { type: "response.output_text.delta", delta: "Hel" }, { type: "response.failed", response: { ...COMPLETED, status: "failed", error: { code: "server_error", message: "The model crashed" } } }])
  const midStream = chunks(await (await t.guard(t.dev.key, "/chat/completions", { ...CONVERSATION, stream: true })).text())
  assert.deepEqual(JSON.parse(midStream.at(-2) ?? ""), { error: { message: "The model crashed", type: "upstream_error", param: null, code: "server_error" } })
  assert.equal(midStream.at(-1), "[DONE]")

  t.state.reply = () => sse([STREAM[0] ?? {}, { type: "response.output_text.delta", delta: "Hel" }])
  const cut = chunks(await (await t.guard(t.dev.key, "/chat/completions", { ...CONVERSATION, stream: true })).text())
  assert.match(cut.at(-2) ?? "", /ended the stream before the response was complete/)
})

test("requests the Responses API cannot express are refused before they reach OpenAI", async () => {
  const t = await openai(() => Response.json(COMPLETED))
  const before = t.network.calls.length
  const many = await t.guard(t.dev.key, "/chat/completions", { ...CONVERSATION, n: 2 })
  assert.equal(many.status, 400)
  assert.match(((await many.json()) as { error: { message: string } }).error.message, /one choice/)
  const audio = await t.guard(t.dev.key, "/chat/completions", { model: "openai/gpt-6.2-sol", messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }] })
  assert.equal(audio.status, 400)
  assert.equal(t.network.calls.slice(before).some((call) => call.url.startsWith(OPENAI)), false)
})

test("structured output, a named tool choice and files translate to their Responses forms", () => {
  const request = toResponsesRequest(
    {
      messages: [{ role: "user", content: [{ type: "file", file: { filename: "spec.pdf", file_data: "data:application/pdf;base64,AAAA" } }] }],
      tools: [READ_TOOL],
      tool_choice: { type: "function", function: { name: "read" } },
      response_format: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object" }, strict: true } },
      verbosity: "low",
      reasoning_effort: "none",
      stop: ["END"],
      seed: 7,
      parallel_tool_calls: false,
    },
    "gpt-6.2-sol",
  )
  assert.deepEqual(request, {
    model: "gpt-6.2-sol",
    store: false,
    input: [{ type: "message", role: "user", content: [{ type: "input_file", filename: "spec.pdf", file_data: "data:application/pdf;base64,AAAA" }] }],
    parallel_tool_calls: false,
    tools: [{ type: "function", name: "read", description: "Read a file", parameters: READ_TOOL.function.parameters, strict: false }],
    tool_choice: { type: "function", name: "read" },
    reasoning: { effort: "none" },
    text: { format: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true }, verbosity: "low" },
  })
})

function engineSdk() {
  const store = new URL("../../../vendor/opencode/node_modules/.bun/", import.meta.url)
  if (!existsSync(store)) return undefined
  const folder = readdirSync(store).find((name) => name.startsWith("@ai-sdk+openai-compatible@2.0.41"))
  return folder ? new URL(`${folder}/node_modules/@ai-sdk/openai-compatible/dist/index.mjs`, store).href : undefined
}

const ENGINE_SDK = engineSdk()

test("the engine's own OpenAI-compatible client reads the translated stream and reply", { skip: ENGINE_SDK ? false : "the engine's node_modules are not installed" }, async () => {
  const t = await openai((body) => (body.stream ? sse(STREAM) : Response.json(COMPLETED)))
  const sdk = (await import(ENGINE_SDK ?? "")) as {
    createOpenAICompatible: (options: Record<string, unknown>) => { chatModel: (id: string) => { doStream: (options: unknown) => Promise<{ stream: ReadableStream<Record<string, unknown>> }>; doGenerate: (options: unknown) => Promise<Record<string, unknown>> } }
  }
  const provider = sdk.createOpenAICompatible({
    name: "seyali",
    baseURL: "http://guard.test/v1",
    apiKey: t.dev.key,
    includeUsage: true,
    fetch: (input: string, init: RequestInit) => t.app.request(String(input).replace("http://guard.test", ""), init, { incoming: { socket: { remoteAddress: "10.0.0.1" } } }),
  })
  const model = provider.chatModel("openai/gpt-6.2-sol")
  const call = {
    prompt: [{ role: "user", content: [{ type: "text", text: "Fix auth.ts" }] }],
    tools: [{ type: "function", name: "read", description: "Read a file", inputSchema: READ_TOOL.function.parameters }],
    providerOptions: { seyali: { reasoningEffort: "high" } },
    maxOutputTokens: 1600,
  }

  const { stream } = await model.doStream(call)
  assert.deepEqual(t.sent().reasoning, { effort: "high" }, "no reasoning summary, which OpenAI refuses for unverified organizations")
  const parts: Record<string, unknown>[] = []
  for await (const part of stream) parts.push(part)
  assert.equal(parts.filter((part) => part.type === "error").length, 0)
  assert.equal(parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join(""), "Hello world")
  assert.equal(parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta).join(""), "Plan the edit\n\nThen read")
  assert.deepEqual(
    parts.filter((part) => part.type === "tool-call").map((part) => [part.toolCallId, part.toolName, part.input]),
    [["call_a", "read", '{"path":"a.ts"}'], ["call_b", "grep", '{"pattern":"TODO"}']],
  )
  const finish = parts.find((part) => part.type === "finish") as { finishReason: { unified: string }; usage: { inputTokens: { total: number; cacheRead: number }; outputTokens: { total: number; reasoning: number } } }
  assert.equal(finish.finishReason.unified, "tool-calls")
  assert.deepEqual([finish.usage.inputTokens.total, finish.usage.inputTokens.cacheRead, finish.usage.outputTokens.total, finish.usage.outputTokens.reasoning], [1200, 1000, 300, 120])

  const generated = (await model.doGenerate(call)) as { content: { type: string }[]; finishReason: { unified: string } }
  assert.deepEqual(generated.content.map((part) => part.type), ["text", "reasoning", "tool-call", "tool-call"])
  assert.equal(generated.finishReason.unified, "tool-calls")
})
