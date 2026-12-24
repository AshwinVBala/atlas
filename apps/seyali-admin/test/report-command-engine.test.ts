import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { serve } from "@hono/node-server"
import { createApp } from "../src/app.ts"
import { installBuiltinSkill } from "../src/builtin-skills.ts"
import { cyberCommand } from "../src/cyber-cli.ts"
import { openDb } from "../src/db.ts"
import { addGroupMember, createGroup, createMember, issueKey } from "../src/identity.ts"
import { record, records, text, type Json } from "../src/json.ts"
import { createProvider } from "../src/providers.ts"
import { updateSettings } from "../src/settings.ts"

const BIN = process.env.SEYALI_REPORT_ENGINE?.trim() ?? ""
const HOST = process.env.SEYALI_REPORT_CONSOLE_HOST?.trim() ?? ""
const MODEL = "seyali-cyber"
const CONTEXT = 16_384
const OUTPUT = 1_024
const FAKE_KEY = ["AKIA", "REPORTFAKE000042"].join("")
const TAB = "\t"

type Action = { purpose: string; tool?: "skill" | "shell"; input?: Json; reply?: string }

type Cyber = {
  queue: Action[]
  pending: { id: string; action: Action } | null
  script: string
  confirmed: string[]
  firstFinding: boolean
  calls: number
  adds: string[]
  added: number
  done: boolean
  models: Set<string>
  maxOutput: number
  rejections: { reason: string; output: number; tokens: number }[]
  compactions: number
}

function cyber(): Cyber {
  return {
    queue: [{ purpose: "skill", tool: "skill", input: { id: "security-scan" } }],
    pending: null,
    script: "",
    confirmed: [],
    firstFinding: true,
    calls: 0,
    adds: [],
    added: 0,
    done: false,
    models: new Set(),
    maxOutput: 0,
    rejections: [],
    compactions: 0,
  }
}

function contentOf(message: Json) {
  if (typeof message.content === "string") return message.content
  return records(message.content).map((part) => text(part.text) ?? "").join("")
}

function outputAsked(body: Json) {
  return Math.max(0, ...["max_tokens", "max_completion_tokens"].map((field) => (typeof body[field] === "number" ? Number(body[field]) : 0)))
}

function shell(purpose: string, command: string): Action {
  return { purpose, tool: "shell", input: { command, description: `secscan ${purpose}` } }
}

function add(state: Cyber, purpose: string, section: string): Action {
  return shell(purpose, `sh '${state.script}' report add <<'SECTION'\n${section.trim()}\nSECTION`)
}

function fields(line: string) {
  const parts = line.replace(/^- /, "").split(" | ")
  const extra = (label: string) => parts.find((part) => part.startsWith(`${label}: `))?.slice(label.length + 2) ?? ""
  return { id: parts[0] ?? "", severity: parts[1] ?? "", rule: parts[2] ?? "", where: parts[3] ?? "", message: parts[5] ?? "", review: extra("Review"), fix: extra("Fix") }
}

function learn(state: Cyber, action: Action, result: string) {
  const at = action.purpose
  if (at === "skill") {
    state.script = /<file>([^<]*secscan\.sh)<\/file>/.exec(result)?.[1] ?? ""
    state.queue.push(state.script ? shell("status", `sh '${state.script}' status`) : { purpose: "final", reply: "The security-scan skill is not available to me." })
  } else if (at === "status") {
    state.queue.push(/No findings yet/.test(result) ? { purpose: "final", reply: "This folder has no scan yet. Shall I run one?" } : shell("gather", `sh '${state.script}' report`))
  } else if (at === "gather") {
    const rows = [...result.matchAll(/^- (f[0-9a-f]{8}) (\S+) (\S+) (\S+)$/gm)]
    state.confirmed = rows.map((row) => row[1] ?? "")
    const counts = result.split("\n").filter((line) => /findings \(|^Triage:/.test(line)).join(" ")
    const worst = rows.map((row) => `- ${row[2]}: ${row[3]} at \`${row[4]}\``).join("\n")
    state.queue.push(shell("start", `sh '${state.script}' report start`))
    state.queue.push(add(state, "add summary", `## Executive summary\n\n${counts}\n\nFix these first:\n\n${worst}`))
    for (const id of state.confirmed) state.queue.push(shell(`finding ${id}`, `sh '${state.script}' report finding ${id}`))
    for (const part of ["review", "false-positives", "method"]) state.queue.push(shell(part, `sh '${state.script}' report ${part}`))
    state.queue.push({ purpose: "final", reply: "The report is at `.seyali/security/SECURITY-REPORT.md`." })
  } else if (at.startsWith("finding ")) {
    const finding = fields(result.split("\n")[0] ?? "")
    const heading = state.firstFinding ? "## Confirmed findings\n\n" : ""
    state.firstFinding = false
    const fix = finding.fix || "Change the code as the finding describes."
    state.queue.unshift(
      add(state, `add ${finding.id}`, `${heading}### ${finding.severity}: ${finding.rule} (${finding.id})\n\n**What**: ${finding.message}\n\n**Where**: \`${finding.where}\`\n\n**Impact**: ${finding.review || "See the finding."}\n\n**Fix**: ${fix}`),
    )
  } else if (at === "review") {
    const lines = result.trim() === "None." ? ["None."] : result.trim().split("\n").map(fields).map((item) => `- ${item.id} \`${item.where}\`: ${item.review}. Check it by hand.`)
    state.queue.unshift(add(state, "add review", `## Needs review\n\n${lines.join("\n")}`))
  } else if (at === "false-positives") {
    const lines = result.trim() === "None." ? ["None."] : result.trim().split("\n").map(fields).map((item) => `- ${item.id} \`${item.where}\`: ${item.review}`)
    state.queue.unshift(add(state, "add false positives", `## False positives\n\n${lines.join("\n")}`))
  } else if (at === "method") {
    state.queue.unshift(add(state, "add method", `## Method\n\n${result.trim()}\n\nThe console scanned a temporary copy offline and deleted it.`))
  } else if (at.startsWith("add ")) {
    state.adds.push(at)
    if (/^Added \d+ bytes/.test(result)) state.added++
  }
}

function step(state: Cyber, body: Json) {
  const messages = records(body.messages)
  const last = messages.at(-1) ?? {}
  if (state.pending && last.role === "tool" && last.tool_call_id === state.pending.id) {
    learn(state, state.pending.action, contentOf(last))
    state.pending = null
  }
  const action = state.pending?.action ?? state.queue.shift() ?? { purpose: "final", reply: "Done." }
  if (action.reply !== undefined) {
    state.done = true
    return { content: action.reply, call: null }
  }
  const id = state.pending?.id ?? `call_${++state.calls}`
  state.pending = { id, action }
  return { content: "", call: { id, type: "function", function: { name: action.tool ?? "shell", arguments: JSON.stringify(action.input ?? {}) } } }
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  return Buffer.concat(chunks).toString("utf8")
}

function answer(body: Json, content: string, call: Json | null, promptTokens: number) {
  const usage = { prompt_tokens: promptTokens, completion_tokens: Math.ceil(content.length / 4) + 20, total_tokens: promptTokens + 40 }
  const finish = call ? "tool_calls" : "stop"
  if (body.stream !== true)
    return { type: "application/json", text: JSON.stringify({ id: "chatcmpl_report", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content, ...(call ? { tool_calls: [call] } : {}) }, finish_reason: finish }], usage }) }
  const delta = { role: "assistant", content, ...(call ? { tool_calls: [{ index: 0, ...call }] } : {}) }
  const chunks = [{ choices: [{ index: 0, delta }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }, { choices: [], usage }]
  return { type: "text/event-stream", text: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" }
}

async function upstream(state: Cyber) {
  const server: Server = createServer((request, response) => {
    void (async () => {
      const raw = await readBody(request)
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [MODEL, "qwen-coder"].map((id) => ({ id, object: "model" })) }))
      if (url.pathname !== "/v1/chat/completions") {
        response.writeHead(404)
        return response.end("not found")
      }
      const body = record(JSON.parse(raw))
      const output = outputAsked(body)
      const tokens = Math.ceil(raw.length / 4)
      state.maxOutput = Math.max(state.maxOutput, output)
      const reason = output > OUTPUT || output === 0 ? "output" : tokens > CONTEXT - OUTPUT ? "input" : ""
      if (reason) {
        state.rejections.push({ reason, output, tokens })
        response.writeHead(400, { "content-type": "application/json" })
        return response.end(JSON.stringify({ error: { message: "Chat exceeds the model input budget", type: "BadRequestError", code: 400 } }))
      }
      const reply = (content: string, call: Json | null) => {
        const made = answer(body, content, call, tokens)
        response.writeHead(200, { "content-type": made.type })
        response.end(made.text)
      }
      const messages = records(body.messages)
      if (contentOf(messages.at(-1) ?? {}).includes("<template>")) {
        state.compactions++
        return reply("## Objective\n- Write the security report one section at a time.", null)
      }
      if (records(body.tools).length === 0) return reply("Security report", null)
      state.models.add(text(body.model) ?? "")
      if (!messages.some((message) => message.role === "user" && contentOf(message).includes("Write the security report"))) return reply("Hello.", null)
      const next = step(state, body)
      reply(next.content, next.call)
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function fixtureProject(root: string) {
  const dir = path.join(root, "project")
  const security = path.join(dir, ".seyali", "security")
  await mkdir(path.join(security, "context"), { recursive: true })
  await mkdir(path.join(dir, "app"), { recursive: true })
  await writeFile(path.join(dir, "app", "run.py"), "import subprocess\n\n\ndef run(command):\n    return subprocess.call(command, shell=True)\n")
  await writeFile(path.join(dir, "app", "settings.py"), `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"\n`)
  await writeFile(path.join(dir, "requirements.txt"), "jinja2==2.10\n")
  const rows = [
    ["f1a2b3c4d", "high", "semgrep", "seyali.python.subprocess-shell-true", "app/run.py", "5", "A subprocess runs through the shell.", ""],
    ["f2b3c4d5e", "high", "semgrep", "seyali.secrets.aws-access-key-id", "app/settings.py", "1", "This looks like an AWS access key ID.", "gitleaks:aws-access-token"],
    ["f3c4d5e6f", "medium", "osv-scanner", "PYSEC-2019-217", "requirements.txt", "1", "jinja2 2.10 (PyPI): CVE-2019-10906. Fixed in 2.10.1", ""],
    ["f4d5e6f7a", "low", "semgrep", "seyali.python.weak-hash", "app/run.py", "1", "md5 is weak.", ""],
    ["f5e6f7a8b", "info", "semgrep", "seyali.python.todo", "app/run.py", "2", "A note left in code.", ""],
  ]
  await writeFile(path.join(security, "findings.tsv"), rows.map((row) => `${row.join(TAB)}\n`).join(""))
  const at = "2026-12-24T09:00:00Z"
  const triage = [
    ["f1a2b3c4d", "confirmed", "the command comes from the request", at],
    ["f1a2b3c4d", "note", "Pass an argument list and drop shell=True.", at],
    ["f3c4d5e6f", "confirmed", "templates render user input", at],
    ["f3c4d5e6f", "note", "Upgrade jinja2 to 2.10.1 or later.", at],
    ["f2b3c4d5e", "needs-review", "rotate the key before removing it", at],
    ["f4d5e6f7a", "false-positive", "used for a cache key only", at],
  ]
  await writeFile(path.join(security, "triage.tsv"), triage.map((row) => `${row.join(TAB)}\n`).join(""))
  await writeFile(path.join(security, "context", "f1a2b3c4d.txt"), "  > 5 |     return subprocess.call(command, shell=True)\n")
  await writeFile(path.join(security, "context", "f2b3c4d5e.txt"), '  > 1 | AWS_ACCESS_KEY_ID = "[REDACTED]"\n')
  const scanners = { semgrep: { status: "ran", version: "1.2.3", findings: 4 }, gitleaks: { status: "ran", version: "8.0.0", findings: 1 }, "osv-scanner": { status: "ran", version: "2.0.0", findings: 1 } }
  await writeFile(path.join(security, "scan.json"), `${JSON.stringify({ startedAt: "2026-12-24T08:58:00Z", scanners, finishedAt: "2026-12-24T08:59:00Z", total: 5 }, null, 2)}\n`)
  await writeFile(path.join(security, "summary.txt"), "  semgrep: ran\n  gitleaks: ran\n  osv-scanner: ran\nFindings: 5\n")
  return dir
}

type Engine = { child: ChildProcessWithoutNullStreams; url: string; password: string; stderr: () => string }

async function startEngine(root: string, name: string, consoleUrl: string, key: string): Promise<Engine> {
  const home = path.join(root, name)
  for (const sub of ["home", "tmp", "config", "data", "state", "cache"]) await mkdir(path.join(home, sub), { recursive: true })
  const password = randomBytes(16).toString("hex")
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.join(home, "home"),
    TMPDIR: path.join(home, "tmp"),
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    PARAFRAMES_MODEL_BASE_URL: `${consoleUrl}/v1`,
    PARAFRAMES_MODEL_API_KEY: key,
    OPENCODE_SERVER_PASSWORD: password,
  }
  const child = spawn(BIN, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => void (stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8_000)))
  const url = await new Promise<string>((resolve, reject) => {
    let out = ""
    const timer = setTimeout(() => reject(new Error(`the engine did not start: ${stderr}`)), 90_000)
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
      const found = /\{"url":\s*"([^"]+)"/.exec(out)?.[1]
      if (found) {
        clearTimeout(timer)
        resolve(found)
      }
    })
    child.once("exit", (code) => reject(new Error(`the engine exited with ${code}: ${stderr}`)))
  })
  return { child, url, password, stderr: () => stderr }
}

function stopEngine(engine: Engine) {
  return new Promise<void>((resolve) => {
    if (engine.child.exitCode !== null) return resolve()
    const timer = setTimeout(() => engine.child.kill("SIGKILL"), 10_000)
    engine.child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    engine.child.stdin.end()
  })
}

async function call(engine: Engine, method: string, route: string, body?: unknown) {
  const response = await fetch(`${engine.url}${route}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${engine.password}`).toString("base64")}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await response.text()
  let parsed: unknown = null
  try {
    parsed = raw ? JSON.parse(raw) : null
  } catch {
    parsed = raw
  }
  return { status: response.status, body: record(parsed), raw }
}

async function commandNames(engine: Engine, directory: string) {
  let names: string[] = []
  for (let attempt = 0; attempt < 60; attempt++) {
    const listed = await call(engine, "GET", `/api/command?${new URLSearchParams({ "location[directory]": directory })}`)
    names = records(listed.body.data).map((item) => text(item.name) ?? "")
    if (names.includes("review")) return names
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return names
}

const SKIP = BIN && HOST ? false : "set SEYALI_REPORT_ENGINE to a seyali binary and SEYALI_REPORT_CONSOLE_HOST to a host name it allows that resolves to 127.0.0.1"

test("/report runs on seyali-cyber, writes SECURITY-REPORT.md in small appends, and is hidden and refused for people without cyber access", { skip: SKIP, timeout: 600_000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-report-engine-"))
  const state = cyber()
  const model = await upstream(state)
  const db = openDb(":memory:")
  const engineAsked: number[] = []
  const engines: Engine[] = []
  let server: ReturnType<typeof serve> | null = null
  try {
    updateSettings(db, { domains: ["paraframes.org"], vettedAccess: { restrictedModels: [MODEL] } })
    const provider = createProvider(db, { name: "Cyber", kind: "openai", baseURL: model.url, apiKey: "cyber-secret", models: [MODEL, "qwen-coder"] })
    const owner = createMember(db, { email: "owner@paraframes.org", role: "owner" }, [])
    const ownerKey = issueKey(db, { memberId: owner.id, kind: "admin", name: "test" }).secret
    installBuiltinSkill(db, owner, "security-scan", { orgWide: true, models: [MODEL], offered: new Set([MODEL, "qwen-coder"]) })
    const team = createGroup(db, { name: "Security team" })
    const analyst = createMember(db, { email: "analyst@paraframes.org" }, ["paraframes.org"])
    addGroupMember(db, team.id, analyst.id)
    assert.equal(cyberCommand(db, ["internal", "add", MODEL, "Security team"]), 0)
    const dev = createMember(db, { email: "dev@paraframes.org" }, ["paraframes.org"])
    const analystKey = issueKey(db, { memberId: analyst.id, kind: "personal", name: "desktop" }).secret
    const devKey = issueKey(db, { memberId: dev.id, kind: "personal", name: "desktop" }).secret

    const app = createApp(db)
    server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request, env) => {
        if (new URL(request.url).pathname === "/v1/chat/completions") engineAsked.push(outputAsked(record(JSON.parse(await request.clone().text()))))
        return app.fetch(request, env)
      },
    })
    const listening = server
    await new Promise<void>((resolve) => listening.once("listening", () => resolve()))
    const address = listening.address()
    const consoleUrl = `http://${HOST}:${typeof address === "object" && address ? address.port : 0}`
    const patched = await fetch(`${consoleUrl}/api/v1/providers/${provider.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ modelLimits: { [MODEL]: { context: CONTEXT, output: OUTPUT } } }),
    })
    assert.equal(patched.status, 200)

    const project = await fixtureProject(root)
    const analystEngine = await startEngine(root, "analyst", consoleUrl, analystKey)
    engines.push(analystEngine)
    const names = await commandNames(analystEngine, project)
    assert.ok(names.includes("report"), `the analyst's engine offers /report: ${names.join(", ")}`)

    const created = await call(analystEngine, "POST", "/api/session", { title: "Report", model: { providerID: "paraframes", id: "qwen-coder" }, location: { directory: project } })
    assert.equal(created.status, 200, created.raw)
    const session = text(record(created.body.data).id) ?? ""
    const ran = await call(analystEngine, "POST", `/api/session/${session}/command`, { name: "report", text: "" })
    assert.ok(ran.status < 300, `the command started: ${ran.status} ${ran.raw}`)

    const deadline = Date.now() + 300_000
    let approvals = 0
    while (Date.now() < deadline) {
      const asked = await call(analystEngine, "GET", `/api/session/${session}/permission`)
      for (const request of records(asked.body.data)) {
        const id = text(request.id) ?? ""
        const replied = await call(analystEngine, "POST", `/api/session/${session}/permission/${id}/reply`, { decision: "once" })
        assert.ok(replied.status < 300, replied.raw)
        approvals++
      }
      const time = record(record((await call(analystEngine, "GET", `/api/session/${session}`)).body.data).time)
      const busy = typeof time.busy === "number" && time.busy > (typeof time.idle === "number" ? time.idle : 0)
      if (state.done && !busy) break
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    const after = record((await call(analystEngine, "GET", `/api/session/${session}`)).body.data)
    t.diagnostic(JSON.stringify({ approvals, adds: state.adds, models: [...state.models], engineAsked, upstreamMax: state.maxOutput, rejections: state.rejections, compactions: state.compactions, model: after.model }))
    assert.equal(state.done, true, `the model finished the report: ${analystEngine.stderr().slice(-3000)}`)

    const reportPath = path.join(project, ".seyali", "security", "SECURITY-REPORT.md")
    assert.ok(existsSync(reportPath), "SECURITY-REPORT.md was written")
    const report = await readFile(reportPath, "utf8")
    const headings = report.split("\n").filter((line) => line.startsWith("#"))
    assert.deepEqual(headings, [
      "# Security report: project",
      "## Executive summary",
      "## Confirmed findings",
      "### high: seyali.python.subprocess-shell-true (f1a2b3c4d)",
      "### medium: PYSEC-2019-217 (f3c4d5e6f)",
      "## Needs review",
      "## False positives",
      "## Method",
    ])
    assert.match(report, /\*\*Fix\*\*: Pass an argument list and drop shell=True\./)
    assert.match(report, /- f2b3c4d5e `app\/settings\.py:1`: rotate the key/)
    assert.match(report, /- f4d5e6f7a `app\/run\.py:1`: used for a cache key only/)
    assert.match(report, /- semgrep: ran, version 1\.2\.3/)
    assert.equal(report.includes(FAKE_KEY), false, "no secret value in the report")

    assert.equal(state.adds.length, 6, "the summary, two findings, needs review, false positives and method were each a separate append")
    assert.equal(state.added, state.adds.length, "every append was accepted")
    assert.deepEqual([...state.models], [MODEL], "every step of /report ran on seyali-cyber, though the session was on qwen-coder")
    assert.deepEqual(state.rejections, [], "the model's server never refused a request")
    assert.ok(engineAsked.length > state.adds.length, "the engine made the requests")
    assert.ok(engineAsked.every((asked) => asked > 0 && asked <= OUTPUT), `no request asked for more than ${OUTPUT} output tokens: ${engineAsked.join(", ")}`)
    assert.equal(text(record(after.model).id), MODEL, "the session stays on seyali-cyber until the app switches it back")

    const devEngine = await startEngine(root, "dev", consoleUrl, devKey)
    engines.push(devEngine)
    const devNames = await commandNames(devEngine, project)
    assert.ok(devNames.includes("review") && !devNames.includes("report"), `the developer's engine hides /report: ${devNames.join(", ")}`)
    const devSession = text(record((await call(devEngine, "POST", "/api/session", { title: "Report", location: { directory: project } })).body.data).id) ?? ""
    const refused = await call(devEngine, "POST", `/api/session/${devSession}/command`, { name: "report", text: "" })
    assert.ok(refused.status >= 400, `the developer's engine refuses /report: ${refused.status} ${refused.raw}`)
  } finally {
    for (const engine of engines) await stopEngine(engine)
    server?.close()
    await model.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})
