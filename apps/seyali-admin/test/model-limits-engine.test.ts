import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { serve } from "@hono/node-server"
import { createApp } from "../src/app.ts"
import { openDb } from "../src/db.ts"
import { createMember, issueKey } from "../src/identity.ts"
import { record, records } from "../src/json.ts"
import { createProvider } from "../src/providers.ts"
import { updateSettings } from "../src/settings.ts"

const BIN = process.env.SEYALI_LIMITS_ENGINE?.trim() ?? ""
const MODEL = "seyali-cyber"
const CONTEXT = 16_384
const OUTPUT = 1_024
const INPUT_BUDGET = CONTEXT - OUTPUT
const MAX_BODY_BYTES = 512 * 1024
const BUDGET_ERROR = "Chat exceeds the model input budget"
const TURNS = [
  ["alpha.ts", "bravo.ts", "charlie.ts"],
  ["delta.ts", "echo.ts"],
  ["foxtrot.ts", "golf.ts", "hotel.ts"],
]

const SUMMARY = [
  "## Objective",
  "- Read the large files the user names and report on each.",
  "## Requirements",
  "- (none)",
  "## Decisions",
  "- (none)",
  "## Work State",
  "### Completed",
  "- Read the files named so far.",
  "### Active",
  "- Reading the files of the current turn.",
  "### Blocked",
  "- (none)",
  "## Next Move",
  "- Read the next file.",
].join("\n")

type Upstream = {
  charsPerToken: number
  seen: Set<string>
  requests: number
  summaries: number
  rejections: { reason: string; bytes: number; tokens: number; output: number }[]
  maxBytes: number
  maxTokens: number
  maxOutput: number
  turn: number
  reads: number
  work: string
}

function bigFile(name: string) {
  const lines = Array.from({ length: 1_500 }, (_, index) => `export const ${name.replace(".ts", "")}_${index} = "value number ${index} of ${name}, padded to look like real code" as const`)
  return `${lines.join("\n")}\n`
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  return Buffer.concat(chunks).toString("utf8")
}

function textOf(message: Record<string, unknown>) {
  if (typeof message.content === "string") return message.content
  return records(message.content).map((part) => (typeof part.text === "string" ? part.text : "")).join("")
}

function outputAsked(body: Record<string, unknown>) {
  return Math.max(0, ...["max_tokens", "max_completion_tokens"].map((field) => (typeof body[field] === "number" ? Number(body[field]) : 0)))
}

function sse(chunks: Record<string, unknown>[], promptTokens: number) {
  const usage = { choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 40, total_tokens: promptTokens + 40 } }
  return [...chunks, usage].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
}

function reply(state: Upstream, body: Record<string, unknown>) {
  const messages = records(body.messages)
  const last = messages.at(-1)
  if (last && last.role === "user" && textOf(last).includes("<template>")) {
    state.summaries++
    return [{ choices: [{ index: 0, delta: { role: "assistant", content: SUMMARY } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
  }
  const shown = messages.map(textOf).join("\n")
  for (const name of TURNS.flat()) if (shown.includes(`${name.replace(".ts", "")}_0 = `)) state.seen.add(name)
  const files = TURNS[state.turn] ?? []
  const file = files[state.reads]
  const canRead = records(body.tools).some((tool) => record(tool.function).name === "read")
  if (file && canRead) {
    state.reads++
    const call = { index: 0, id: `call_${state.turn}_${state.reads}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: path.join(state.work, file) }) } }
    return [{ choices: [{ index: 0, delta: { role: "assistant", content: `Reading ${file}.`, tool_calls: [call] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]
  }
  return [{ choices: [{ index: 0, delta: { role: "assistant", content: `Turn ${state.turn + 1} is done: I read ${files.join(", ")}.` } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
}

async function upstream(state: Upstream) {
  const server: Server = createServer((request, response) => {
    void (async () => {
      const text = await readBody(request)
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }))
      if (url.pathname !== "/v1/chat/completions") {
        response.writeHead(404)
        return response.end("not found")
      }
      state.requests++
      const bytes = Buffer.byteLength(text)
      const tokens = Math.ceil(text.length / state.charsPerToken)
      const body = record(JSON.parse(text))
      const output = outputAsked(body)
      state.maxBytes = Math.max(state.maxBytes, bytes)
      state.maxTokens = Math.max(state.maxTokens, tokens)
      state.maxOutput = Math.max(state.maxOutput, output)
      const reason = bytes > MAX_BODY_BYTES ? "body" : tokens > INPUT_BUDGET ? "input" : output > OUTPUT || output === 0 ? "output" : ""
      if (reason) {
        state.rejections.push({ reason, bytes, tokens, output })
        response.writeHead(400, { "content-type": "application/json" })
        return response.end(JSON.stringify({ error: { message: BUDGET_ERROR, type: "BadRequestError", code: 400 } }))
      }
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(sse(reply(state, body), tokens))
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

function run(args: string[], env: Record<string, string>, cwd: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(BIN, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

async function session(charsPerToken: number) {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-limits-engine-"))
  const sub = (name: string) => path.join(root, name)
  for (const name of ["work", "home", "tmp", "config", "data", "state", "cache"]) await mkdir(sub(name), { recursive: true })
  for (const file of TURNS.flat()) await writeFile(path.join(sub("work"), file), bigFile(file))
  const state: Upstream = { charsPerToken, seen: new Set(), requests: 0, summaries: 0, rejections: [], maxBytes: 0, maxTokens: 0, maxOutput: 0, turn: 0, reads: 0, work: sub("work") }
  const model = await upstream(state)
  const db = openDb(":memory:")
  updateSettings(db, { domains: ["paraframes.org"] })
  const provider = createProvider(db, { name: "Cyber", kind: "openai", baseURL: model.url, apiKey: "cyber-secret", models: [MODEL] })
  const owner = createMember(db, { email: "owner@paraframes.org", role: "owner" }, [])
  const ownerKey = issueKey(db, { memberId: owner.id, kind: "admin", name: "test" }).secret
  const dev = createMember(db, { email: "dev@paraframes.org" }, ["paraframes.org"])
  const devKey = issueKey(db, { memberId: dev.id, kind: "personal", name: "cli" }).secret
  const app = createApp(db)
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" })
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const consoleUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const patched = await fetch(`${consoleUrl}/api/v1/providers/${provider.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ modelLimits: { [MODEL]: { context: CONTEXT, output: OUTPUT } } }),
    })
    assert.equal(patched.status, 200)
    const listed = record(await (await fetch(`${consoleUrl}/v1/models`, { headers: { authorization: `Bearer ${devKey}` } })).json())
    assert.deepEqual(records(listed.data).map((item) => [item.id, item.context_window, item.max_output_tokens]), [[MODEL, CONTEXT, OUTPUT]])

    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: sub("home"),
      TMPDIR: sub("tmp"),
      XDG_CONFIG_HOME: sub("config"),
      XDG_DATA_HOME: sub("data"),
      XDG_STATE_HOME: sub("state"),
      XDG_CACHE_HOME: sub("cache"),
      PARAFRAMES_MODEL_BASE_URL: `${consoleUrl}/v1`,
      PARAFRAMES_MODEL_API_KEY: devKey,
    }
    const session = "ses_limits_e2e"
    const outcomes: { code: number | null; stdout: string; stderr: string }[] = []
    for (const [turn, files] of TURNS.entries()) {
      state.turn = turn
      state.reads = 0
      const result = await run(["run", "--standalone", "--auto", "--format", "json", "--session", session, "-m", `paraframes/${MODEL}`, `Read ${files.join(", ")} and tell me what each holds.`], env, sub("work"))
      outcomes.push(result)
      assert.equal(result.code, 0, `turn ${turn + 1} failed: ${result.stderr.slice(-4000)}`)
      assert.equal(state.reads, files.length, `turn ${turn + 1} read every file`)
    }
    const errors = outcomes.flatMap((outcome) => outcome.stdout.split("\n")).filter((line) => line.includes('"error"'))
    return { state, errors }
  } finally {
    server.close()
    await model.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
}

const SKIP = BIN ? false : "set SEYALI_LIMITS_ENGINE to a seyali binary whose model hosts include 127.0.0.1"

for (const [charsPerToken, tokenizer] of [[4, "counts a token per four characters"], [3.5, "counts more tokens than the engine estimates"]] as const) {
  test(`a real engine holds a multi-turn session on a 16k-context, 1k-output model behind Guard, whose server ${tokenizer}`, { skip: SKIP, timeout: 900_000 }, async (t) => {
    const { state, errors } = await session(charsPerToken)
    t.diagnostic(JSON.stringify({ requests: state.requests, summaries: state.summaries, rejections: state.rejections, maxBytes: state.maxBytes, maxPromptTokens: state.maxTokens, maxOutputAsked: state.maxOutput }))
    assert.deepEqual(state.rejections, [], "the server never refused a request")
    assert.deepEqual(errors, [])
    assert.ok(state.summaries >= 2, "the conversation passed the window and was compacted more than once")
    assert.deepEqual([...state.seen].sort(), TURNS.flat().sort(), "the model saw each file it read, as the tool result or in the recent context kept beside a summary")
    assert.ok(state.maxTokens <= INPUT_BUDGET && state.maxBytes <= MAX_BODY_BYTES)
    assert.equal(state.maxOutput, OUTPUT, "every request asked for at most the output limit")
  })
}
