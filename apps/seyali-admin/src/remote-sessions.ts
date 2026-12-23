import { createHash, randomBytes } from "node:crypto"
import {
  effectiveRemoteSessionAccess,
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  unchosenRemoteSessionAccess,
  type DesktopRunnerInventory,
  type RemoteSessionAccessMode,
  type RemoteSessionAnswerInput,
  type RemoteSessionCommandCompleteRequest,
  type RemoteSessionCommandSessionReport,
  type RemoteSessionPending,
  type RemoteSessionReadResult,
  type RemoteSessionRequestCompleteRequest,
  type RunnerSessionReport,
  remoteSessionModelSchema,
  remoteSessionReadInputSchema,
  remoteSessionSendInputSchema,
  remoteSessionStopInputSchema,
} from "@openwork/types/automations"
import { z } from "zod"
import { disconnectRunner, getRunner, memberRunners, runnerCapabilities, type RunnerRecord } from "./automations.ts"
import type { Db } from "./db.ts"
import type { RunnerAuth } from "./den.ts"
import { getMember, type Member } from "./identity.ts"
import { now } from "./ids.ts"
import { many } from "./json.ts"
import { effectiveRetention } from "./policy.ts"
import type { PushIntent } from "./push.ts"
import { readSettings } from "./settings.ts"

export const ONLINE_WINDOW_MS = 150_000
export const STREAM_GRACE_MS = 10_000
export const COMMAND_TTL_MS = 10 * 60_000
export const REQUEST_TTL_MS = 2 * 60_000
export const REQUEST_ANSWER_GRACE_MS = 60_000
export const RESULT_TTL_MS = 2 * 60_000
export const TAIL_TTL_MS = 15 * 60_000
export const FINISHED_COMMAND_TTL_MS = 60 * 60_000
export const MAX_WAIT_MS = 20_000
export const PUSH_DEBOUNCE_MS = 60_000
export const SESSION_LIST_LIMIT = 200
const PREVIEW_LENGTH = 280
const WORK_COMMANDS = 10
const WORK_REQUESTS = 5
export const QUEUE_LIMIT = 20
export const HOLDER_RETENTION_MS = 30 * 86_400_000
const HOLDER_TOUCH_MS = 86_400_000

const HolderRow = z.object({
  command_id: z.string(),
  member_id: z.string(),
  runner_id: z.string(),
  kind: z.enum(["remote_session_create", "remote_session_attach"]),
  workspace_id: z.string(),
  session_id: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
})

type ReadInput = z.infer<typeof remoteSessionReadInputSchema>
type SendInput = z.infer<typeof remoteSessionSendInputSchema>
type StopInput = z.infer<typeof remoteSessionStopInputSchema>
export type SessionModel = z.infer<typeof remoteSessionModelSchema>
export type RequestCall =
  | { action: "read"; input: ReadInput }
  | { action: "send"; input: SendInput }
  | { action: "stop"; input: StopInput }
  | { action: "answer"; input: RemoteSessionAnswerInput }
type SessionError = { code: string; message: string }
type Outcome = Extract<RemoteSessionRequestCompleteRequest, { status: "done" }>["outcome"]
type Progress = Omit<RemoteSessionCommandSessionReport, "tail" | "finalText">

export class RemoteSessionError extends Error {
  readonly status: 400 | 403 | 404 | 409
  readonly code: string
  readonly retryable: boolean
  readonly extra: Record<string, unknown>
  constructor(status: 400 | 403 | 404 | 409, code: string, message: string, retryable = false, extra: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.retryable = retryable
    this.extra = extra
  }
}

type CommandRecord = {
  id: string
  memberId: string
  runnerId: string
  kind: "remote_session_create" | "remote_session_attach"
  title: string
  prompt: string | null
  model: { providerId: string; modelId: string; variant: string | null } | null
  workspaceId: string | null
  sessionId: string | null
  createdAt: number
  expiresAt: number
  updatedAt: number
  status: "queued" | "claimed" | "delivered" | "failed"
  error: SessionError | null
  retired: boolean
  lastObservedAt: number | null
  lastStoredAt: number | null
}

type RequestRecord = {
  id: string
  memberId: string
  runnerId: string
  commandId: string
  sessionRef: string
  workspaceId: string
  sessionId: string
  engine: "v1" | "v2" | null
  action: RequestCall["action"]
  call: RequestCall | null
  createdAt: number
  expiresAt: number
  updatedAt: number
  status: "queued" | "claimed" | "done" | "failed"
  outcome: Outcome | null
  error: SessionError | null
  completedAt: number | null
}

type SessionRecord = {
  ref: string
  memberId: string
  runnerId: string
  workspaceId: string
  sessionId: string
  title: string | null
  engine: "v1" | "v2" | null
  holder: string | null
  origin: "remote" | "local"
  listed: boolean
  working: boolean | null
  progress: Progress | null
  preview: string | null
  tail: RemoteSessionReadResult | null
  tailAt: number | null
  updatedAt: number
  expecting: boolean
  notified: Map<string, number>
}

type RunnerStream = { wake: (cursor: string) => void; valid: () => boolean; close: () => void }

type ComputerState = {
  runnerId: string
  memberId: string
  lastSeenAt: number | null
  streams: Set<RunnerStream>
  streamClosedAt: number | null
  inventory: DesktopRunnerInventory | null
  access: RemoteSessionAccessMode | null
  chosen: boolean | null
  sessionsAt: number | null
  contactAt: number | null
}

export type StreamEvent = { event: string; data: unknown }
type Subscriber = { memberId: string; ref: string | null; send: (message: StreamEvent) => void; valid: () => boolean; close: () => void }

export type SessionTarget = { commandId?: string | undefined; sessionRef?: string | undefined; sessionId?: string | undefined; workspaceId?: string | undefined; computerId?: string | undefined }

export type HubOptions = { now?: () => number; notify?: (memberId: string, intent: PushIntent) => void }

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString())
const randomId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`

export function sessionRefFor(runnerId: string, workspaceId: string, sessionId: string) {
  return `srf_${createHash("sha256").update(`${runnerId}\0${workspaceId}\0${sessionId}`).digest("base64url").slice(0, 32)}`
}

function titleFrom(prompt: string) {
  const line = prompt.split("\n").map((part) => part.trim()).find(Boolean) ?? "Task"
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

function pendingSummary(pending: RemoteSessionPending | null | undefined) {
  if (!pending) return null
  if (pending.kind === "permission") return { kind: "permission" as const, requestId: pending.requestId, title: pending.title }
  const first = pending.questions[0]
  return {
    kind: "question" as const,
    requestId: pending.requestId,
    question: first?.question ?? "",
    options: (first?.options ?? []).map((option) => option.label),
    multiple: first?.multiple ?? false,
    custom: first?.custom ?? false,
    questionCount: pending.questions.length,
  }
}

const RETRYABLE = new Set(["request_expired", "no_answer", "desktop_offline", "openwork_unreachable", "operation_timeout", "command_expired"])

export function createRemoteSessionHub(db: Db, options: HubOptions = {}) {
  const clock = options.now ?? now
  const computers = new Map<string, ComputerState>()
  const commands = new Map<string, CommandRecord>()
  const requests = new Map<string, RequestRecord>()
  const sessions = new Map<string, SessionRecord>()
  const subscribers = new Set<Subscriber>()
  const waiters = new Map<string, Set<() => void>>()
  const hidden = new Set<string>()
  let cursor = 0

  const computerState = (runnerId: string, memberId: string) => {
    const existing = computers.get(runnerId)
    if (existing && existing.memberId === memberId) return existing
    const created: ComputerState = { runnerId, memberId, lastSeenAt: null, streams: new Set(), streamClosedAt: null, inventory: null, access: null, chosen: null, sessionsAt: null, contactAt: null }
    computers.set(runnerId, created)
    return created
  }

  const policy = () => readSettings(db).remoteSessions

  const zeroRetention = (memberId: string) => {
    const member = getMember(db, memberId)
    return !member || effectiveRetention(db, member).zeroDataRetention
  }

  const online = (row: RunnerRecord, at = clock()) => {
    if (row.disconnected_at !== null) return false
    const state = computers.get(row.id)
    if (state && state.streams.size > 0) return true
    const seen = state?.lastSeenAt ?? row.last_seen_at
    if (state?.streamClosedAt !== null && state?.streamClosedAt !== undefined && state.streamClosedAt >= seen) return at - state.streamClosedAt < STREAM_GRACE_MS
    return at - seen < ONLINE_WINDOW_MS
  }

  const lastSeen = (row: RunnerRecord) => computers.get(row.id)?.lastSeenAt ?? row.last_seen_at

  const offlineSince = (row: RunnerRecord, at = clock()) => {
    if (online(row, at)) return null
    if (row.disconnected_at !== null) return row.disconnected_at
    const state = computers.get(row.id)
    const seen = state?.lastSeenAt ?? row.last_seen_at
    if (state?.streamClosedAt !== null && state?.streamClosedAt !== undefined && state.streamClosedAt >= seen) return state.streamClosedAt + STREAM_GRACE_MS
    return seen + ONLINE_WINDOW_MS
  }

  const accessOf = (row: RunnerRecord) => {
    const settings = policy()
    const capabilities = runnerCapabilities(row)
    const state = computers.get(row.id)
    const reported = state?.access ?? row.session_access ?? unchosenRemoteSessionAccess(capabilities.includes(REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY) && settings.optIn)
    const capped = effectiveRemoteSessionAccess(settings.ceiling, reported)
    const effective = capped === "all" && !capabilities.includes(REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY) ? "created" : capped
    const chosen = state?.chosen ?? (row.session_access_chosen === null ? true : row.session_access_chosen === 1)
    return { access: reported, chosen, effective }
  }

  const wake = (runnerId: string) => {
    const state = computers.get(runnerId)
    if (!state) return
    cursor += 1
    for (const stream of [...state.streams]) {
      if (stream.valid()) stream.wake(String(cursor))
      else stream.close()
    }
  }

  const resolve = (id: string) => {
    for (const waiter of waiters.get(id) ?? []) waiter()
    waiters.delete(id)
  }

  const emit = (memberId: string, message: StreamEvent, ref: string | null = null) => {
    for (const subscriber of [...subscribers]) {
      if (subscriber.memberId !== memberId) continue
      if (subscriber.ref !== null && ref !== null && subscriber.ref !== ref) continue
      if (!subscriber.valid()) {
        subscriber.close()
        continue
      }
      subscriber.send(message)
    }
  }

  const ownedRunner = (member: Member, computerId: string) => {
    const row = getRunner(db, computerId)
    if (!row || row.member_id !== member.id || !runnerCapabilities(row).includes(REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY))
      throw new RemoteSessionError(404, "unknown_computer", "That computer isn't one of yours.")
    return row
  }

  const usable = (row: RunnerRecord, capability: string) => {
    if (row.disconnected_at !== null) throw new RemoteSessionError(409, "computer_disconnected", "An admin disconnected this computer. Sign in to Seyali Agent on it again.")
    if (!runnerCapabilities(row).includes(capability))
      throw new RemoteSessionError(409, "desktop_update_required", "Update Seyali Agent on this computer to do this from your phone.")
    if (!online(row)) throw new RemoteSessionError(409, "desktop_offline", "This computer is offline. Open Seyali Agent on it, or try again when it's back.", true)
    const { effective } = accessOf(row)
    if (effective === "off") throw new RemoteSessionError(409, "remote_access_off", "This computer doesn't take tasks from other devices. Turn it on in Seyali Agent on the computer.")
    return effective
  }

  const roomFor = (runnerId: string) => {
    const waiting =
      [...commands.values()].filter((command) => command.runnerId === runnerId && (command.status === "queued" || command.status === "claimed")).length +
      [...requests.values()].filter((request) => request.runnerId === runnerId && (request.status === "queued" || request.status === "claimed")).length
    if (waiting >= QUEUE_LIMIT) throw new RemoteSessionError(409, "computer_busy", "This computer has too much waiting for it. Try again in a moment.", true)
  }

  const commandView = (command: CommandRecord) => {
    const ref = command.sessionId && command.workspaceId ? sessionRefFor(command.runnerId, command.workspaceId, command.sessionId) : null
    const state =
      command.status === "delivered" ? (command.kind === "remote_session_attach" ? "attached" : "started") : command.status === "failed" ? "failed" : "queued"
    return {
      target: "desktop" as const,
      commandId: command.id,
      kind: command.kind === "remote_session_attach" ? ("attach" as const) : ("create" as const),
      state,
      computerId: command.runnerId,
      workspaceId: command.workspaceId,
      sessionId: command.sessionId,
      sessionRef: ref,
      expiresAt: iso(command.expiresAt),
      error: command.error ? { ...command.error, retryable: RETRYABLE.has(command.error.code) } : null,
    }
  }

  const workspaceName = (state: ComputerState | undefined, workspaceId: string | null) =>
    workspaceId ? (state?.inventory?.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ?? null) : null

  const computerLabel = (row: RunnerRecord) =>
    computers.get(row.id)?.inventory?.computer.label ?? row.label ?? (row.platform === "darwin" ? "Mac" : row.platform === "win32" ? "Windows computer" : "Computer")

  const computerView = (row: RunnerRecord) => {
    const state = computers.get(row.id)
    const capabilities = runnerCapabilities(row)
    const access = accessOf(row)
    return {
      computerId: row.id,
      label: computerLabel(row),
      platform: row.platform === "cloud" ? null : row.platform,
      kind: row.platform === "cloud" ? ("cloud" as const) : ("computer" as const),
      appVersion: row.app_version,
      online: online(row),
      lastSeenAt: iso(lastSeen(row)),
      supportsAccess: capabilities.includes(REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY),
      canAnswer: capabilities.includes(REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY),
      access: access.access,
      chosen: access.chosen,
      effectiveAccess: access.effective,
      sessionsUpdatedAt: iso(state?.sessionsAt),
      workspaces: (state?.inventory?.workspaces ?? []).map((workspace) => ({ workspaceId: workspace.workspaceId, name: workspace.name, active: workspace.active })),
    }
  }

  const pendingAttach = (session: SessionRecord) =>
    [...commands.values()].find(
      (command) =>
        command.kind === "remote_session_attach" &&
        (command.status === "queued" || command.status === "claimed") &&
        command.runnerId === session.runnerId &&
        command.workspaceId === session.workspaceId &&
        command.sessionId === session.sessionId,
    ) ?? null

  const sessionView = (session: SessionRecord) => {
    const row = getRunner(db, session.runnerId)
    const state = computers.get(session.runnerId)
    const attaching = session.holder ? null : pendingAttach(session)
    const progress = session.progress
    return {
      key: session.ref,
      sessionRef: session.ref,
      computerId: session.runnerId,
      computerLabel: row ? computerLabel(row) : null,
      workspaceId: session.workspaceId,
      workspaceName: workspaceName(state, session.workspaceId),
      sessionId: session.sessionId,
      title: session.title,
      origin: session.origin,
      reach: session.holder ? ("reachable" as const) : attaching ? ("connecting" as const) : ("attachable" as const),
      commandId: session.holder ?? attaching?.id ?? null,
      state: progress ? progress.status : session.working === true ? ("running" as const) : session.working === false ? ("idle" as const) : ("unknown" as const),
      waitingFor: progress?.waitingFor ?? null,
      pending: pendingSummary(progress?.pending),
      pendingDetail: progress?.pending ?? null,
      latestStep: progress?.latestStep ?? null,
      preview: session.preview,
      error: progress?.error ?? null,
      updatedAt: iso(session.updatedAt),
    }
  }

  const startingView = (command: CommandRecord) => {
    const row = getRunner(db, command.runnerId)
    return {
      key: `command:${command.id}`,
      sessionRef: null,
      computerId: command.runnerId,
      computerLabel: row ? computerLabel(row) : null,
      workspaceId: command.workspaceId,
      workspaceName: workspaceName(computers.get(command.runnerId), command.workspaceId),
      sessionId: null,
      title: command.title,
      origin: "remote" as const,
      reach: "connecting" as const,
      commandId: command.id,
      state: command.status === "failed" ? ("error" as const) : ("starting" as const),
      waitingFor: null,
      pending: null,
      pendingDetail: null,
      latestStep: null,
      preview: null,
      error: command.error,
      updatedAt: iso(command.updatedAt),
    }
  }

  const visibleSession = (session: SessionRecord, row: RunnerRecord | undefined) => {
    if (!row || row.disconnected_at !== null || hidden.has(session.ref)) return false
    if (session.holder) return true
    return session.listed && accessOf(row).effective === "all"
  }

  const list = (member: Member, ref: string | null = null) => {
    sweep()
    const settings = policy()
    const rows = memberRunners(db, member.id).filter(
      (row) => row.disconnected_at === null && runnerCapabilities(row).includes(REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY),
    )
    const byId = new Map(rows.map((row) => [row.id, row]))
    const held = [...sessions.values()]
      .filter((session) => session.memberId === member.id && (ref === null || session.ref === ref) && visibleSession(session, byId.get(session.runnerId)))
      .map(sessionView)
    const starting =
      ref === null
        ? [...commands.values()]
            .filter((command) => command.memberId === member.id && command.kind === "remote_session_create" && command.status !== "delivered" && byId.has(command.runnerId))
            .map(startingView)
        : []
    const all = [...starting, ...held].sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "")).slice(0, SESSION_LIST_LIMIT)
    return { ceiling: settings.ceiling, optIn: settings.optIn, computers: rows.map(computerView), sessions: all }
  }

  const snapshot = (memberId: string) => {
    for (const subscriber of [...subscribers]) {
      if (subscriber.memberId !== memberId) continue
      const member = getMember(db, memberId)
      if (!member || !subscriber.valid()) {
        subscriber.close()
        continue
      }
      subscriber.send({ event: "snapshot", data: list(member, subscriber.ref) })
    }
  }

  const emitSession = (session: SessionRecord, tail: RemoteSessionReadResult | null = null) => {
    const view = sessionView(session)
    for (const subscriber of [...subscribers]) {
      if (subscriber.memberId !== session.memberId || (subscriber.ref !== null && subscriber.ref !== session.ref)) continue
      if (!subscriber.valid()) {
        subscriber.close()
        continue
      }
      subscriber.send({ event: "session", data: { session: view, ...(tail && subscriber.ref === session.ref ? { tail } : {}) } })
    }
  }

  const emitCommand = (command: CommandRecord) => {
    const view = commandView(command)
    emit(command.memberId, { event: "command", data: view }, view.sessionRef)
    resolve(command.id)
  }

  const emitRequest = (request: RequestRecord) => {
    emit(
      request.memberId,
      { event: "request", data: { requestId: request.id, commandId: request.commandId, sessionRef: request.sessionRef, action: request.action, state: requestState(request) } },
      request.sessionRef,
    )
    resolve(request.id)
  }

  const requestState = (request: RequestRecord) => {
    if (request.status === "failed") return "failed"
    if (request.status !== "done" || !request.outcome) return "pending"
    return { read: "done", send: "sent", stop: "stopped", answer: "answered" }[request.outcome.action]
  }

  const attachedSession = (command: CommandRecord) =>
    command.kind === "remote_session_attach" && command.workspaceId && command.sessionId
      ? sessions.get(sessionRefFor(command.runnerId, command.workspaceId, command.sessionId))
      : undefined

  const failCommand = (command: CommandRecord, error: SessionError, at: number) => {
    command.status = "failed"
    command.error = error
    command.prompt = null
    command.updatedAt = at
    emitCommand(command)
    const session = attachedSession(command)
    if (session) emitSession(session)
  }

  const failRequest = (request: RequestRecord, error: SessionError, at: number) => {
    request.status = "failed"
    request.error = error
    request.call = null
    request.completedAt = at
    request.updatedAt = at
    emitRequest(request)
  }

  const holds = (commandId: string) => [...sessions.values()].some((session) => session.holder === commandId)

  const sweep = (at = clock()) => {
    for (const command of commands.values()) {
      if (command.status === "queued" && command.expiresAt <= at) failCommand(command, { code: "command_expired", message: "The computer didn't pick this up in time." }, at)
      if ((command.status === "failed" || command.status === "delivered") && command.updatedAt + FINISHED_COMMAND_TTL_MS <= at && !holds(command.id)) commands.delete(command.id)
    }
    for (const request of requests.values()) {
      if (request.status === "queued" && request.expiresAt <= at) failRequest(request, { code: "request_expired", message: "The computer didn't pick this up in time." }, at)
      else if (request.status === "claimed" && request.expiresAt + REQUEST_ANSWER_GRACE_MS <= at) failRequest(request, { code: "no_answer", message: "The computer didn't answer in time." }, at)
      if (request.completedAt !== null && request.completedAt + RESULT_TTL_MS <= at) requests.delete(request.id)
    }
    for (const session of sessions.values()) {
      if (session.tailAt !== null && session.tailAt + TAIL_TTL_MS <= at) {
        session.tail = null
        session.tailAt = null
      }
    }
  }

  const push = (session: SessionRecord, kind: PushIntent["kind"], key: string, at: number) => {
    const last = session.notified.get(key)
    if (last !== undefined && at - last < PUSH_DEBOUNCE_MS) return
    if (kind === "permission" || kind === "question") {
      if (last !== undefined) return
    }
    session.notified.set(key, at)
    if (session.notified.size > 64) {
      const oldest = [...session.notified.entries()].sort((left, right) => left[1] - right[1])[0]
      if (oldest) session.notified.delete(oldest[0])
    }
    options.notify?.(session.memberId, { kind, sessionRef: session.ref, computerId: session.runnerId })
  }

  const upsertSession = (memberId: string, runnerId: string, workspaceId: string, sessionId: string, at: number) => {
    const ref = sessionRefFor(runnerId, workspaceId, sessionId)
    const existing = sessions.get(ref)
    if (existing) return existing
    const created: SessionRecord = {
      ref, memberId, runnerId, workspaceId, sessionId, title: null, engine: null, holder: null, origin: "local", listed: false, working: null,
      progress: null, preview: null, tail: null, tailAt: null, updatedAt: at, expecting: false, notified: new Map(),
    }
    sessions.set(ref, created)
    return created
  }

  const releaseHolder = (ref: string, commandId: string) => {
    const session = sessions.get(ref)
    if (!session || session.holder !== commandId) return
    const command = commands.get(commandId)
    if (command) command.retired = true
    session.holder = null
    session.progress = null
    db.prepare("DELETE FROM remote_session_holders WHERE command_id = ?").run(commandId)
    if (!session.listed) sessions.delete(ref)
    emitSession(session)
    snapshot(session.memberId)
  }

  const durable = (runnerId: string) => getRunner(db, runnerId)?.platform !== "cloud"

  const rememberHolder = (command: CommandRecord, at: number) => {
    if (!command.workspaceId || !command.sessionId || !durable(command.runnerId)) return
    db.prepare(
      `INSERT INTO remote_session_holders (command_id, member_id, runner_id, kind, workspace_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(runner_id, workspace_id, session_id) DO UPDATE SET command_id = excluded.command_id, member_id = excluded.member_id, kind = excluded.kind, created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(command.id, command.memberId, command.runnerId, command.kind, command.workspaceId, command.sessionId, at, at)
    command.lastStoredAt = at
  }

  const touchHolder = (command: CommandRecord, at: number) => {
    if (command.lastStoredAt === null || at - command.lastStoredAt < HOLDER_TOUCH_MS) return
    db.prepare("UPDATE remote_session_holders SET updated_at = ? WHERE command_id = ?").run(at, command.id)
    command.lastStoredAt = at
  }

  const restoreHolders = () => {
    const at = clock()
    db.prepare("DELETE FROM remote_session_holders WHERE updated_at < ?").run(at - HOLDER_RETENTION_MS)
    for (const row of many(HolderRow, db.prepare("SELECT * FROM remote_session_holders ORDER BY created_at").all())) {
      const runner = getRunner(db, row.runner_id)
      if (!runner || runner.member_id !== row.member_id || runner.disconnected_at !== null || runner.platform === "cloud") {
        db.prepare("DELETE FROM remote_session_holders WHERE command_id = ?").run(row.command_id)
        continue
      }
      const command: CommandRecord = {
        id: row.command_id,
        memberId: row.member_id,
        runnerId: row.runner_id,
        kind: row.kind,
        title: "",
        prompt: null,
        model: null,
        workspaceId: row.workspace_id,
        sessionId: row.session_id,
        createdAt: row.created_at,
        expiresAt: row.created_at + COMMAND_TTL_MS,
        updatedAt: row.updated_at,
        status: "delivered",
        error: null,
        retired: false,
        lastObservedAt: null,
        lastStoredAt: row.updated_at,
      }
      commands.set(command.id, command)
      const session = upsertSession(row.member_id, row.runner_id, row.workspace_id, row.session_id, row.updated_at)
      session.holder = command.id
      session.origin = row.kind === "remote_session_create" ? "remote" : "local"
    }
  }

  const forgetRunner = (runnerId: string, error: SessionError) => {
    const at = clock()
    const state = computers.get(runnerId)
    for (const stream of [...(state?.streams ?? [])]) stream.close()
    for (const command of commands.values()) if (command.runnerId === runnerId && (command.status === "queued" || command.status === "claimed")) failCommand(command, error, at)
    for (const request of requests.values()) if (request.runnerId === runnerId && (request.status === "queued" || request.status === "claimed")) failRequest(request, error, at)
    for (const [ref, session] of sessions) if (session.runnerId === runnerId) sessions.delete(ref)
    for (const [id, command] of commands) if (command.runnerId === runnerId) commands.delete(id)
    db.prepare("DELETE FROM remote_session_holders WHERE runner_id = ?").run(runnerId)
    computers.delete(runnerId)
    if (state) snapshot(state.memberId)
  }

  const resolveTarget = (member: Member, target: SessionTarget) => {
    sweep()
    let session: SessionRecord | undefined
    if (target.commandId) {
      const command = commands.get(target.commandId)
      if (!command || command.memberId !== member.id) throw new RemoteSessionError(404, "unknown_command", "There's no such task.")
      if (command.status !== "delivered" || !command.workspaceId || !command.sessionId) {
        if (command.status === "failed") throw new RemoteSessionError(409, "command_failed", command.error?.message ?? "This task didn't start.")
        throw new RemoteSessionError(409, "session_starting", "The computer hasn't started this session yet.", true)
      }
      session = sessions.get(sessionRefFor(command.runnerId, command.workspaceId, command.sessionId))
    } else if (target.sessionRef) {
      session = sessions.get(target.sessionRef)
    } else if (target.sessionId) {
      session = [...sessions.values()].find(
        (item) =>
          item.memberId === member.id &&
          item.sessionId === target.sessionId &&
          (target.workspaceId === undefined || item.workspaceId === target.workspaceId) &&
          (target.computerId === undefined || item.runnerId === target.computerId),
      )
    } else throw new RemoteSessionError(400, "invalid_request", "Name the session with sessionRef, commandId or sessionId.")
    if (!session || session.memberId !== member.id) throw new RemoteSessionError(404, "unknown_session", "There's no such session.")
    const row = getRunner(db, session.runnerId)
    if (!row || row.member_id !== member.id) throw new RemoteSessionError(404, "unknown_session", "There's no such session.")
    return { session, row }
  }

  const holderOf = (session: SessionRecord) => {
    const holder = session.holder ? commands.get(session.holder) : undefined
    if (!holder || holder.status !== "delivered" || holder.retired) {
      if (pendingAttach(session)) throw new RemoteSessionError(409, "session_starting", "The computer is still opening this session.", true)
      throw new RemoteSessionError(409, "session_not_attached", "Open this session first: attach to it, then try again.")
    }
    return holder
  }

  const work = (runner: RunnerAuth) => {
    sweep()
    const capabilities = new Set(runner.capabilities)
    const queued = [...commands.values()]
      .filter(
        (command) =>
          command.runnerId === runner.runnerId &&
          command.memberId === runner.member.id &&
          command.status === "queued" &&
          capabilities.has(command.kind === "remote_session_attach" ? REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY : REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY),
      )
      .sort((left, right) => left.createdAt - right.createdAt)
      .slice(0, WORK_COMMANDS)
      .map((command) => ({ kind: command.kind, commandId: command.id }))
    const pending = capabilities.has(REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY)
      ? [...requests.values()]
          .filter((request) => request.runnerId === runner.runnerId && request.status === "queued")
          .sort((left, right) => left.createdAt - right.createdAt)
          .slice(0, WORK_REQUESTS)
          .map((request) => ({ kind: "remote_session_request" as const, requestId: request.id }))
      : []
    return { commands: queued, requests: pending }
  }

  restoreHolders()

  return {
    sweep,
    online,
    offlineSince,
    lastContact: (runnerId: string) => computers.get(runnerId)?.contactAt ?? null,

    adopt(runner: RunnerAuth, input: { workspaceId: string; sessionId: string; title: string }) {
      const at = clock()
      const command: CommandRecord = {
        id: randomId("rsc"),
        memberId: runner.member.id,
        runnerId: runner.runnerId,
        kind: "remote_session_create",
        title: titleFrom(input.title),
        prompt: null,
        model: null,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        createdAt: at,
        expiresAt: at + COMMAND_TTL_MS,
        updatedAt: at,
        status: "delivered",
        error: null,
        retired: false,
        lastObservedAt: null,
        lastStoredAt: null,
      }
      commands.set(command.id, command)
      const session = upsertSession(runner.member.id, runner.runnerId, input.workspaceId, input.sessionId, at)
      if (session.holder && session.holder !== command.id) {
        const previous = commands.get(session.holder)
        if (previous) previous.retired = true
      }
      session.holder = command.id
      session.title = command.title
      session.listed = true
      session.updatedAt = at
      emitSession(session)
      snapshot(runner.member.id)
      return command.id
    },

    putVirtualInventory(runner: RunnerAuth, inventory: DesktopRunnerInventory) {
      computerState(runner.runnerId, runner.member.id).inventory = inventory
      snapshot(runner.member.id)
    },

    drop(runnerId: string, workspaceId: string, sessionId: string) {
      const ref = sessionRefFor(runnerId, workspaceId, sessionId)
      const session = sessions.get(ref)
      if (!session) return
      const holder = session.holder ? commands.get(session.holder) : undefined
      if (holder) holder.retired = true
      sessions.delete(ref)
      db.prepare("DELETE FROM remote_session_holders WHERE runner_id = ? AND workspace_id = ? AND session_id = ?").run(runnerId, workspaceId, sessionId)
      snapshot(session.memberId)
    },

    retire(runnerId: string) {
      forgetRunner(runnerId, { code: "session_moved", message: "This session moved back to its computer." })
    },

    hide(runnerId: string, workspaceId: string, sessionId: string, value: boolean) {
      const ref = sessionRefFor(runnerId, workspaceId, sessionId)
      if (value) hidden.add(ref)
      else hidden.delete(ref)
      const row = getRunner(db, runnerId)
      if (row) snapshot(row.member_id)
    },

    seen(runner: RunnerAuth) {
      const state = computerState(runner.runnerId, runner.member.id)
      const before = getRunner(db, runner.runnerId)
      const wasOnline = before ? online(before) : false
      state.lastSeenAt = clock()
      state.contactAt = state.lastSeenAt
      if (before && !wasOnline) emit(runner.member.id, { event: "computer", data: { computer: computerView(before) } })
    },

    openRunnerStream(runner: RunnerAuth, stream: RunnerStream) {
      const state = computerState(runner.runnerId, runner.member.id)
      state.streams.add(stream)
      state.lastSeenAt = clock()
      state.contactAt = state.lastSeenAt
      const row = getRunner(db, runner.runnerId)
      if (row) emit(runner.member.id, { event: "computer", data: { computer: computerView(row) } })
      const queued =
        [...commands.values()].some((command) => command.runnerId === runner.runnerId && command.status === "queued") ||
        [...requests.values()].some((request) => request.runnerId === runner.runnerId && request.status === "queued")
      if (queued) {
        cursor += 1
        stream.wake(String(cursor))
      }
      return () => {
        if (!state.streams.delete(stream)) return
        const at = clock()
        state.lastSeenAt = at
        state.streamClosedAt = at
        const current = getRunner(db, runner.runnerId)
        if (current) emit(runner.member.id, { event: "computer", data: { computer: computerView(current) } })
      }
    },

    policy() {
      const settings = policy()
      return { ceiling: settings.ceiling, optIn: settings.optIn }
    },

    work,

    putInventory(runner: RunnerAuth, inventory: DesktopRunnerInventory) {
      const at = clock()
      const state = computerState(runner.runnerId, runner.member.id)
      state.inventory = inventory
      db.prepare("UPDATE automation_runners SET label = ?, platform = ?, app_version = ? WHERE id = ?").run(
        inventory.computer.label,
        inventory.computer.platform,
        inventory.computer.appVersion,
        runner.runnerId,
      )
      snapshot(runner.member.id)
      return at
    },

    putSessions(runner: RunnerAuth, report: RunnerSessionReport) {
      const at = clock()
      const state = computerState(runner.runnerId, runner.member.id)
      state.access = report.access
      state.chosen = report.chosen ?? true
      state.sessionsAt = at
      db.prepare("UPDATE automation_runners SET session_access = ?, session_access_chosen = ? WHERE id = ? AND (session_access IS NOT ? OR session_access_chosen IS NOT ?)").run(
        report.access,
        state.chosen ? 1 : 0,
        runner.runnerId,
        report.access,
        state.chosen ? 1 : 0,
      )
      const listed = report.access === "all" ? report.sessions : []
      for (const session of sessions.values()) if (session.runnerId === runner.runnerId) session.listed = false
      for (const entry of listed) {
        const session = upsertSession(runner.member.id, runner.runnerId, entry.workspaceId, entry.sessionId, entry.updatedAt)
        session.listed = true
        session.engine = entry.engine
        session.working = entry.working ?? null
        if (session.origin === "local" || !session.title) session.title = entry.title || session.title
        if (!session.progress) session.updatedAt = Math.max(session.updatedAt, entry.updatedAt)
      }
      for (const [ref, session] of sessions) if (session.runnerId === runner.runnerId && !session.listed && !session.holder) sessions.delete(ref)
      if (report.access === "off") {
        const error = { code: "remote_access_off", message: "This computer doesn't take tasks from other devices." }
        for (const command of commands.values()) if (command.runnerId === runner.runnerId && command.status === "queued") failCommand(command, error, at)
        for (const request of requests.values()) if (request.runnerId === runner.runnerId && request.status === "queued") failRequest(request, error, at)
      }
      snapshot(runner.member.id)
      return at
    },

    claimCommand(runner: RunnerAuth, id: string) {
      sweep()
      const command = commands.get(id)
      if (!command || command.runnerId !== runner.runnerId || command.memberId !== runner.member.id)
        throw new RemoteSessionError(404, "command_not_found", "There's no such command for this computer.")
      if (command.status === "failed") throw new RemoteSessionError(409, command.error?.code === "command_expired" ? "command_expired" : "command_completed", "This command is no longer waiting.")
      if (command.status === "delivered") throw new RemoteSessionError(409, "command_completed", "This command was already delivered.")
      if (command.status === "queued") {
        command.status = "claimed"
        command.updatedAt = clock()
        emitCommand(command)
      }
      if (command.kind === "remote_session_attach") {
        if (!command.workspaceId || !command.sessionId) throw new RemoteSessionError(409, "command_completed", "This command is incomplete.")
        return { commandId: command.id, kind: command.kind, title: command.title, prompt: null, model: null, expiresAt: command.expiresAt, workspaceId: command.workspaceId, sessionId: command.sessionId }
      }
      return { commandId: command.id, kind: command.kind, title: command.title, prompt: command.prompt, model: command.model, expiresAt: command.expiresAt, workspaceId: command.workspaceId }
    },

    completeCommand(runner: RunnerAuth, id: string, body: RemoteSessionCommandCompleteRequest) {
      const echo = {
        command: {
          id,
          status: body.status,
          sessionId: body.status === "delivered" ? body.sessionId : null,
          workspaceId: body.status === "delivered" ? body.workspaceId : null,
        },
      }
      const command = commands.get(id)
      if (!command || command.runnerId !== runner.runnerId || command.memberId !== runner.member.id) return echo
      if (command.status === "delivered" || (command.status === "failed" && command.error?.code !== "command_expired")) return echo
      const at = clock()
      if (body.status === "failed") {
        failCommand(command, body.error, at)
        return echo
      }
      command.status = "delivered"
      command.error = null
      command.workspaceId = body.workspaceId
      command.sessionId = body.sessionId
      command.updatedAt = at
      const session = upsertSession(command.memberId, command.runnerId, body.workspaceId, body.sessionId, at)
      if (session.holder && session.holder !== command.id) {
        const previous = commands.get(session.holder)
        if (previous) previous.retired = true
      }
      session.holder = command.id
      session.updatedAt = at
      rememberHolder(command, at)
      if (command.kind === "remote_session_create") {
        session.origin = "remote"
        session.title = command.title
        session.expecting = command.prompt !== null
      }
      command.prompt = null
      emitCommand(command)
      emitSession(session)
      return echo
    },

    reportProgress(runner: RunnerAuth, id: string, report: RemoteSessionCommandSessionReport) {
      const command = commands.get(id)
      if (!command || command.runnerId !== runner.runnerId || command.memberId !== runner.member.id)
        throw new RemoteSessionError(404, "command_not_found", "There's no such command for this computer.")
      if (command.status !== "delivered" || command.retired || !command.workspaceId || !command.sessionId)
        throw new RemoteSessionError(409, "command_session_retired", "This command no longer holds the session.")
      if (command.lastObservedAt !== null && report.observedAt < command.lastObservedAt)
        throw new RemoteSessionError(409, "command_session_stale", "A newer report was already received.", false, { lastObservedAt: command.lastObservedAt })
      const session = sessions.get(sessionRefFor(command.runnerId, command.workspaceId, command.sessionId))
      if (!session || session.holder !== command.id) throw new RemoteSessionError(409, "command_session_retired", "This command no longer holds the session.")
      const at = clock()
      command.lastObservedAt = report.observedAt
      touchHolder(command, at)
      const { tail, finalText, ...progress } = report
      const before = session.progress
      const zero = zeroRetention(session.memberId)
      session.progress = progress
      session.engine = progress.engine ?? session.engine
      session.updatedAt = at
      if (progress.status === "running" || progress.status === "waiting") session.preview = null
      else if (finalText !== undefined) session.preview = zero ? null : finalText.slice(0, PREVIEW_LENGTH)
      if (tail?.title && (session.origin === "local" || !session.title)) session.title = tail.title
      if (tail && !zero) {
        session.tail = tail
        session.tailAt = at
      } else {
        session.tail = null
        session.tailAt = null
      }
      const pending = progress.pending ?? null
      if (pending && pending.requestId !== before?.pending?.requestId) push(session, pending.kind, `${pending.kind}:${pending.requestId}`, at)
      if (progress.status === "running" || progress.status === "waiting") session.expecting = true
      else if (session.expecting) {
        session.expecting = false
        push(session, progress.status === "error" ? "failed" : "finished", progress.status, at)
      }
      emitSession(session, tail ?? null)
    },

    pendingRequests(runner: RunnerAuth) {
      return work(runner).requests
    },

    claimRequest(runner: RunnerAuth, id: string) {
      sweep()
      const request = requests.get(id)
      if (!request || request.runnerId !== runner.runnerId || request.memberId !== runner.member.id)
        throw new RemoteSessionError(404, "request_not_found", "There's no such request for this computer.")
      if (request.status === "failed" && request.error?.code === "request_expired") throw new RemoteSessionError(409, "request_expired", "This request expired.")
      if (request.status === "done" || request.status === "failed" || !request.call) throw new RemoteSessionError(409, "request_completed", "This request was already answered.")
      if (request.status === "queued") {
        request.status = "claimed"
        request.updatedAt = clock()
        emitRequest(request)
      }
      return {
        requestId: request.id,
        kind: "remote_session_request" as const,
        commandId: request.commandId,
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        engine: request.engine,
        expiresAt: request.expiresAt,
        ...request.call,
      }
    },

    completeRequest(runner: RunnerAuth, id: string, body: RemoteSessionRequestCompleteRequest) {
      const echo = { request: { id, status: body.status } }
      const request = requests.get(id)
      if (!request || request.runnerId !== runner.runnerId || request.memberId !== runner.member.id) return echo
      if (request.status === "done" || (request.status === "failed" && request.error?.code !== "no_answer")) return echo
      const at = clock()
      if (body.status === "failed") {
        failRequest(request, body.error, at)
        if (body.error.code === "unknown_receipt" || body.error.code === "command_session_retired") releaseHolder(request.sessionRef, request.commandId)
        return echo
      }
      if (body.outcome.action !== request.action) {
        failRequest(request, { code: "result_rejected", message: "The computer answered a different question." }, at)
        return echo
      }
      request.status = "done"
      request.error = null
      request.outcome = body.outcome
      request.call = null
      request.completedAt = at
      request.updatedAt = at
      const session = sessions.get(request.sessionRef)
      if (session && body.outcome.action === "send" && !body.outcome.result.alreadyPresent) {
        session.expecting = true
        session.preview = null
      }
      emitRequest(request)
      return echo
    },

    disconnect(runnerId: string) {
      disconnectRunner(db, runnerId, clock())
      forgetRunner(runnerId, { code: "computer_disconnected", message: "An admin disconnected this computer." })
    },

    list,

    computer(member: Member, computerId: string) {
      const row = ownedRunner(member, computerId)
      const inventory = computers.get(row.id)?.inventory
      return { computer: computerView(row), workspaces: inventory?.workspaces ?? [] }
    },

    create(member: Member, input: { computerId: string; workspaceId: string | null; prompt: string; title: string | null; model: SessionModel | null }) {
      sweep()
      const row = ownedRunner(member, input.computerId)
      usable(row, REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY)
      roomFor(row.id)
      const inventory = computers.get(row.id)?.inventory
      if (input.workspaceId && inventory && !inventory.workspaces.some((workspace) => workspace.workspaceId === input.workspaceId))
        throw new RemoteSessionError(404, "unknown_workspace", "That folder isn't on this computer.")
      const at = clock()
      const command: CommandRecord = {
        id: randomId("rsc"),
        memberId: member.id,
        runnerId: row.id,
        kind: "remote_session_create",
        title: input.title ?? titleFrom(input.prompt),
        prompt: input.prompt,
        model: input.model ? { providerId: input.model.providerId, modelId: input.model.modelId, variant: input.model.variant ?? null } : null,
        workspaceId: input.workspaceId,
        sessionId: null,
        createdAt: at,
        expiresAt: at + COMMAND_TTL_MS,
        updatedAt: at,
        status: "queued",
        error: null,
        retired: false,
        lastObservedAt: null,
        lastStoredAt: null,
      }
      commands.set(command.id, command)
      wake(row.id)
      emitCommand(command)
      snapshot(member.id)
      return command.id
    },

    attach(member: Member, input: { computerId: string; workspaceId: string; sessionId: string }) {
      sweep()
      const row = ownedRunner(member, input.computerId)
      const effective = usable(row, REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY)
      const ref = sessionRefFor(row.id, input.workspaceId, input.sessionId)
      const existing = sessions.get(ref)
      const holder = existing?.holder ? commands.get(existing.holder) : undefined
      if (existing && holder && holder.status === "delivered" && !holder.retired) return { commandId: holder.id, created: false }
      if (effective !== "all")
        throw new RemoteSessionError(409, "session_access_denied", "This computer only lets your phone reach sessions your phone started. Allow all sessions in Seyali Agent on the computer.")
      const queued = existing ? pendingAttach(existing) : null
      if (queued) return { commandId: queued.id, created: false }
      roomFor(row.id)
      const at = clock()
      const command: CommandRecord = {
        id: randomId("rsc"),
        memberId: member.id,
        runnerId: row.id,
        kind: "remote_session_attach",
        title: (existing?.title || "Session").slice(0, 120),
        prompt: null,
        model: null,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        createdAt: at,
        expiresAt: at + COMMAND_TTL_MS,
        updatedAt: at,
        status: "queued",
        error: null,
        retired: false,
        lastObservedAt: null,
        lastStoredAt: null,
      }
      commands.set(command.id, command)
      wake(row.id)
      emitCommand(command)
      if (existing) emitSession(existing)
      return { commandId: command.id, created: true }
    },

    commandView(member: Member, id: string) {
      sweep()
      const command = commands.get(id)
      if (!command || command.memberId !== member.id) throw new RemoteSessionError(404, "unknown_command", "There's no such task.")
      return commandView(command)
    },

    commandSettled(id: string) {
      const command = commands.get(id)
      return !command || command.status === "delivered" || command.status === "failed"
    },

    request(member: Member, target: SessionTarget, call: RequestCall) {
      const { session, row } = resolveTarget(member, target)
      const holder = holderOf(session)
      usable(row, REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY)
      const capabilities = runnerCapabilities(row)
      if (call.action === "answer" && !capabilities.includes(REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY))
        throw new RemoteSessionError(409, "desktop_update_required", "Update Seyali Agent on this computer to answer from your phone.")
      if (call.action === "answer" && call.input.kind === "dismiss" && !capabilities.includes(REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY))
        throw new RemoteSessionError(409, "desktop_update_required", "Update Seyali Agent on this computer to dismiss questions from your phone.")
      if (holder.kind === "remote_session_attach" && accessOf(row).effective !== "all")
        throw new RemoteSessionError(409, "session_access_denied", "This computer no longer lets your phone reach sessions started on it.")
      roomFor(row.id)
      const at = clock()
      const request: RequestRecord = {
        id: randomId("rsr"),
        memberId: member.id,
        runnerId: row.id,
        commandId: holder.id,
        sessionRef: session.ref,
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
        engine: session.engine,
        action: call.action,
        call,
        createdAt: at,
        expiresAt: at + REQUEST_TTL_MS,
        updatedAt: at,
        status: "queued",
        outcome: null,
        error: null,
        completedAt: null,
      }
      requests.set(request.id, request)
      wake(row.id)
      emitRequest(request)
      return { requestId: request.id, computerId: row.id, commandId: holder.id, sessionRef: session.ref, sessionId: session.sessionId }
    },

    requestSettled(id: string) {
      const request = requests.get(id)
      return !request || request.status === "done" || request.status === "failed"
    },

    ownRequest(member: Member, id: string) {
      const request = requests.get(id)
      if (!request || request.memberId !== member.id) throw new RemoteSessionError(404, "unknown_request", "There's no such request, or its answer was already read.")
      return request.id
    },

    requestView(member: Member, id: string) {
      sweep()
      const request = requests.get(id)
      if (!request || request.memberId !== member.id) throw new RemoteSessionError(404, "unknown_request", "There's no such request, or its answer was already read.")
      const base = { requestId: request.id, commandId: request.commandId, sessionRef: request.sessionRef, action: request.action }
      if (request.status === "failed") {
        const error = request.error ?? { code: "failed", message: "The request failed." }
        if (zeroRetention(member.id)) requests.delete(request.id)
        return { state: "failed", ...base, error: error.code, message: error.message, retryable: RETRYABLE.has(error.code) }
      }
      if (request.status !== "done" || !request.outcome) return { state: "pending", ...base }
      if (zeroRetention(member.id)) requests.delete(request.id)
      const outcome = request.outcome
      if (outcome.action === "read") return { state: "done", ...base, ...outcome.result }
      if (outcome.action === "send") return { state: "sent", ...base, ...outcome.result }
      if (outcome.action === "stop") return { state: "stopped", ...base, ...outcome.result }
      return { state: "answered", ...base, answeredRequestId: outcome.result.requestId, alreadyAnswered: outcome.result.alreadyAnswered }
    },

    tail(member: Member, ref: string) {
      sweep()
      const session = sessions.get(ref)
      if (!session || session.memberId !== member.id) throw new RemoteSessionError(404, "unknown_session", "There's no such session.")
      return {
        threadKey: session.ref,
        sessionRef: session.ref,
        tail: session.tail,
        updatedAt: session.tailAt,
        expiresAt: session.tailAt === null ? null : session.tailAt + TAIL_TTL_MS,
      }
    },

    async wait(id: string, settled: () => boolean, ms: number, signal: AbortSignal) {
      const deadline = Date.now() + Math.min(ms, MAX_WAIT_MS)
      while (!settled() && !signal.aborted && Date.now() < deadline) {
        await new Promise<void>((done) => {
          const set = waiters.get(id) ?? new Set<() => void>()
          const finish = () => {
            clearTimeout(timer)
            set.delete(finish)
            signal.removeEventListener("abort", finish)
            done()
          }
          const timer = setTimeout(finish, Math.max(0, deadline - Date.now()))
          timer.unref()
          set.add(finish)
          waiters.set(id, set)
          signal.addEventListener("abort", finish, { once: true })
        })
        sweep()
      }
    },

    subscribe(member: Member, ref: string | null, subscriber: Omit<Subscriber, "memberId" | "ref">) {
      const entry: Subscriber = { memberId: member.id, ref, ...subscriber }
      subscribers.add(entry)
      entry.send({ event: "snapshot", data: list(member, ref) })
      if (ref !== null) {
        const session = sessions.get(ref)
        if (session && session.memberId === member.id && session.tail) entry.send({ event: "session", data: { session: sessionView(session), tail: session.tail } })
      }
      return () => {
        subscribers.delete(entry)
      }
    },

    runnerStreams(runnerId: string) {
      return computers.get(runnerId)?.streams.size ?? 0
    },

    adminComputers(rows: readonly RunnerRecord[]) {
      return rows.map((row) => {
        const access = accessOf(row)
        return {
          computerId: row.id,
          memberId: row.member_id,
          label: computerLabel(row),
          platform: row.platform,
          appVersion: row.app_version,
          lastSeenAt: lastSeen(row),
          online: online(row),
          disconnectedAt: row.disconnected_at,
          remoteSessions: runnerCapabilities(row).includes(REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY),
          access: access.effective,
        }
      })
    },
  }
}

export type RemoteSessionHub = ReturnType<typeof createRemoteSessionHub>
