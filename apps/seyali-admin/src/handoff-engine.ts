import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { rm } from "node:fs/promises"
import { z } from "zod"
import { isRecord, parseJson } from "./json.ts"
import { endSession, sessionCommand, writeSecret, type SandboxPlan, type SessionCommand, type SessionLayout } from "./sandbox.ts"

export type EngineModel = { providerID: string; id: string; variant?: string | undefined }

export interface CloudEngine {
  importSession(data: unknown, directory: string): Promise<void>
  exportSession(sessionId: string): Promise<unknown>
  deleteSession(sessionId: string): Promise<void>
  session(sessionId: string): Promise<unknown>
  messages(sessionId: string, limit: number): Promise<unknown[]>
  active(): Promise<ReadonlySet<string>>
  prompt(sessionId: string, messageId: string, text: string): Promise<void>
  setModel(sessionId: string, model: EngineModel): Promise<void>
  interrupt(sessionId: string): Promise<boolean>
  permissions(sessionId: string): Promise<unknown[]>
  replyPermission(sessionId: string, requestId: string, decision: "once" | "reject"): Promise<void>
  forms(sessionId: string): Promise<unknown[]>
  replyForm(sessionId: string, formId: string, answer: Record<string, unknown>): Promise<void>
  cancelForm(sessionId: string, formId: string): Promise<void>
  stop(): Promise<void>
}

export type EngineLaunch = { bin: string; cwd: string; env: Record<string, string>; session?: { layout: SessionLayout; plan: SandboxPlan } }
export type Launcher = (input: EngineLaunch) => Promise<CloudEngine>

export class EngineError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const START_TIMEOUT_MS = 60_000
const STOP_GRACE_MS = 5_000
const REQUEST_TIMEOUT_MS = 30_000
const Listening = z.object({ url: z.string() })
const Envelope = z.object({ data: z.unknown() })
const Interrupted = z.object({ interrupted: z.boolean() })

function listeningUrl(line: string) {
  const trimmed = line.trim()
  let candidate: string | undefined
  if (trimmed.startsWith("{")) {
    try {
      const parsed = Listening.safeParse(parseJson(trimmed))
      candidate = parsed.success ? parsed.data.url : undefined
    } catch {
      candidate = undefined
    }
  } else {
    candidate = /server listening on (\S+)/.exec(trimmed)?.[1]
  }
  if (!candidate || !URL.canParse(candidate)) return null
  const url = new URL(candidate)
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port ? url.origin : null
}

const SERVE_ARGS = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]

async function engineCommand(input: EngineLaunch, password: string): Promise<SessionCommand & { passwordFile: string | null }> {
  if (!input.session) return { command: input.bin, args: SERVE_ARGS, env: { ...input.env, OPENCODE_SERVER_PASSWORD: password }, cgroup: null, ports: null, passwordFile: null }
  const passwordFile = await writeSecret(input.session.layout, `server-password-${randomBytes(12).toString("hex")}`, password)
  try {
    const command = await sessionCommand(input.session.plan, input.session.layout, [input.bin, ...SERVE_ARGS], { ...input.env, OPENCODE_SERVER_PASSWORD_FILE: passwordFile })
    return { ...command, passwordFile }
  } catch (error) {
    await rm(passwordFile, { force: true })
    throw error
  }
}

export const launchEngine: Launcher = async (input) => {
  const password = randomBytes(24).toString("base64url")
  const command = await engineCommand(input, password).catch((error: unknown) => {
    throw new EngineError(503, error instanceof Error ? error.message : "The engine could not be prepared.")
  })
  const forget = () => (command.passwordFile ? rm(command.passwordFile, { force: true }).catch(() => undefined) : Promise.resolve(undefined))
  const child = spawn(command.command, command.args, {
    cwd: input.cwd,
    env: command.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdin.on("error", () => undefined)
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000)
  })
  const ended = new Promise<void>((resolve) => {
    child.once("exit", () => resolve())
    child.once("error", () => resolve())
  }).then(() => endSession(command))
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve())
    child.once("error", () => resolve())
  })
  const exited = Promise.all([ended, closed]).then(() => undefined)
  const stop = async () => {
    child.stdin.end()
    const term = setTimeout(() => child.kill("SIGTERM"), STOP_GRACE_MS)
    const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS * 2)
    await exited
    clearTimeout(term)
    clearTimeout(kill)
  }
  return new Promise<CloudEngine>((resolve, reject) => {
    let pending = ""
    let settled = false
    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void forget()
      void stop()
      reject(new EngineError(503, message))
    }
    const timer = setTimeout(() => fail("The engine did not start in time."), START_TIMEOUT_MS)
    child.once("error", (error) => fail(`The engine could not start: ${error.message}`))
    child.once("close", (code) => fail(`The engine exited with code ${code ?? "unknown"} before it listened. ${stderr.trim()}`.trim()))
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return
      pending += chunk.toString("utf8")
      for (const line of pending.split("\n").slice(0, -1)) {
        const url = listeningUrl(line)
        if (!url) continue
        settled = true
        clearTimeout(timer)
        void forget().then(() => resolve(engineClient(url, password, stop)))
        return
      }
      pending = pending.split("\n").at(-1) ?? ""
    })
  })
}

const segment = (value: string) => encodeURIComponent(value)

export function engineClient(base: string, password: string, stop: () => Promise<void>, fetcher: typeof fetch = fetch): CloudEngine {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetcher(`${base}${path}`, {
      method,
      headers: { authorization, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const raw = await response.text()
    if (!response.ok) throw new EngineError(response.status, `The engine answered ${response.status}: ${raw.slice(0, 500)}`)
    return raw ? parseJson(raw) : null
  }
  const data = async (method: string, path: string, body?: unknown) => Envelope.parse(await call(method, path, body)).data
  const list = async (path: string) => {
    const value = await data("GET", path)
    return Array.isArray(value) ? value : []
  }
  return {
    async importSession(session, directory) {
      await call("POST", "/api/experimental/session/import", { ...(isRecord(session) ? session : {}), location: { directory } })
    },
    exportSession: (sessionId) => data("GET", `/api/experimental/session/${segment(sessionId)}/export`),
    async deleteSession(sessionId) {
      await call("DELETE", `/api/session/${segment(sessionId)}`)
    },
    session: (sessionId) => data("GET", `/api/session/${segment(sessionId)}`),
    messages: async (sessionId, limit) => (await list(`/api/session/${segment(sessionId)}/message?order=desc&limit=${Math.min(Math.max(limit, 1), 200)}`)).reverse(),
    async active() {
      const value = await data("GET", "/api/session/active")
      return new Set(isRecord(value) ? Object.keys(value) : [])
    },
    async prompt(sessionId, messageId, text) {
      await call("POST", `/api/session/${segment(sessionId)}/prompt`, { id: messageId, text })
    },
    async setModel(sessionId, model) {
      await call("POST", `/api/session/${segment(sessionId)}/model`, { model })
    },
    async interrupt(sessionId) {
      return Interrupted.parse(await call("POST", `/api/session/${segment(sessionId)}/interrupt`, {})).interrupted
    },
    permissions: (sessionId) => list(`/api/session/${segment(sessionId)}/permission`),
    async replyPermission(sessionId, requestId, decision) {
      await call("POST", `/api/session/${segment(sessionId)}/permission/${segment(requestId)}/reply`, { decision })
    },
    forms: (sessionId) => list(`/api/session/${segment(sessionId)}/form`),
    async replyForm(sessionId, formId, answer) {
      await call("POST", `/api/session/${segment(sessionId)}/form/${segment(formId)}/reply`, { answer })
    },
    async cancelForm(sessionId, formId) {
      await call("DELETE", `/api/session/${segment(sessionId)}/form/${segment(formId)}`)
    },
    stop,
  }
}
