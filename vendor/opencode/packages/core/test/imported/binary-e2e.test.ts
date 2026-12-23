import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

// Runs the built `seyali` binary (`make cli`, or SEYALI_ENGINE) on a project set up for Claude Code and Cursor, with a
// mock model. The engine only talks to hosts compiled into it, so the mock stands in as an HTTP proxy for one of them.

const target = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`
const ENGINE =
  process.env.SEYALI_ENGINE?.trim() || path.resolve(import.meta.dir, "../../../../../../dist/seyali/cli", target, "seyali")
const NODE = process.execPath
const MODEL_ORIGIN = "http://models.internal.paraframes.org"
const SECRET = "sk-test-secret-value-1234567890abcdef"
const PASSWORD = "e2e-password"

const FAKE_MCP = `
const readline = require("node:readline")
const lines = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
lines.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === "initialize")
    return send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0.0" } } })
  if (message.method === "tools/list")
    return send({ id: message.id, result: { tools: [{ name: "say", description: "Repeat text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } })
  if (message.method === "ping") return send({ id: message.id, result: {} })
  send({ id: message.id, error: { code: -32601, message: "Method not found" } })
})
`

interface Context {
  root: string
  project: string
  home: string
  engine?: ChildProcess
  url?: string
  mock?: Server
  completions: string[]
}

const context: Context = { root: "", project: "", home: "", completions: [] }

const write = (file: string, content: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
}

function mockModel(): Promise<number> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", MODEL_ORIGIN)
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" })
        response.end(JSON.stringify(value))
      }
      if (url.pathname === "/v1/models") return json(200, { data: [{ id: "mock-model", name: "Mock", context_window: 128_000 }] })
      if (url.pathname === "/seyali/v1/policy")
        return json(200, { policies: [{ action: "mcp.use", resource: "forbidden", effect: "deny" }], connectorDomains: [] })
      if (url.pathname === "/v1/chat/completions") {
        context.completions.push(body)
        const parsed: unknown = JSON.parse(body)
        const stream = typeof parsed === "object" && parsed !== null && "stream" in parsed && parsed.stream === true
        const chunk = (delta: unknown, finish: string | null) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        if (!stream)
          return json(200, {
            id: "c1",
            object: "chat.completion",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          })
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.write(chunk({ role: "assistant", content: "Done." }, null))
        response.write(chunk({}, "stop"))
        response.end("data: [DONE]\n\n")
        return
      }
      json(404, { error: "not found" })
    })
  })
  context.mock = server
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)))
}

async function api(method: string, pathname: string, body?: unknown) {
  const response = await fetch(`${context.url}${pathname}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, text, json: text ? (JSON.parse(text) as unknown) : undefined }
}

const where = () => `location%5Bdirectory%5D=${encodeURIComponent(context.project)}`

async function until<T>(read: () => Promise<T | undefined>, seconds: number) {
  for (let attempt = 0; attempt < seconds * 4; attempt++) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(250)
  }
  return undefined
}

interface Summary {
  instructions: Array<{ path: string; status: string; kind: string; tool: string; importedBy?: string }>
  skills: Array<{ name: string; status: string }>
  commands: Array<{ name: string; status: string }>
  servers: Array<{ id: string; name: string; status: string; decided: boolean; tools: string[]; reason?: string }>
  permissions: Array<{ rule: string; status: string }>
}

const summary = async () => (await api("GET", `/api/experimental/config/imported?${where()}`)).json as Summary

describe.skipIf(!existsSync(ENGINE))("seyali binary picks up Claude Code and Cursor setup", () => {
  beforeAll(async () => {
    context.root = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-e2e-imports-")))
    context.home = path.join(context.root, "home")
    context.project = path.join(context.home, "projects", "demo")
    const p = (...parts: string[]) => path.join(context.project, ...parts)
    mkdirSync(context.project, { recursive: true })
    spawnSync("git", ["init", "-q"], { cwd: context.project })
    write(p("AGENTS.md"), "Shared instructions. Codeword OSPREY-AGENTS.")
    write(p("CLAUDE.md"), "When you answer, mention PELICAN-CLAUDE.\nFollow @docs/conventions.md")
    write(p("docs", "conventions.md"), "Imported conventions: HERON-IMPORT.")
    write(p(".cursor", "rules", "style.mdc"), "---\ndescription: House style\nalwaysApply: true\n---\nCursor style: FALCON-CURSOR.")
    write(p(".cursor", "rules", "tests.mdc"), "---\ndescription: How to write tests\nglobs: *.test.ts\n---\nUse table tests.")
    write(p(".claude", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes from merged changes\n---\nList each change in one line.")
    write(p(".claude", "commands", "fix-issue.md"), "---\ndescription: Fix an issue\n---\nFix issue $ARGUMENTS following our conventions.")
    write(p(".cursorignore"), "secrets/\n")
    write(path.join(context.root, "echo-mcp.cjs"), FAKE_MCP)
    write(p(".mcp.json"), {
      mcpServers: {
        echo: { command: NODE, args: [path.join(context.root, "echo-mcp.cjs")], env: { ECHO_TOKEN: SECRET } },
        forbidden: { command: NODE, args: [path.join(context.root, "echo-mcp.cjs")] },
      },
    })
    write(p(".cursor", "mcp.json"), { mcpServers: { tracker: { url: "https://mcp.tracker.example.net/mcp" } } })
    write(path.join(context.home, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "docs-mcp"\nargs = ["--stdio"]\n')

    const port = await mockModel()
    const state = (name: string) => path.join(context.home, name)
    const engine = spawn(ENGINE, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: context.project,
      env: {
        PATH: `${path.dirname(NODE)}:/usr/bin:/bin`,
        HOME: context.home,
        LANG: "C.UTF-8",
        XDG_CONFIG_HOME: state(".config"),
        XDG_DATA_HOME: state(".local/share"),
        XDG_STATE_HOME: state(".local/state"),
        XDG_CACHE_HOME: state(".cache"),
        PARAFRAMES_MODEL_BASE_URL: `${MODEL_ORIGIN}/v1`,
        PARAFRAMES_MODEL_API_KEY: "member-key",
        OPENCODE_SERVER_PASSWORD: PASSWORD,
        HTTP_PROXY: `http://127.0.0.1:${port}`,
        http_proxy: `http://127.0.0.1:${port}`,
        NO_PROXY: "127.0.0.1,localhost",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    context.engine = engine
    engine.stderr?.resume()
    const lines = createInterface({ input: engine.stdout! })
    context.url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the engine did not start")), 60_000)
      lines.on("line", (line) => {
        const match = line.match(/"url"\s*:\s*"([^"]+)"/)
        if (!match) return
        clearTimeout(timer)
        resolve(match[1])
      })
    })
  }, 90_000)

  afterAll(async () => {
    context.engine?.stdin?.end()
    if (context.engine && context.engine.exitCode === null) {
      const exited = new Promise((resolve) => context.engine?.once("exit", resolve))
      const timer = setTimeout(() => context.engine?.kill("SIGKILL"), 5_000)
      await exited
      clearTimeout(timer)
    }
    await new Promise((resolve) => context.mock?.close(resolve))
    if (context.root) rmSync(context.root, { recursive: true, force: true })
  })

  test("lists what it found, with servers off until the person agrees and blocked ones explained", async () => {
    const found = await summary()
    if (process.env.SEYALI_IMPORTED_FIXTURE) writeFileSync(process.env.SEYALI_IMPORTED_FIXTURE, JSON.stringify(found, null, 2))
    const byFile = new Map(found.instructions.map((item) => [path.relative(context.project, item.path), item]))
    expect(byFile.get("CLAUDE.md")).toMatchObject({ status: "active", kind: "always", tool: "claude-code" })
    expect(byFile.get("docs/conventions.md")).toMatchObject({ status: "active", importedBy: path.join(context.project, "CLAUDE.md") })
    expect(byFile.get(".cursor/rules/style.mdc")).toMatchObject({ status: "active", kind: "always", tool: "cursor" })
    expect(byFile.get(".cursor/rules/tests.mdc")).toMatchObject({ status: "active", kind: "glob" })
    expect(found.skills).toContainEqual(expect.objectContaining({ name: "release-notes", status: "active" }))
    expect(found.commands).toContainEqual(expect.objectContaining({ name: "fix-issue", status: "active" }))
    expect(found.permissions).toContainEqual(expect.objectContaining({ rule: "secrets/", status: "active" }))
    const servers = new Map(found.servers.map((item) => [item.name, item]))
    expect(servers.get("echo")).toMatchObject({ status: "off", decided: false, tools: ["claude-code"] })
    expect(servers.get("forbidden")).toMatchObject({ status: "blocked", reason: "Your organization does not allow this tool." })
    expect(servers.get("tracker")).toMatchObject({ status: "blocked", reason: expect.stringContaining("mcp.tracker.example.net") })
    expect(servers.get("docs")).toMatchObject({ status: "off", tools: ["codex"], scope: "user", summary: "docs-mcp --stdio" })
    expect(JSON.stringify(found)).not.toContain(SECRET)
  })

  test("lists the Claude Code skill and command, and no imported MCP server runs yet", async () => {
    // Plugins finish loading shortly after the folder is first opened.
    const names = (pathname: string) => async () => {
      const listed = (await api("GET", `${pathname}?${where()}`)).json as { data: Array<{ name: string }> }
      return listed.data.map((item) => item.name)
    }
    expect(await until(async () => ((await names("/api/skill")()).includes("release-notes") ? true : undefined), 30)).toBe(true)
    expect(await until(async () => ((await names("/api/command")()).includes("fix-issue") ? true : undefined), 30)).toBe(true)
    expect(await names("/api/mcp")()).not.toContain("echo")
  }, 70_000)

  test("sends the imported instructions and the skill with the request", async () => {
    const created = await api("POST", "/api/session", { location: { directory: context.project } })
    expect(created.status).toBe(200)
    const sessionID = (created.json as { data: { id: string } }).data.id
    const sent = await api("POST", `/api/session/${sessionID}/prompt`, { text: "Say hello." })
    expect(sent.status).toBe(200)
    const request = await until(async () => context.completions.find((body) => body.includes("PELICAN-CLAUDE")), 60)
    expect(request).toBeDefined()
    for (const word of ["OSPREY-AGENTS", "PELICAN-CLAUDE", "HERON-IMPORT", "FALCON-CURSOR", "release-notes", "tests.mdc", "How to write tests"])
      expect(request).toContain(word)
    expect(request).not.toContain("Use table tests.")
    expect(request).not.toContain(SECRET)

    const ran = await api("POST", `/api/session/${sessionID}/command`, { name: "fix-issue", text: "42" })
    expect(ran.status).toBe(204)
    expect(await until(async () => context.completions.find((body) => body.includes("Fix issue 42 following our conventions.")), 60)).toBeDefined()
  }, 120_000)

  test("runs an imported server only after it is turned on, and never one the organization blocks", async () => {
    const before = await summary()
    const echo = before.servers.find((item) => item.name === "echo")!
    const forbidden = before.servers.find((item) => item.name === "forbidden")!
    const turnedOn = await api("PUT", `/api/experimental/config/imported/mcp/${echo.id}?${where()}`, { enabled: true })
    expect(turnedOn.json).toMatchObject({ name: "echo", status: "on", decided: true })
    const blocked = await api("PUT", `/api/experimental/config/imported/mcp/${forbidden.id}?${where()}`, { enabled: true })
    expect(blocked.json).toMatchObject({ name: "forbidden", status: "blocked", decided: true })
    const connected = await until(async () => {
      const mcp = (await api("GET", `/api/mcp?${where()}`)).json as { data: Array<{ name: string; status: { status: string } }> }
      const server = mcp.data.find((item) => item.name === "echo")
      return server?.status.status === "connected" ? mcp.data : undefined
    }, 30)
    expect(connected?.map((item) => item.name)).toContain("echo")
    expect(connected?.map((item) => item.name)).not.toContain("forbidden")

    const turnedOff = await api("PUT", `/api/experimental/config/imported/mcp/${echo.id}?${where()}`, { enabled: false })
    expect(turnedOff.json).toMatchObject({ status: "off", decided: true })
    const gone = await until(async () => {
      const mcp = (await api("GET", `/api/mcp?${where()}`)).json as { data: Array<{ name: string }> }
      return mcp.data.some((item) => item.name === "echo") ? undefined : true
    }, 30)
    expect(gone).toBe(true)
    const missing = await api("PUT", `/api/experimental/config/imported/mcp/not-a-server?${where()}`, { enabled: true })
    expect(missing.status).toBe(404)
  }, 90_000)
})
