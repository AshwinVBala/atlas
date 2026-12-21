export * as ParaframesCodingPlugin from "./paraframes-coding.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Schedule } from "effect"
import { Paraframes } from "../paraframes.js"
import { Permission } from "../permission.js"
import { fileDiff } from "../tool/plugin/file-diff.js"

/**
 * ParaFrames: coding metrics for the Seyali Admin Console. Only counts leave the machine: lines the agent proposed,
 * wrote and removed, and successful `git commit` runs, per session. No paths, code, or commands are sent.
 */

export interface Counts {
  linesAdded: number
  linesRemoved: number
  linesAccepted: number
  commits: number
}

const empty = (): Counts => ({ linesAdded: 0, linesRemoved: 0, linesAccepted: 0, commits: 0 })

const FILE_TOOLS = new Set(["edit", "write", "patch"])
const GIT_COMMIT = /(?:^|[\s;&|(])git(?:\s+(?:-[Cc]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+commit(?=\s|$|;|&|\|)/g

function lines(text: string) {
  if (!text) return 0
  const body = text.endsWith("\n") ? text.slice(0, -1) : text
  return body.split("\n").length
}

function field(value: unknown, key: string) {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined
  return Reflect.get(value, key)
}

/** Lines a file tool would have added, read from its input, for a change the member declined. */
function proposedAdditions(tool: string, input: unknown) {
  if (tool === "edit") {
    const before = field(input, "oldString")
    const after = field(input, "newString")
    return typeof before === "string" && typeof after === "string" ? fileDiff("edit", before, after).additions : 0
  }
  if (tool === "write") {
    const content = field(input, "content")
    return typeof content === "string" ? lines(content) : 0
  }
  const patch = field(input, "patchText")
  if (typeof patch !== "string") return 0
  return patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).length
}

/** The successful `git commit` runs in a shell command. */
export function commitsIn(command: string) {
  return Array.from(command.matchAll(GIT_COMMIT)).filter((match) => !/--dry-run\b/.test(command.slice(match.index)))
    .length
}

export type ToolOutcome =
  | { readonly tool: string; readonly input: unknown; readonly status: "completed"; readonly metadata: unknown }
  | { readonly tool: string; readonly input: unknown; readonly status: "declined" }

/** What one finished tool call adds to the coding metrics. Undefined when it changes none. */
export function countsOf(outcome: ToolOutcome): Counts | undefined {
  if (outcome.tool === "shell") {
    if (outcome.status !== "completed" || field(outcome.metadata, "exit") !== 0) return undefined
    const command = field(outcome.input, "command")
    const commits = typeof command === "string" ? commitsIn(command) : 0
    return commits ? { ...empty(), commits } : undefined
  }
  if (!FILE_TOOLS.has(outcome.tool)) return undefined
  if (outcome.status === "declined") {
    const proposed = proposedAdditions(outcome.tool, outcome.input)
    return proposed ? { ...empty(), linesAdded: proposed } : undefined
  }
  const files = field(outcome.metadata, "files")
  if (!Array.isArray(files)) return undefined
  const counts = empty()
  for (const file of files) {
    const additions = field(file, "additions")
    const deletions = field(file, "deletions")
    if (typeof additions === "number") {
      counts.linesAdded += additions
      counts.linesAccepted += additions
    }
    if (typeof deletions === "number") counts.linesRemoved += deletions
  }
  return counts.linesAdded || counts.linesRemoved ? counts : undefined
}

/** Counts per session waiting to be sent, kept across failed sends. */
export function ledger() {
  const pending = new Map<string, Counts>()
  const add = (sessionID: string, counts: Counts) => {
    const total = pending.get(sessionID) ?? empty()
    total.linesAdded += counts.linesAdded
    total.linesRemoved += counts.linesRemoved
    total.linesAccepted += counts.linesAccepted
    total.commits += counts.commits
    pending.set(sessionID, total)
  }
  const flush = async (send: (sessionID: string, counts: Counts) => Promise<boolean>) => {
    for (const [sessionID, counts] of Array.from(pending)) {
      pending.delete(sessionID)
      if (!(await send(sessionID, counts))) {
        add(sessionID, counts)
        return
      }
    }
  }
  return { add, flush, size: () => pending.size }
}

/** Posts one session's counts to the console that serves the member's model endpoint. */
export function sender(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch) {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  const key = env.PARAFRAMES_MODEL_API_KEY?.trim()
  if (!baseURL || !key || !Paraframes.hostAllowed(baseURL)) return undefined
  const url = new URL("/seyali/v1/coding-events", baseURL)
  return (sessionID: string, counts: Counts) =>
    fetcher(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sessionID, ...counts }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    }).then(
      (response) => response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429),
      () => false,
    )
}

const declined = (error: unknown) =>
  error instanceof Permission.CorrectedError || error instanceof Permission.DeclinedError

export const Plugin = define({
  id: "seyali.paraframes.coding",
  effect: Effect.fn(function* (ctx) {
    const send = sender()
    if (!send) return
    const pending = ledger()
    const flush = Effect.promise(() => pending.flush(send))
    yield* ctx.tool.hook("execute.after", (event) => {
      const counts =
        event.status === "completed"
          ? countsOf({ tool: event.tool, input: event.input, status: "completed", metadata: event.result.metadata })
          : declined(event.error.error)
            ? countsOf({ tool: event.tool, input: event.input, status: "declined" })
            : undefined
      if (counts) pending.add(event.sessionID, counts)
      return Effect.void
    })
    yield* flush.pipe(Effect.repeat(Schedule.spaced(Duration.seconds(30))), Effect.forkScoped)
    yield* Effect.addFinalizer(() => (pending.size() ? flush.pipe(Effect.timeout(Duration.seconds(5)), Effect.ignore) : Effect.void))
  }),
})
