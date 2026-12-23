import { spawn as spawnChild } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import type { Readable } from "node:stream"
import type { AutomationError } from "@openwork/types/automations"
import { claimCloudRun, cloudLease, completeRun, extendCloudLease, getRun, markCloudWorkerSeen, recordEvent, type Claimed } from "./automations.ts"
import type { Db } from "./db.ts"
import { publicUrl } from "./den.ts"
import { issueKey, revokeKey } from "./identity.ts"
import { isRecord, parseJson, record, text } from "./json.ts"
import { endSession, prepareLayout, sessionCommand, sessionLayout, writeSecret, type Sandbox, type SessionCommand } from "./sandbox.ts"
import { readSettings } from "./settings.ts"

export type Exit = { code: number | null; error?: string }

export interface WorkerProcess {
  readonly stdout: Readable
  readonly stderr: Readable
  readonly exited: Promise<Exit>
  kill(signal: NodeJS.Signals): void
}

export type SpawnInput = { command: string; args: readonly string[]; cwd: string; env: Record<string, string>; stdin: string }
export type Spawn = (input: SpawnInput) => WorkerProcess

export type WorkerOptions = {
  bin: string
  root: string
  concurrency?: number
  consoleUrl?: string
  spawn?: Spawn
  sandbox?: Sandbox
  pollMs?: number
  heartbeatMs?: number
  killGraceMs?: number
  workerId?: string
  limiter?: WorkerLimiter
  onError?: (error: unknown) => void
}

export type WorkerLimiter = { take(): boolean; release(): void }

export function sharedLimiter(slots: number): WorkerLimiter {
  let used = 0
  return {
    take() {
      if (used >= slots) return false
      used++
      return true
    },
    release() {
      used = Math.max(0, used - 1)
    },
  }
}

type StopReason = "cancelled" | "timed_out" | "lease_lost"

const SUMMARY_LIMIT = 20_000
const TEXT_LIMIT = 200_000
const STDERR_LIMIT = 4_000
const KEY_SLACK_MS = 5 * 60_000

export const spawnProcess: Spawn = (input) => {
  const child = spawnChild(input.command, [...input.args], { cwd: input.cwd, env: input.env, stdio: ["pipe", "pipe", "pipe"] })
  const exited = new Promise<Exit>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error: error.message }))
    child.once("exit", (code) => resolve({ code }))
  })
  child.stdin.once("error", () => undefined)
  child.stdin.end(input.stdin)
  return { stdout: child.stdout, stderr: child.stderr, exited, kill: (signal) => void child.kill(signal) }
}

export function engineArgs(modelId: string, variant: string | null, title: string) {
  return ["run", "--standalone", "--format", "json", "--model", `paraframes/${modelId}${variant ? `#${variant}` : ""}`, "--title", title]
}

type Output = { text: string; messageId: string | null; inputTokens: number | null; outputTokens: number | null; cost: number | null; error: string | null }

const numberOr = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)

function readLine(output: Output, line: string) {
  if (!line.trim()) return
  let event: unknown
  try {
    event = parseJson(line)
  } catch {
    output.text = `${output.text}${line}\n`.slice(0, TEXT_LIMIT)
    return
  }
  if (!isRecord(event)) return
  const part = record(event.part)
  if (event.type === "text") {
    const messageId = text(part.messageID) ?? null
    const separator = output.messageId !== null && messageId !== output.messageId && output.text ? "\n\n" : ""
    output.messageId = messageId
    output.text = `${output.text}${separator}${text(part.text) ?? ""}`.slice(0, TEXT_LIMIT)
  } else if (event.type === "step_finish") {
    const tokens = record(part.tokens)
    output.inputTokens = (output.inputTokens ?? 0) + numberOr(tokens.input)
    output.outputTokens = (output.outputTokens ?? 0) + numberOr(tokens.output)
    output.cost = (output.cost ?? 0) + numberOr(part.cost)
  } else if (event.type === "error") {
    output.error = text(record(event.error).message) ?? "The agent stopped with an error"
  }
}

async function collect(stream: Readable, onLine: (line: string) => void) {
  let pending = ""
  for await (const chunk of stream) {
    pending += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) onLine(line)
  }
  if (pending) onLine(pending)
}

async function tail(stream: Readable) {
  let kept = ""
  for await (const chunk of stream) kept = `${kept}${typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")}`.slice(-STDERR_LIMIT)
  return kept.trim()
}

async function prepareRunDir(root: string, runId: string) {
  const runs = path.join(root, "runs")
  await mkdir(runs, { recursive: true, mode: 0o700 })
  const layout = sessionLayout(path.join(runs, runId))
  await rm(layout.root, { recursive: true, force: true })
  await prepareLayout(layout)
  return layout
}

export async function runCloudJob(db: Db, claimed: Claimed, options: WorkerOptions & { workerId: string; register?: (kill: () => void) => () => void }) {
  const { run, automation, revision, model } = claimed
  const lease = cloudLease(options.workerId, automation.owner_member_id)
  const attempt = run.attempt_count
  let sequence = 0
  const event = (type: "user" | "assistant" | "usage" | "terminal", payload: Record<string, unknown>) => {
    sequence += 1
    try {
      recordEvent(db, lease, run.id, { attempt, sequence, type, payload, createdAt: Date.now() })
    } catch (error) {
      options.onError?.(error)
    }
  }
  const finish = (status: "succeeded" | "failed" | "cancelled", error: AutomationError | null, output?: Output) => {
    const usage = {
      inputTokens: output?.inputTokens ?? null,
      outputTokens: output?.outputTokens ?? null,
      costMicros: output?.cost === null || output?.cost === undefined ? null : Math.round(output.cost * 1_000_000),
    }
    const resultSummary = output?.text.trim().slice(0, SUMMARY_LIMIT) || null
    if (resultSummary) event("assistant", { text: resultSummary })
    event("usage", usage)
    event("terminal", { status, executionTarget: "cloud" })
    try {
      completeRun(db, lease, run.id, { attempt, status, sessionId: null, workspaceId: null, resultSummary, usage, error })
    } catch (failure) {
      options.onError?.(failure)
    }
  }

  event("user", { text: revision.instructions, executionTarget: "cloud" })
  const base = options.consoleUrl?.replace(/\/+$/, "") ?? publicUrl(readSettings(db))
  if (!base) {
    finish("failed", { code: "execution_runtime_unavailable", message: "The console has no public address, so the cloud worker cannot reach Seyali Guard. Set it in Security.", retryable: false })
    return
  }
  const plan = options.sandbox?.plan() ?? { kind: "off" as const }
  if (plan.kind === "blocked") {
    finish("failed", { code: "execution_runtime_unavailable", message: plan.reason.slice(0, 2_000), retryable: false })
    return
  }
  const key = issueKey(db, { memberId: automation.owner_member_id, kind: "personal", name: "Seyali cloud worker", lifetimeMs: revision.maximum_runtime_ms + KEY_SLACK_MS })
  let workDir: string | null = null
  let launched: SessionCommand | null = null
  const timers: NodeJS.Timeout[] = []
  let unregister: () => void = () => undefined
  try {
    const layout = await prepareRunDir(options.root, run.id)
    workDir = layout.root
    const keyFile = await writeSecret(layout, "model-key", key.secret)
    const command = await sessionCommand(plan, layout, [options.bin, ...engineArgs(model.modelId, model.variant, automation.name)], {
      PARAFRAMES_MODEL_BASE_URL: `${base}/v1`,
      PARAFRAMES_MODEL_API_KEY_FILE: keyFile,
    })
    launched = command
    const child = (options.spawn ?? spawnProcess)({ command: command.command, args: command.args, cwd: layout.work, env: command.env, stdin: revision.instructions })
    const halt: { reason: StopReason | null } = { reason: null }
    const kill = (reason: StopReason) => {
      if (halt.reason) return
      halt.reason = reason
      child.kill("SIGTERM")
      timers.push(setTimeout(() => child.kill("SIGKILL"), options.killGraceMs ?? 5_000))
    }
    unregister = options.register?.(() => kill("lease_lost")) ?? unregister
    timers.push(setTimeout(() => kill("timed_out"), revision.maximum_runtime_ms))
    timers.push(
      setInterval(() => {
        const current = getRun(db, run.id)
        if (!current || current.lease_owner !== lease.owner || current.attempt_count !== attempt) return kill("lease_lost")
        if (current.cancel_requested) return kill("cancelled")
        extendCloudLease(db, current)
      }, options.heartbeatMs ?? 10_000),
    )
    const output: Output = { text: "", messageId: null, inputTokens: null, outputTokens: null, cost: null, error: null }
    const ended = child.exited.then(async (exit) => {
      await endSession(command)
      return exit
    })
    const [exit, , stderr] = await Promise.all([ended, collect(child.stdout, (line) => readLine(output, line)), tail(child.stderr)])
    const reason = halt.reason
    if (reason === "lease_lost") return
    if (reason === "cancelled") return finish("cancelled", { code: "cancelled", message: "Cancelled while it was running", retryable: false }, output)
    if (reason === "timed_out")
      return finish("failed", { code: "execution_timed_out", message: `Stopped after ${Math.round(revision.maximum_runtime_ms / 60_000)} minutes, the most this Automation may run`, retryable: false }, output)
    if (exit.code === 0 && !output.error) return finish("succeeded", null, output)
    const message = output.error ?? exit.error ?? (stderr || `The Seyali CLI exited with code ${exit.code ?? "unknown"}`)
    return finish("failed", { code: "execution_failed", message: message.slice(0, 2_000), retryable: false }, output)
  } catch (error) {
    finish("failed", { code: "internal_error", message: error instanceof Error ? error.message.slice(0, 2_000) : "The cloud worker failed", retryable: false })
  } finally {
    for (const timer of timers) clearTimeout(timer)
    unregister()
    if (launched) await endSession(launched)
    revokeKey(db, key.record.id)
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch((error: unknown) => options.onError?.(error))
  }
}

export function startCloudWorker(db: Db, options: WorkerOptions) {
  const workerId = options.workerId ?? randomBytes(6).toString("hex")
  const concurrency = Math.max(1, options.concurrency ?? 2)
  const active = new Set<Promise<void>>()
  const kills = new Set<() => void>()
  let stopped = false
  const register = (kill: () => void) => {
    kills.add(kill)
    return () => void kills.delete(kill)
  }
  const poll = () => {
    if (stopped) return
    try {
      markCloudWorkerSeen(db)
      while (active.size < concurrency && (options.limiter?.take() ?? true)) {
        const claimed = claimCloudRun(db, workerId)
        if (!claimed) {
          options.limiter?.release()
          break
        }
        const job: Promise<void> = runCloudJob(db, claimed, { ...options, workerId, register })
          .catch((error: unknown) => options.onError?.(error))
          .finally(() => {
            active.delete(job)
            options.limiter?.release()
          })
        active.add(job)
      }
    } catch (error) {
      options.onError?.(error)
    }
  }
  poll()
  const timer = setInterval(poll, options.pollMs ?? 5_000)
  return {
    workerId,
    poll,
    async stop() {
      stopped = true
      clearInterval(timer)
      for (const kill of kills) kill()
      await Promise.all(active)
    },
  }
}
