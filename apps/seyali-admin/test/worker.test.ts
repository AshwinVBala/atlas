import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { automationDetailSchema, automationListSchema, automationRunReceiptSchema, automationRunSchema } from "@openwork/types/automations"
import { markCloudWorkerSeen, startCloudRun, waitForRun } from "../src/automations.ts"
import { authenticate, getMember } from "../src/identity.ts"
import { spawnProcess, startCloudWorker, type Exit, type Spawn, type SpawnInput } from "../src/worker.ts"
import { automationSetup, PUBLIC_URL } from "./helpers.ts"

type Launch = { input: SpawnInput; key: string; keyWorked: boolean; signals: string[] }

function fakeEngine(db: Parameters<typeof authenticate>[0], script: { lines?: readonly string[]; code?: number; hang?: boolean }) {
  const launches: Launch[] = []
  const spawn: Spawn = (input) => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const keyFile = input.env.PARAFRAMES_MODEL_API_KEY_FILE
    const key = keyFile ? readFileSync(keyFile, "utf8") : ""
    const launch: Launch = { input, key, keyWorked: authenticate(db, key, ["personal"]) !== undefined, signals: [] }
    launches.push(launch)
    let settle: (exit: Exit) => void = () => undefined
    const exited = new Promise<Exit>((resolve) => {
      settle = resolve
    })
    const end = (exit: Exit) => {
      stdout.end()
      stderr.end()
      settle(exit)
    }
    setImmediate(() => {
      for (const line of script.lines ?? []) stdout.write(`${line}\n`)
      if (!script.hang) end({ code: script.code ?? 0 })
    })
    return {
      stdout,
      stderr,
      exited,
      kill: (signal) => {
        launch.signals.push(signal)
        end({ code: null })
      },
    }
  }
  return { spawn, launches }
}

const SUCCESS = [
  JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses_1", part: { type: "step-start" } }),
  JSON.stringify({ type: "text", timestamp: 2, sessionID: "ses_1", part: { messageID: "msg_1", type: "text", text: "The build " } }),
  JSON.stringify({ type: "text", timestamp: 3, sessionID: "ses_1", part: { messageID: "msg_1", type: "text", text: "is green." } }),
  JSON.stringify({ type: "step_finish", timestamp: 4, sessionID: "ses_1", part: { type: "step-finish", cost: 0.0042, tokens: { input: 900, output: 120, reasoning: 0, cache: { read: 0, write: 0 } } } }),
]

async function cloudReady() {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  await t.admin("PUT", "/policies/models", { defaultModel: "qwen-coder" })
  markCloudWorkerSeen(t.db)
  const root = await mkdtemp(path.join(tmpdir(), "seyali-worker-"))
  const created = await t.den("/v1/cloud-automations", dev.key, {
    body: { name: "Build check", schedule: { kind: "weekly", timezone: "Asia/Kolkata", daysOfWeek: [1], hour: 8, minute: 0 }, action: { kind: "agent", instructions: "Check whether the main build is green" } },
  })
  assert.equal(created.status, 201)
  const detail = automationDetailSchema.parse(created.body)
  return { t, dev, root, detail }
}

test("the cloud worker runs a cloud Automation with the owner's own short-lived key and records what happened", async () => {
  const { t, dev, root, detail } = await cloudReady()
  assert.deepEqual([detail.revision.executionTarget, detail.revision.model.providerId], ["cloud", "openwork-cloud"])
  const engine = fakeEngine(t.db, { lines: SUCCESS })
  const run = automationRunSchema.parse((await t.den(`/v1/automations/${detail.automation.id}/run`, dev.key, { body: {} })).body.run)
  const worker = startCloudWorker(t.db, { bin: "/opt/seyali/bin/seyali", root, spawn: engine.spawn, pollMs: 10, heartbeatMs: 10 })
  try {
    const finished = automationRunSchema.parse(await waitForRun(t.db, run.id, 5_000, 10))
    assert.equal(finished.status, "succeeded")
    assert.deepEqual([finished.resultSummary, finished.usage, finished.modelId, finished.attemptCount], ["The build is green.", { inputTokens: 900, outputTokens: 120, costMicros: 4200 }, "qwen-coder", 1])
  } finally {
    await worker.stop()
  }

  const [launch] = engine.launches
  assert.ok(launch)
  assert.equal(launch.input.command, "/opt/seyali/bin/seyali")
  assert.deepEqual(launch.input.args, ["run", "--standalone", "--format", "json", "--model", "paraframes/qwen-coder", "--title", "Build check"], "the organization default model, through Guard")
  assert.equal(launch.input.stdin, "Check whether the main build is green", "instructions go on stdin, never on the command line")
  const runDir = path.join(root, "runs", run.id)
  assert.equal(launch.input.cwd, path.join(runDir, "work"))
  assert.deepEqual(Object.keys(launch.input.env).sort(), ["HOME", "LANG", "PARAFRAMES_MODEL_API_KEY_FILE", "PARAFRAMES_MODEL_BASE_URL", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"])
  assert.equal(launch.input.env.PARAFRAMES_MODEL_BASE_URL, `${PUBLIC_URL}/v1`)
  assert.equal(launch.input.env.HOME, path.join(runDir, "home"))
  assert.equal(launch.input.env.PARAFRAMES_MODEL_API_KEY_FILE, path.join(runDir, "secrets", "model-key"), "the key is in a file, never in the environment")
  assert.ok(!Object.values(launch.input.env).includes(launch.key))
  assert.ok(launch.keyWorked, "the engine's key is a live personal key")
  assert.equal(authenticate(t.db, launch.key, ["personal"]), undefined, "and it is revoked when the run ends")
  assert.deepEqual(await readdir(path.join(root, "runs")), [], "the run's folder is removed")

  const receipt = automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${run.id}`, dev.key)).body)
  assert.deepEqual(receipt.events.map((event) => event.type), ["user", "assistant", "usage", "terminal"])
  assert.equal(receipt.events[0]?.payload.executionTarget, "cloud")
  await rm(root, { recursive: true, force: true })
})

test("a cloud run that overruns its limit is stopped, and a cancelled one is stopped at the next check", async () => {
  const { t, dev, root, detail } = await cloudReady()
  const engine = fakeEngine(t.db, { lines: [SUCCESS[1] ?? ""], hang: true })
  t.db.prepare("UPDATE automation_revisions SET maximum_runtime_ms = 50 WHERE automation_id = ?").run(detail.automation.id)
  const slow = automationRunSchema.parse((await t.den(`/v1/automations/${detail.automation.id}/run`, dev.key, { body: {} })).body.run)
  const worker = startCloudWorker(t.db, { bin: "seyali", root, spawn: engine.spawn, pollMs: 10, heartbeatMs: 10, killGraceMs: 10 })
  try {
    const timedOut = automationRunSchema.parse(await waitForRun(t.db, slow.id, 5_000, 10))
    assert.deepEqual([timedOut.status, timedOut.error?.code, timedOut.resultSummary], ["failed", "execution_timed_out", "The build"])
    assert.deepEqual(engine.launches[0]?.signals, ["SIGTERM"])

    t.db.prepare("UPDATE automation_revisions SET maximum_runtime_ms = 600000 WHERE automation_id = ?").run(detail.automation.id)
    const cancelled = automationRunSchema.parse((await t.den(`/v1/automations/${detail.automation.id}/run`, dev.key, { body: {} })).body.run)
    for (let tries = 0; engine.launches.length < 2 && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal((await t.den(`/v1/automation-runs/${cancelled.id}/cancel`, dev.key, { body: {} })).status, 200)
    const stopped = automationRunSchema.parse(await waitForRun(t.db, cancelled.id, 5_000, 10))
    assert.deepEqual([stopped.status, stopped.error?.code], ["cancelled", "cancelled"])
    assert.equal(authenticate(t.db, engine.launches[1]?.key ?? "", ["personal"]), undefined)
  } finally {
    await worker.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test("a one-off cloud run can be started and awaited without creating an Automation the person sees", async () => {
  const { t, dev, root } = await cloudReady()
  const engine = fakeEngine(t.db, { lines: [JSON.stringify({ type: "error", error: { type: "unknown", message: "Seyali Guard refused the request: budget reached" } })], code: 1 })
  const worker = startCloudWorker(t.db, { bin: "seyali", root, spawn: engine.spawn, pollMs: 10, heartbeatMs: 10 })
  try {
    const owner = getMember(t.db, dev.record.id)
    assert.ok(owner)
    const runId = startCloudRun(t.db, owner, { instructions: "What changed in billing this week?", name: "Question from chat", trigger: "manual" })
    const finished = automationRunSchema.parse(await waitForRun(t.db, runId, 5_000, 10))
    assert.deepEqual([finished.status, finished.error?.code, finished.error?.message], ["failed", "execution_failed", "Seyali Guard refused the request: budget reached"])
    const listed = automationListSchema.parse((await t.den("/v1/automations", dev.key)).body)
    assert.deepEqual(listed.items.map((item) => item.automation.name), ["Build check"])
  } finally {
    await worker.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test("the real spawner feeds instructions on stdin, keeps only the given environment, and reports a missing binary", async () => {
  const echo = spawnProcess({
    command: process.execPath,
    args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify({s,keys:Object.keys(process.env).filter(k=>!k.startsWith('NODE')).sort()})))"],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "", PARAFRAMES_MODEL_API_KEY: "sey_test" },
    stdin: "Check the build",
  })
  let out = ""
  for await (const chunk of echo.stdout) out += String(chunk)
  assert.deepEqual(await echo.exited, { code: 0 })
  const seen = JSON.parse(out) as { s: string; keys: string[] }
  assert.equal(seen.s, "Check the build")
  assert.deepEqual(seen.keys.filter((key) => key !== "LC_CTYPE"), ["PARAFRAMES_MODEL_API_KEY", "PATH"])

  const missing = spawnProcess({ command: path.join(tmpdir(), "no-such-seyali"), args: [], cwd: tmpdir(), env: {}, stdin: "" })
  const exit = await missing.exited
  assert.equal(exit.code, null)
  assert.match(exit.error ?? "", /ENOENT/)
})
