import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { serve } from "../../seyali-admin/node_modules/@hono/node-server/dist/index.mjs"
import { issueKey } from "../../seyali-admin/src/identity.ts"
import { isRecord, record } from "../../seyali-admin/src/json.ts"
import { writePolicy } from "../../seyali-admin/src/policy.ts"
import { updateSettings } from "../../seyali-admin/src/settings.ts"
import { automationSetup, UPSTREAM } from "../../seyali-admin/test/helpers.ts"

const port = Number.parseInt(process.env.PORT ?? "8797", 10)
const origin = `http://127.0.0.1:${port}`
const root = mkdtempSync(path.join(tmpdir(), "seyali-windows-live-"))
const handoffEngine = process.env.SEYALI_HANDOFF_ENGINE?.trim() ?? ""

type Chunk = Record<string, unknown>

function stream(chunks: Chunk[]) {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")
  return new Response(`${body}data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

function reply(text: string): Chunk[] {
  return [{ choices: [{ index: 0, delta: { role: "assistant", content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
}

function toolCall(id: string, command: string): Chunk[] {
  return [
    { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "shell", arguments: JSON.stringify({ command, description: "Print a greeting" }) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]
}

function contentText(content: unknown) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("")
}

function hasImage(content: unknown) {
  return Array.isArray(content) && content.some((part) => isRecord(part) && (part.type === "image_url" || part.type === "image"))
}

const t = automationSetup(
  handoffEngine
    ? { handoff: { root: path.join(root, "console"), bin: handoffEngine, consoleUrl: origin, pollMs: 200, stepWaitMs: 8_000, settleWaitMs: 8_000 } }
    : {},
)
updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: origin } })
writePolicy(t.db, "agent", { type: "org" }, { mcp: { allowedServers: ["echo"] } })

t.network.handlers.push((url, _init, body) => {
  if (url !== `${UPSTREAM}/chat/completions`) return undefined
  const sent = record(body)
  const messages = Array.isArray(sent.messages) ? sent.messages : []
  const users = messages.filter((message) => isRecord(message) && message.role === "user")
  const last = users.at(-1)
  const text = isRecord(last) ? contentText(last.content) : ""
  const ranTool = messages.some((message) => isRecord(message) && message.role === "tool")
  if (sent.stream !== true) return Response.json({ id: "c1", model: sent.model, choices: [{ index: 0, message: { role: "assistant", content: "Windows test" } }] })
  if (isRecord(last) && hasImage(last.content)) return stream(reply("I can see the image you attached."))
  if (text.includes("use a tool")) return stream(ranTool ? reply("All done.") : toolCall("call_win1", "echo hello-from-windows"))
  if (text.includes("Continue where you left off")) return stream(reply("Back on this PC, all done."))
  return stream(reply("Hello **from** the mock model."))
})

if (handoffEngine) await t.services.handoff.start()
const ticker = handoffEngine ? setInterval(() => void t.services.handoff.tick().catch((error: unknown) => console.error("tick", error)), 1_000) : undefined
const dev = t.member("dev@paraframes.org")
const cookie = `seyali_session=${issueKey(t.db, { memberId: dev.record.id, kind: "session", name: "console" }).secret}`
const server = serve({ fetch: t.app.fetch, port, hostname: "127.0.0.1" })

process.stdout.write(
  [`SEYALI_TEST_CONSOLE_URL=${origin}`, `SEYALI_TEST_CONSOLE_COOKIE=${cookie}`, `SEYALI_TEST_CONSOLE_KEY=${dev.key}`, `SEYALI_TEST_ROOT=${root}`].join("\n") + "\n",
)

const stop = () => {
  if (ticker) clearInterval(ticker)
  const done = () => {
    server.close()
    rmSync(root, { recursive: true, force: true })
    process.exit(0)
  }
  if (handoffEngine) void t.services.handoff.stop().finally(done)
  else done()
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
