import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { serve } from "../../seyali-admin/node_modules/@hono/node-server/dist/index.mjs"
import { isRecord, record } from "../../seyali-admin/src/json.ts"
import { automationSetup } from "../../seyali-admin/test/helpers.ts"

const BIN = process.env.SEYALI_HANDOFF_ENGINE?.trim() ?? ""
if (!BIN) throw new Error("Set SEYALI_HANDOFF_ENGINE to a seyali binary")
const modelHost = process.env.SEYALI_TEST_MODEL_HOST?.trim() || "127.0.0.1"
const port = Number.parseInt(process.env.PORT ?? "8798", 10)
const root = mkdtempSync(path.join(tmpdir(), "seyali-windows-handoff-live-"))

async function body(request: IncomingMessage) {
  let text = ""
  for await (const chunk of request) text += String(chunk)
  return text
}

function toolCall(id: string, command: string) {
  return [
    { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "shell", arguments: JSON.stringify({ command, description: "Change the files" }) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]
}

function reply(text: string) {
  return [{ choices: [{ index: 0, delta: { role: "assistant", content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
}

function lastUserText(messages: unknown[]) {
  const users = messages.filter((message) => isRecord(message) && message.role === "user")
  const last = users.at(-1)
  if (!isRecord(last)) return ""
  if (typeof last.content === "string") return last.content
  return Array.isArray(last.content) ? last.content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("") : ""
}

const model: Server = createServer((request, response) => {
  void (async () => {
    const text = await body(request)
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }))
    if (url.pathname === "/seyali/v1/policy") return response.end(JSON.stringify({ policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }], defaultModel: "mock-model" }))
    if (url.pathname !== "/v1/chat/completions") {
      response.writeHead(404)
      return response.end("not found")
    }
    const sent = record(JSON.parse(text))
    const messages = Array.isArray(sent.messages) ? sent.messages : []
    const tools = messages.filter((message) => isRecord(message) && message.role === "tool").length
    const pc = (request.headers.authorization ?? "") === "Bearer sk-pc"
    const user = lastUserText(messages)
    let chunks: unknown[] | null
    if (pc && user.startsWith("Continue where you left off")) chunks = reply("Back on the PC, all done.")
    else if (pc) chunks = tools === 0 ? toolCall("call_pc1", "printf 'pc step\\n' > step1.txt") : null
    else chunks = tools === 1 ? toolCall("call_cloud1", "printf 'cloud\\n' > out.txt && printf 'export const version = 2\\n' > src/app.ts && printf 'cloud readme\\n' > README.md") : null
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (!chunks) {
      const keep = setInterval(() => response.write(": waiting\n\n"), 1_000)
      request.once("close", () => clearInterval(keep))
      return
    }
    for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
    response.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`)
  })()
})
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve))
const address = model.address()
const modelUrl = `http://${modelHost}:${address !== null && typeof address === "object" ? address.port : 0}`

const t = automationSetup({ handoff: { root: path.join(root, "console"), bin: BIN, consoleUrl: modelUrl, pollMs: 200, stepWaitMs: 8_000, settleWaitMs: 8_000 } })
await t.services.handoff.start()
const dev = t.member("dev@paraframes.org")
const ticker = setInterval(() => void t.services.handoff.tick().catch((error: unknown) => console.error("tick", error)), 1_000)
const server = serve({ fetch: t.app.fetch, port, hostname: "127.0.0.1" })

const pc = path.join(root, "pc")
for (const name of ["home", "tmp", "config", "data", "state", "cache"]) mkdirSync(path.join(pc, name), { recursive: true })
const password = randomBytes(18).toString("base64url")
const engine = spawn(BIN, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd: pc,
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.join(pc, "home"),
    TMPDIR: path.join(pc, "tmp"),
    XDG_CONFIG_HOME: path.join(pc, "config"),
    XDG_DATA_HOME: path.join(pc, "data"),
    XDG_STATE_HOME: path.join(pc, "state"),
    XDG_CACHE_HOME: path.join(pc, "cache"),
    PARAFRAMES_MODEL_BASE_URL: `${modelUrl}/v1`,
    PARAFRAMES_MODEL_API_KEY: "sk-pc",
    OPENCODE_SERVER_PASSWORD: password,
  },
  stdio: ["pipe", "pipe", "inherit"],
})
const engineUrl = await new Promise<string>((resolve, reject) => {
  let pending = ""
  engine.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8")
    const found = /"url"\s*:\s*"([^"]+)"/.exec(pending) ?? /listening on (\S+)/.exec(pending)
    if (found?.[1]) resolve(found[1])
  })
  engine.once("exit", (code) => reject(new Error(`the PC engine exited with ${code}`)))
})

process.stdout.write(
  [
    "SEYALI_TEST_HANDOFF=1",
    `SEYALI_TEST_CONSOLE_URL=http://127.0.0.1:${port}`,
    `SEYALI_TEST_CONSOLE_KEY=${dev.key}`,
    `SEYALI_TEST_ENGINE_URL=${engineUrl}`,
    `SEYALI_TEST_ENGINE_PASSWORD=${password}`,
    `SEYALI_TEST_DIRECTORY=${path.join(root, "folders")}`,
  ].join("\n") + "\n",
)
mkdirSync(path.join(root, "folders"), { recursive: true })

const stop = () => {
  clearInterval(ticker)
  engine.stdin.end()
  engine.kill("SIGTERM")
  void t.services.handoff.stop().finally(() => {
    server.close()
    model.close()
    rmSync(root, { recursive: true, force: true })
    process.exit(0)
  })
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
