import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

// Runs the built `seyali` binary (`make cli`, or SEYALI_ENGINE) with a mock model that calls the journal tool. The
// engine only talks to hosts compiled into it, so the mock stands in as an HTTP proxy for one of them.

const target = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`
const ENGINE =
  process.env.SEYALI_ENGINE?.trim() || path.resolve(import.meta.dir, "../../../../../../dist/seyali/cli", target, "seyali")
const MODEL_ORIGIN = "http://models.internal.paraframes.org"
const PASSWORD = "e2e-password"
const SECRET = "sk-live-abcdefghijklmnop1234"
const CHECK = "printf '42 passed, 0 failed\\n'"

interface Context {
  root: string
  project: string
  home: string
  engine?: ChildProcess
  url?: string
  mock?: Server
  requests: Array<{ body: string; parsed: Request }>
}

interface Request {
  messages: Array<{ role: string; content?: unknown; tool_calls?: unknown[] }>
  tools?: Array<{ function: { name: string } }>
  stream?: boolean
}

const context: Context = { root: "", project: "", home: "", requests: [] }

type Call = { name: string; input: Record<string, unknown> }

/** What the mock model does for a request: call tools, or answer. Keyed by the marker in the person's prompt. */
function script(request: Request): Call[] | undefined {
  // Title and summary requests carry no tools.
  if (!request.tools?.length || summarizing(request)) return undefined
  const text = JSON.stringify(request.messages.findLast((message) => message.role === "user")?.content ?? "")
  const results = request.messages.filter((message) => message.role === "tool").length
  if (text.includes("SESSION-ONE") && results === 0)
    return [
      { name: "shell", input: { command: CHECK, description: "Run the tests" } },
      {
        name: "journal",
        input: { type: "decision", title: "Store the cache in SQLite", body: `Redis was more than we need. Tried api_key=${SECRET} first.`, refs: ["src/cache.ts"] },
      },
    ]
  if (text.includes("SESSION-ONE") && results === 2)
    return [
      { name: "journal", input: { type: "verification", title: "Unit tests pass", command: CHECK } },
      { name: "journal", input: { type: "verification", title: "Lint passes", command: "npm run lint" } },
      { name: "journal", input: { type: "decision", title: "Store the cache in SQLite db", body: "It is also easier to back up." } },
      { name: "journal", input: { type: "question", title: "Should cached rows expire after a day?" } },
      { name: "journal", input: { type: "dead-end", title: "Polling the socket dropped events", body: "Events between polls were lost." } },
      { name: "journal", input: { type: "assumption", title: "One entry past the turn limit" } },
    ]
  if (text.includes("SESSION-TWO-B") && results === 0)
    return [{ name: "journal", input: { type: "assumption", title: "The CI runner has Node 22", body: "The workflow file pins it." } }]
  return undefined
}

const SUMMARY = "## Objective\n- Check the CI setup.\n\n## Decisions\n- (none)\n\n## Work State\n### Completed\n- (none)\n\n### Active\n- (none)\n\n### Blocked\n- (none)\n\n## Next Move\n1. (none)"

/** A compaction request: the engine asks for its summary template. */
const summarizing = (request: Request) => {
  const last = request.messages.findLast((message) => message.role === "user")
  return JSON.stringify(last?.content ?? "").includes("summary template") || JSON.stringify(last?.content ?? "").includes("structured summary")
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
      if (url.pathname === "/seyali/v1/policy") return json(200, { policies: [], connectorDomains: [] })
      if (url.pathname !== "/v1/chat/completions") return json(404, { error: "not found" })
      const parsed = JSON.parse(body) as Request
      context.requests.push({ body, parsed })
      const calls = script(parsed)
      const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }
      if (!parsed.stream) {
        return json(200, {
          id: "c1",
          object: "chat.completion",
          created: 0,
          model: "mock-model",
          choices: [{ index: 0, message: { role: "assistant", content: "Summary: worked on the cache." }, finish_reason: "stop" }],
          usage,
        })
      }
      const chunk = (delta: unknown, finish: string | null, extra: Record<string, unknown> = {}) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`
      response.writeHead(200, { "content-type": "text/event-stream" })
      if (calls) {
        response.write(chunk({ role: "assistant", content: null }, null))
        calls.forEach((call, index) =>
          response.write(
            chunk(
              {
                tool_calls: [
                  { index, id: `call_${context.requests.length}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } },
                ],
              },
              null,
            ),
          ),
        )
        response.write(chunk({}, "tool_calls", { usage }))
      } else {
        response.write(chunk({ role: "assistant", content: summarizing(parsed) ? SUMMARY : "Done." }, null))
        response.write(chunk({}, "stop", { usage }))
      }
      response.end("data: [DONE]\n\n")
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

async function until<T>(read: () => Promise<T | undefined> | T | undefined, seconds: number) {
  for (let attempt = 0; attempt < seconds * 4; attempt++) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(250)
  }
  return undefined
}

async function prompt(sessionID: string, text: string) {
  const sent = await api("POST", `/api/session/${sessionID}/prompt`, { text })
  expect(sent.status).toBe(200)
  await Bun.sleep(300)
  const waited = await api("POST", `/api/experimental/session/${sessionID}/wait`)
  expect(waited.status).toBe(204)
}

async function session() {
  const created = await api("POST", "/api/session", { location: { directory: context.project } })
  expect(created.status).toBe(200)
  return (created.json as { data: { id: string } }).data.id
}

/** The agent's own requests, which carry tools, as opposed to title and summary requests. */
const turns = () => context.requests.filter((request) => request.parsed.tools?.length)
const turn = (marker: string) => turns().find((request) => JSON.stringify(request.parsed.messages).includes(marker))
const lastTurn = (marker: string, from = 0) =>
  turns()
    .filter((request) => context.requests.indexOf(request) >= from)
    .findLast((request) => JSON.stringify(request.parsed.messages).includes(marker))

const journalText = () => {
  const directory = path.join(context.project, ".seyali", "journal")
  return readdirSync(directory)
    .filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(path.join(directory, name), "utf8"))
    .join("\n")
}

interface Entry {
  id: string
  type: string
  title: string
  body: string
  session?: string
  proof?: { command: string; exit: number | null; excerpt: string; call?: string }
  time: string
}

describe.skipIf(!existsSync(ENGINE))("seyali binary keeps an agent journal", () => {
  const sessions: string[] = []

  beforeAll(async () => {
    context.root = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-e2e-journal-")))
    context.home = path.join(context.root, "home")
    context.project = path.join(context.home, "projects", "demo")
    mkdirSync(context.project, { recursive: true })
    spawnSync("git", ["init", "-q"], { cwd: context.project })
    const port = await mockModel()
    const state = (name: string) => path.join(context.home, name)
    const engine = spawn(ENGINE, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: context.project,
      env: {
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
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

  test("the agent's journal calls land in .seyali/journal, scrubbed, merged and with real proof", async () => {
    const id = await session()
    sessions.push(id)
    await prompt(id, "SESSION-ONE: speed up the cache.")
    const first = turn("SESSION-ONE")
    expect(first?.parsed.tools?.map((tool) => tool.function.name)).toEqual(expect.arrayContaining(["journal", "journal_search", "shell"]))
    expect(first?.body).toContain("Keep this project's journal with the journal tool")

    const text = journalText()
    expect(text).toContain("### Decision, ")
    expect(text).toContain("Store the cache in SQLite")
    expect(text).toContain("### Dead end, ")
    expect(text).toContain("Should cached rows expire after a day?")
    expect(text).toContain("> Ran `printf '42 passed, 0 failed\\n'`, exit 0: 42 passed, 0 failed")
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain("Lint passes")
    // Four entries a turn: the fifth new one was refused.
    expect(text).not.toContain("One entry past the turn limit")

    const response = await api("GET", `/api/experimental/journal?${where()}`)
    if (process.env.SEYALI_JOURNAL_FIXTURE) {
      writeFileSync(path.join(process.env.SEYALI_JOURNAL_FIXTURE, "engine-journal.json"), JSON.stringify(response.json, null, 2))
      writeFileSync(path.join(process.env.SEYALI_JOURNAL_FIXTURE, "engine-journal.md"), journalText())
    }
    const listed = response.json as { entries: Entry[]; settings: { enabled: boolean; git: boolean } }
    expect(listed.settings).toMatchObject({ enabled: true, git: false })
    const decisions = listed.entries.filter((entry) => entry.type === "decision")
    // The near-duplicate decision merged into the first one.
    expect(decisions).toHaveLength(1)
    expect(decisions[0].body).toContain("It is also easier to back up.")
    const verification = listed.entries.find((entry) => entry.type === "verification")
    expect(verification?.proof).toMatchObject({ command: CHECK, exit: 0, excerpt: "42 passed, 0 failed" })
    expect(verification?.proof?.call).toMatch(/^call_/)
    expect(listed.entries.every((entry) => entry.session === id)).toBe(true)

    expect(readFileSync(path.join(context.project, ".git", "info", "exclude"), "utf8")).toContain("/.seyali/journal/")
    expect(existsSync(path.join(context.project, ".gitignore"))).toBe(false)
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: context.project, encoding: "utf8" })
    expect(status.stdout).not.toContain(".seyali")
  }, 120_000)

  test("a second session's first request carries the digest", async () => {
    const id = await session()
    sessions.push(id)
    await prompt(id, "SESSION-TWO: what next?")
    const first = turn("SESSION-TWO")
    expect(first).toBeDefined()
    expect(first!.body).toContain("Your journal for this project")
    expect(first!.body).toContain("Polling the socket dropped events")
    expect(first!.body).toContain("Should cached rows expire after a day?")
    expect(first!.body).toContain("Store the cache in SQLite")
  }, 120_000)

  test("after a forced compaction the digest is still there, with what the session wrote before it", async () => {
    const id = sessions[1]
    await prompt(id, "SESSION-TWO-B: check the CI setup.")
    const system = (request: Context["requests"][number] | undefined) => JSON.stringify(request?.parsed.messages.filter((message) => message.role === "system"))
    const before = lastTurn("SESSION-TWO-B")
    // Entries written during a session leave its system prompt alone, so the prompt cache holds.
    expect(system(before)).toBe(system(turn("SESSION-TWO")))
    expect(system(before)).not.toContain("The CI runner has Node 22")
    const compacted = await api("POST", `/api/session/${id}/compact`, {})
    expect(compacted.status).toBe(200)
    const count = context.requests.length
    await prompt(id, "SESSION-TWO-C: carry on.")
    const after = lastTurn("SESSION-TWO-C", count)
    expect(after).toBeDefined()
    const contextLog = (await api("GET", `/api/session/${id}/context`)).text
    expect(contextLog).toContain('"compaction"')
    expect(after!.body).toContain("Your journal for this project")
    expect(after!.body).toContain("Polling the socket dropped events")
    // The digest was rebuilt at compaction, so it now holds this session's own entry too.
    expect(system(after)).toContain("Your journal for this project")
    expect(system(after)).toContain("The CI runner has Node 22")
  }, 180_000)

  test("the API searches, lists since a time, edits, and turns git on and off", async () => {
    const all = ((await api("GET", `/api/experimental/journal?${where()}`)).json as { entries: Entry[] }).entries
    const found = ((await api("GET", `/api/experimental/journal/search?${where()}&query=${encodeURIComponent("socket events")}`)).json as { entries: Entry[] }).entries
    expect(found.map((entry) => entry.title)).toEqual(["Polling the socket dropped events"])
    const newest = all[0]
    const since = ((await api("GET", `/api/experimental/journal?${where()}&since=${encodeURIComponent(newest.time)}`)).json as { entries: Entry[] }).entries
    expect(since).toHaveLength(0)
    const question = all.find((entry) => entry.type === "question")!
    const edited = await api("PATCH", `/api/experimental/journal/entry/${question.id}?${where()}`, { resolved: true, body: "Yes, after a day." })
    expect(edited.json).toMatchObject({ id: question.id, resolved: true, body: "Yes, after a day." })
    expect(journalText()).toContain("Open question (answered), ")
    const missing = await api("PATCH", `/api/experimental/journal/entry/j000000?${where()}`, { title: "x" })
    expect(missing.status).toBe(404)

    const included = await api("PUT", `/api/experimental/journal/settings?${where()}`, { git: true })
    expect(included.json).toMatchObject({ enabled: true, git: true })
    expect(readFileSync(path.join(context.project, ".git", "info", "exclude"), "utf8")).not.toContain("/.seyali/journal/")
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: context.project, encoding: "utf8" }).stdout).toContain(".seyali/journal/")
    const excluded = await api("PUT", `/api/experimental/journal/settings?${where()}`, { git: false, enabled: false })
    expect(excluded.json).toMatchObject({ enabled: false, git: false })
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: context.project, encoding: "utf8" }).stdout).not.toContain(".seyali")

    // Turned off, new sessions get neither the tools nor the digest. The tools re-register in the background.
    await Bun.sleep(500)
    const id = await session()
    await prompt(id, "SESSION-THREE: hello.")
    const request = await until(() => turn("SESSION-THREE"), 30)
    expect(request?.parsed.tools?.map((tool) => tool.function.name)).not.toContain("journal")
    expect(request?.body).not.toContain("Your journal for this project")
    await api("PUT", `/api/experimental/journal/settings?${where()}`, { enabled: true })
  }, 120_000)
})
