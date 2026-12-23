import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { automationRunSchema } from "@openwork/types/automations"
import { z } from "zod"
import { createApp } from "../src/app.ts"
import { markCloudWorkerSeen, startCloudRun, waitForRun } from "../src/automations.ts"
import { OFFLINE_MOVE_MS } from "../src/handoff.ts"
import { getMember } from "../src/identity.ts"
import { isRecord, record } from "../src/json.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { ONLINE_WINDOW_MS } from "../src/remote-sessions.ts"
import { createSandbox, defaultPython, LAUNCHER, probeSandbox, toolboxState, type SandboxHost } from "../src/sandbox.ts"
import { updateSettings } from "../src/settings.ts"
import { startCloudWorker } from "../src/worker.ts"
import { automationSetup } from "./helpers.ts"

const BIN = process.env.SEYALI_HANDOFF_ENGINE?.trim() ?? ""
const TOOLBOX = process.env.SEYALI_SANDBOX_TOOLBOX?.trim() ?? ""
const python = defaultPython()
const probe = await probeSandbox(python)
const skip = !BIN
  ? "set SEYALI_HANDOFF_ENGINE to a seyali binary whose model hosts include 127.0.0.1"
  : !TOOLBOX || !toolboxState(TOOLBOX).ready
    ? "set SEYALI_SANDBOX_TOOLBOX to a toolbox made with seyali-admin sandbox prepare"
    : probe.ok
      ? false
      : `Landlock is not usable here: ${probe.reason ?? "unknown"}`
const MAX_ABI = Number(process.env.SEYALI_SANDBOX_TEST_MAX_ABI ?? 4)
const CAPABILITIES = ["model_attention_v1", "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1"]
const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex")

async function body(request: IncomingMessage) {
  let text = ""
  for await (const chunk of request) text += String(chunk)
  return text
}

type Script = { marker: string; steps: readonly string[] }

async function modelServer(scripts: readonly Script[]) {
  const keys: string[] = []
  const outputs = new Map<string, string[]>()
  const server: Server = createServer((request, response) => {
    void (async () => {
      const text = await body(request)
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      keys.push(request.headers.authorization ?? "")
      if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }))
      if (url.pathname === "/seyali/v1/policy")
        return response.end(JSON.stringify({ policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }, { action: "experimental.tool.auto", resource: "shell:*", effect: "allow" }], defaultModel: "mock-model" }))
      if (url.pathname === "/v1/chat/completions") {
        const messages = z.array(z.unknown()).parse(record(JSON.parse(text)).messages)
        const script = scripts.find((candidate) => JSON.stringify(messages).includes(candidate.marker))
        const results = messages.filter((message) => isRecord(message) && message.role === "tool").map((message) => JSON.stringify(record(message).content))
        if (script) outputs.set(script.marker, results)
        const step = script?.steps[results.length]
        const chunks = step
          ? [
              { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${results.length}`, type: "function", function: { name: "shell", arguments: JSON.stringify({ command: step, description: `Step ${results.length + 1}` }) } }] } }] },
              { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
            ]
          : [{ choices: [{ index: 0, delta: { role: "assistant", content: "All done." } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`)
        return
      }
      response.writeHead(404)
      response.end("not found")
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = address !== null && typeof address === "object" ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, keys, outputs, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function until<T>(what: string, probeOnce: () => Promise<T | undefined>, ms = 120_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await probeOnce()
    if (value !== undefined) return value
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

function wheel(dir: string, name: string, value: string) {
  const file = path.join(dir, `${name}-1.0-py3-none-any.whl`)
  const files = {
    [`${name}/__init__.py`]: `VALUE = "${value}"\n`,
    [`${name}-1.0.dist-info/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: 1.0\n`,
    [`${name}-1.0.dist-info/WHEEL`]: "Wheel-Version: 1.0\nGenerator: seyali-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
  }
  const script = [
    "import base64, hashlib, json, sys, zipfile",
    "out, files = sys.argv[1], json.loads(sys.argv[2])",
    "record_name = [n for n in files if n.endswith('/WHEEL')][0].replace('WHEEL', 'RECORD')",
    "rows = []",
    "with zipfile.ZipFile(out, 'w') as z:",
    "    for n, c in files.items():",
    "        data = c.encode()",
    "        z.writestr(n, data)",
    "        rows.append('%s,sha256=%s,%d' % (n, base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b'=').decode(), len(data)))",
    "    z.writestr(record_name, '\\n'.join(rows + [record_name + ',,']) + '\\n')",
  ].join("\n")
  execFileSync(python, ["-I", "-c", script, file, JSON.stringify(files)])
  return file
}

function engineEnvironments(root: string) {
  const found: string[] = []
  for (const pid of execFileSync("ls", ["/proc"]).toString().split("\n").filter((name) => /^\d+$/.test(name))) {
    try {
      const environ = execFileSync("cat", [`/proc/${pid}/environ`], { stdio: ["ignore", "pipe", "ignore"] }).toString()
      if (environ.includes(`PARAFRAMES_MODEL_API_KEY_FILE=${root}`)) found.push(environ)
    } catch {
      continue
    }
  }
  return found
}

const host = (): SandboxHost => ({ python, launcher: LAUNCHER, toolbox: TOOLBOX, probe, fileSizeBytes: 4 * 1024 ** 3, ...(MAX_ABI ? { maxAbi: MAX_ABI } : {}) })

test("a cloud handoff runs sandboxed: pytest from the toolbox works, files outside are refused, and pip installs into the session's home", { skip, timeout: 300_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-sandbox-engine-"))
  const outside = path.join(root, "outside")
  await mkdir(outside)
  const secretFile = path.join(outside, "secret.txt")
  await writeFile(secretFile, "console secret that must stay out\n")
  const steps = [
    "echo SANDBOX=$SEYALI_SANDBOX; grep -E '^(NoNewPrivs|Seccomp|CapEff):' /proc/self/status",
    "python -m pytest -q 2>&1 | tail -3",
    `cat ${secretFile} 2>&1; ls ${root} 2>&1`,
    "pip install --no-index --find-links wheels tinypkg 2>&1 | tail -1",
    "uv pip install --no-index --find-links wheels tinyuv 2>&1 | tail -1",
    "python -c 'import tinypkg, tinyuv; print(tinypkg.VALUE, tinyuv.VALUE, tinypkg.__file__)'",
  ]
  const model = await modelServer([{ marker: "Continue where you left off", steps }])
  const services: { stop: () => Promise<void> }[] = []
  try {
    const t = automationSetup({ handoff: { root: path.join(root, "console"), bin: BIN, consoleUrl: model.url, observeMs: 0, pollMs: 100, stepWaitMs: 10_000, settleWaitMs: 10_000 } })
    services.push(t.services.handoff)
    updateSettings(t.db, { sandbox: { enabled: true } })
    const sandbox = createSandbox(t.db, host())
    const live = createServices(t.db, { now: t.clock.now, handoff: { root: path.join(root, "console"), bin: BIN, consoleUrl: model.url, observeMs: 0, pollMs: 100, stepWaitMs: 10_000, settleWaitMs: 10_000 }, sandbox })
    services.push(live.handoff)
    const app = createApp(t.db, { fetcher: t.network.fetcher, services: live })
    const den = async (route: string, token: string, init: { method?: string; body?: unknown } = {}) => {
      const response = await app.request(`/api/den${route}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-openwork-org-id": "org_seyali", "x-openwork-automation-model-attention": "model_attention_v1" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    }
    const dev = t.member("dev@paraframes.org")
    const project = path.join(root, "project")
    await mkdir(path.join(project, "wheels"), { recursive: true })
    await writeFile(path.join(project, "test_math.py"), "def test_adds():\n    assert 1 + 1 == 2\n\ndef test_multiplies():\n    assert 2 * 3 == 6\n")
    wheel(path.join(project, "wheels"), "tinypkg", "from-pip")
    wheel(path.join(project, "wheels"), "tinyuv", "from-uv")
    const files = await Promise.all(
      ["test_math.py", ...(await readdir(path.join(project, "wheels"))).map((name) => `wheels/${name}`)].map(async (name) => ({ name, content: await readFile(path.join(project, name)) })),
    )
    const sessionId = "ses_sandboxedhandoff1"
    const at = Date.now()
    const session = JSON.stringify({ info: { id: sessionId, projectID: "global", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: at, updated: at }, title: "Run the tests", model: { providerID: "paraframes", id: "mock-model" }, location: { directory: "/Users/dev/project" } }, messages: [] })
    const minted = await den("/v1/session-runners/token", dev.key, { body: { ...t.registration("runner-dev-mac"), capabilities: CAPABILITIES } })
    const token = String(minted.body.token)
    await den("/v1/handoff/settings", token, { method: "PUT", body: { enabled: true } })
    const begun = await den("/v1/handoff/checkpoints", token, {
      body: { workspaceId: "ws_mac", sessionId, folderName: "project", sessionStatus: "running", stepAt: t.clock.now(), git: false, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: files.map((file) => ({ path: file.name, kind: "file", sha256: sha(file.content), size: file.content.length, mode: 0o644 })) },
    })
    assert.equal(begun.status, 201, JSON.stringify(begun.body))
    for (const content of [...files.map((file) => file.content), Buffer.from(session)]) await app.request(`/api/den/v1/handoff/blobs/${sha(content)}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: content })
    assert.equal((await den(`/v1/handoff/checkpoints/${begun.body.checkpointId}/commit`, token, { body: {} })).status, 200)

    t.clock.offset += ONLINE_WINDOW_MS + OFFLINE_MOVE_MS + 1_000
    await live.handoff.tick()
    const outputs = await until("the sandboxed agent to finish its steps", async () => {
      await live.handoff.tick()
      const seen = model.outputs.get("Continue where you left off")
      return seen && seen.length >= steps.length ? seen : undefined
    })
    const [sandboxed, pytest, refused, pip, uv, imported] = outputs
    assert.match(sandboxed ?? "", /SANDBOX=landlock/)
    assert.match(sandboxed ?? "", /NoNewPrivs:\\t1/)
    assert.match(sandboxed ?? "", /Seccomp:\\t2/)
    assert.match(sandboxed ?? "", /CapEff:\\t0000000000000000/)
    assert.match(pytest ?? "", /2 passed/)
    assert.match(refused ?? "", /Permission denied/)
    assert.doesNotMatch(refused ?? "", /console secret/)
    assert.match(pip ?? "", /Successfully installed tinypkg-1\.0/)
    assert.match(uv ?? "", /tinyuv==1\.0/)
    assert.match(imported ?? "", /from-pip from-uv .*\/home\/\.venv\/lib\/python3\.12\/site-packages\/tinypkg\/__init__\.py/)
    assert.ok(model.keys.some((key) => key.startsWith("Bearer sey_")), "the sandboxed engine reads the member's key from its file")
    const environments = engineEnvironments(path.join(root, "console"))
    assert.ok(environments.length > 0, "the cloud engine is running")
    for (const environ of environments) {
      assert.ok(!/sey_[A-Za-z0-9]/.test(environ), "no key in the engine's environment")
      assert.ok(!environ.includes("OPENCODE_SERVER_PASSWORD="), "no server password in the engine's environment")
    }
    const handoffId = String(begun.body.handoffId)
    assert.deepEqual(await readdir(path.join(root, "console", handoffId, "secrets")), ["model-key"], "the server password file is gone once the engine listens")
  } finally {
    for (const service of services) await service.stop()
    await model.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("a cloud Automation runs sandboxed with the toolbox", { skip, timeout: 300_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-sandbox-worker-"))
  const secretFile = path.join(root, "console.db")
  await writeFile(secretFile, "console database\n")
  const steps = [
    "echo SANDBOX=$SEYALI_SANDBOX; grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status",
    `cat ${secretFile} 2>&1`,
    "printf 'def test_ok():\\n    assert True\\n' > test_ok.py && python -m pytest -q 2>&1 | tail -1",
  ]
  const model = await modelServer([{ marker: "AUTOMATION-RUN", steps }])
  const t = automationSetup()
  updateSettings(t.db, { sandbox: { enabled: true } })
  const dev = t.member("dev@paraframes.org")
  await t.admin("PUT", "/policies/models", { defaultModel: "mock-model" })
  markCloudWorkerSeen(t.db)
  const worker = startCloudWorker(t.db, { bin: BIN, root: path.join(root, "worker"), consoleUrl: model.url, sandbox: createSandbox(t.db, host()), pollMs: 50, heartbeatMs: 1_000 })
  try {
    const owner = getMember(t.db, dev.record.id)
    assert.ok(owner)
    const runId = startCloudRun(t.db, owner, { instructions: "AUTOMATION-RUN: check the sandbox", name: "Sandbox check", trigger: "manual" })
    const finished = automationRunSchema.parse(await waitForRun(t.db, runId, 240_000, 100))
    assert.equal(finished.status, "succeeded", JSON.stringify(finished.error))
    const [sandboxed, refused, pytest] = model.outputs.get("AUTOMATION-RUN") ?? []
    assert.match(sandboxed ?? "", /SANDBOX=landlock/)
    assert.match(sandboxed ?? "", /Seccomp:\\t2/)
    assert.match(refused ?? "", /Permission denied/)
    assert.doesNotMatch(refused ?? "", /console database/)
    assert.match(pytest ?? "", /1 passed/)
  } finally {
    await worker.stop()
    await model.close()
    await rm(root, { recursive: true, force: true })
  }
})
