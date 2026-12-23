import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, request as forward, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { openDb } from "../../seyali-admin/src/db.ts"
import { createMember, issueKey } from "../../seyali-admin/src/identity.ts"
import { createProvider } from "../../seyali-admin/src/providers.ts"
import { updateSettings } from "../../seyali-admin/src/settings.ts"

const BIN = process.env.SEYALI_RESTART_ENGINE?.trim() ?? ""
if (!BIN) throw new Error("Set SEYALI_RESTART_ENGINE to a seyali binary")
const port = Number.parseInt(process.env.PORT ?? "8795", 10)
const root = mkdtempSync(path.join(tmpdir(), "seyali-restart-live-"))
const admin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../seyali-admin")
const dbPath = path.join(root, "console", "seyali-admin.db")
mkdirSync(path.dirname(dbPath), { recursive: true })

const setupDb = openDb(dbPath)
updateSettings(setupDb, { domains: ["paraframes.org"] })
updateSettings(setupDb, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: "https://seyali-admin.internal.paraframes.org" } })
createProvider(setupDb, { name: "Upstream", kind: "openai", baseURL: "http://127.0.0.1:9/v1", apiKey: "upstream-secret" })
const member = createMember(setupDb, { email: "dev@paraframes.org" }, ["paraframes.org"])
const key = issueKey(setupDb, { memberId: member.id, kind: "personal", name: "restart-live" }).secret
setupDb.close()

async function body(request: IncomingMessage) {
  let text = ""
  for await (const chunk of request) text += String(chunk)
  return text
}

const model: Server = createServer((request, response) => {
  void (async () => {
    await body(request)
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }))
    if (url.pathname === "/seyali/v1/policy") return response.end(JSON.stringify({ policies: [], defaultModel: "mock-model" }))
    if (url.pathname !== "/v1/chat/completions") {
      response.writeHead(404)
      return response.end("not found")
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const chunk of [{ choices: [{ index: 0, delta: { role: "assistant", content: "Done from the mock model." } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }])
      response.write(`data: ${JSON.stringify(chunk)}\n\n`)
    response.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`)
  })()
})
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve))
const modelAddress = model.address()
const modelUrl = `http://127.0.0.1:${modelAddress !== null && typeof modelAddress === "object" ? modelAddress.port : 0}`

let consolePort = 0
let child: ChildProcess | null = null
let restarts = 0

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const address = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return address !== null && typeof address === "object" ? address.port : 0
}

async function startConsole() {
  consolePort = await freePort()
  const started = spawn(process.execPath, [path.join(admin, "bin/seyali-admin.ts"), "serve"], {
    cwd: admin,
    env: {
      ...process.env,
      SEYALI_ADMIN_DB: dbPath,
      PORT: String(consolePort),
      HOST: "127.0.0.1",
      SEYALI_HANDOFF_ROOT: path.join(root, "console", "handoff"),
      SEYALI_WORKER_BIN: BIN,
      SEYALI_WORKER_ROOT: path.join(root, "console", "worker"),
      SEYALI_WORKER_CONSOLE_URL: `http://127.0.0.1:${port}`,
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  child = started
  await new Promise<void>((resolve, reject) => {
    let pending = ""
    started.stdout?.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8")
      if (pending.includes("Seyali Admin Console on")) resolve()
    })
    started.once("exit", (code) => reject(new Error(`the console exited with ${code}`)))
  })
}

async function stopConsole() {
  const running = child
  child = null
  if (!running || running.exitCode !== null) return
  const asked = Date.now()
  await new Promise<void>((resolve) => {
    const kill = setTimeout(() => running.kill("SIGKILL"), 10_000)
    running.once("exit", (code, signal) => {
      clearTimeout(kill)
      process.stderr.write(`console stopped in ${Date.now() - asked} ms (${signal ?? code})\n`)
      resolve()
    })
    running.kill("SIGTERM")
  })
}

function badGateway(response: ServerResponse) {
  if (response.headersSent) return response.destroy()
  response.writeHead(502, { "content-type": "text/plain" })
  response.end("")
}

const proxy: Server = createServer((incoming, response) => {
  if (child === null) return badGateway(response)
  const outgoing = forward({ host: "127.0.0.1", port: consolePort, method: incoming.method, path: incoming.url, headers: incoming.headers }, (upstream) => {
    response.writeHead(upstream.statusCode ?? 502, upstream.headers)
    upstream.pipe(response)
    upstream.once("error", () => response.destroy())
    upstream.once("aborted", () => response.destroy())
  })
  outgoing.once("error", (error) => {
    process.stderr.write(`proxy: ${error.message}\n`)
    badGateway(response)
  })
  response.once("close", () => {
    if (!response.writableFinished) outgoing.destroy()
  })
  incoming.pipe(outgoing)
})

const control: Server = createServer((incoming, response) => {
  void (async () => {
    await body(incoming)
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1")
    if (incoming.method !== "POST" || url.pathname !== "/restart") {
      response.writeHead(404)
      return response.end("")
    }
    const downMs = Number.parseInt(url.searchParams.get("downMs") ?? "2000", 10)
    await stopConsole()
    if (url.searchParams.get("forget") === "1") {
      const db = openDb(dbPath)
      db.prepare("DELETE FROM remote_session_holders").run()
      db.close()
    }
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(downMs) ? downMs : 2000))
    await startConsole()
    restarts += 1
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ restarts }))
  })()
})

await startConsole()
await new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve))
await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve))
const controlAddress = control.address()
const controlUrl = `http://127.0.0.1:${controlAddress !== null && typeof controlAddress === "object" ? controlAddress.port : 0}`

const mac = path.join(root, "mac")
for (const name of ["home", "tmp", "config", "data", "state", "cache"]) mkdirSync(path.join(mac, name), { recursive: true })
const folders = path.join(root, "folders", "cybersec")
mkdirSync(folders, { recursive: true })
const password = randomBytes(18).toString("base64url")
const engine = spawn(BIN, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd: mac,
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.join(mac, "home"),
    TMPDIR: path.join(mac, "tmp"),
    XDG_CONFIG_HOME: path.join(mac, "config"),
    XDG_DATA_HOME: path.join(mac, "data"),
    XDG_STATE_HOME: path.join(mac, "state"),
    XDG_CACHE_HOME: path.join(mac, "cache"),
    PARAFRAMES_MODEL_BASE_URL: `${modelUrl}/v1`,
    PARAFRAMES_MODEL_API_KEY: "sk-mac",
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
  engine.once("exit", (code) => reject(new Error(`the Mac engine exited with ${code}`)))
})

process.stdout.write(
  [
    `SEYALI_TEST_CONSOLE_URL=http://127.0.0.1:${port}`,
    `SEYALI_TEST_CONSOLE_KEY=${key}`,
    `SEYALI_TEST_ENGINE_URL=${engineUrl}`,
    `SEYALI_TEST_ENGINE_PASSWORD=${password}`,
    `SEYALI_TEST_DIRECTORY=${folders}`,
    `SEYALI_TEST_CONSOLE_RESTART=${controlUrl}/restart`,
  ].join("\n") + "\n",
)

const stop = () => {
  engine.stdin.end()
  engine.kill("SIGTERM")
  void stopConsole().finally(() => {
    proxy.close()
    control.close()
    model.close()
    rmSync(root, { recursive: true, force: true })
    process.exit(0)
  })
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
