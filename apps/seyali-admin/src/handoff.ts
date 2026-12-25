import { randomBytes } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import path from "node:path"
import type { Readable } from "node:stream"
import {
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  REMOTE_SESSION_ONLY_RUNNER_CAPABILITY,
  remoteSessionCommandSessionReportSchema,
  remoteSessionRequestCompleteRequestSchema,
  type RemoteSessionPending,
  type RemoteSessionRequestAssignment,
} from "@openwork/types/automations"
import { z } from "zod"
import { CLOUD_RUNNER_PREFIX, getRunner, type RunnerRecord } from "./automations.ts"
import { transaction, type Db } from "./db.ts"
import { publicUrl, type RunnerAuth } from "./den.ts"
import { audit } from "./events.ts"
import { EngineError, launchEngine, type CloudEngine, type Launcher } from "./handoff-engine.ts"
import { prepareLayout, sessionLayout, writeSecret, type Sandbox, type SandboxPlan, type SessionLayout } from "./sandbox.ts"
import { blobStore, BlobRejected, entryAt, isEntry, isSafeLink, isSafeRelativePath, isSha256, restore, underLink, walk, type BlobStore, type Entry, type Skipped } from "./handoff-files.ts"
import {
  ACTIVE_STATES,
  activeHandoff,
  allHandoffs,
  changesOf,
  checkpointHashes,
  checkpointsOf,
  checkpointTotals,
  clearContent,
  computerEnabled,
  copyFiles,
  deleteBlobRow,
  deleteCheckpoint,
  deleteHandoff,
  expiredHandoffs,
  filesOf,
  getCheckpoint,
  getHandoff,
  handoffsIn,
  hasBlob,
  insertCheckpoint,
  insertHandoff,
  memberOwnsBlob,
  oversized,
  putChanges,
  putFiles,
  recordBlob,
  removeFiles,
  runnerHandoffs,
  setComputer,
  sizeOfHash,
  staleCheckpoints,
  storedBytes,
  unreferencedBlobs,
  updateHandoff,
  type ChangeRow,
  type HandoffRow,
  type SessionStatus,
} from "./handoff-store.ts"
import {
  answerRefusal,
  FormRow,
  formPending,
  formValues,
  isOpenRow,
  latestStep,
  parseMessages,
  permissionPending,
  PermissionRow,
  questionsOf,
  Refusal,
  sessionState,
  transcriptPage,
  type Form,
} from "./handoff-transcript.ts"
import { getMember, issueKey, revokeKey } from "./identity.ts"
import { newId, now } from "./ids.ts"
import { isRecord, parseJson, text } from "./json.ts"
import type { RemoteSessionHub } from "./remote-sessions.ts"
import { readSettings } from "./settings.ts"
import { requestBodyCeiling } from "./tenant.ts"
import { HANDOFF_REASONS, handoffRefusal, recordHandoffTime } from "./credits.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const OFFLINE_MOVE_MS = 2 * MINUTE
export const CONTACT_WINDOW_MS = MINUTE
export const CHECKPOINT_TOLERANCE_MS = 5 * MINUTE
export const RETENTION_MS = 7 * DAY
export const IDLE_RETENTION_MS = DAY
export const PENDING_CHECKPOINT_TTL_MS = HOUR
export const APPROVAL_TIMEOUT_MS = 30 * MINUTE
export const KEY_LIFETIME_MS = DAY
export const KEY_RENEW_IDLE_MS = 2 * HOUR
export const KEY_RENEW_FORCE_MS = 15 * MINUTE
export const SESSION_MAX_BYTES = 256 * 1024 * 1024
export const MAX_FILES = 100_000
export const RETURN_WAIT_MAX_MS = 20_000
const MESSAGE_WINDOW = 200
const TAIL_LIMIT = 20
const CLOUD_LABEL = "Cloud"
const CLOUD_CAPABILITIES = [
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_ONLY_RUNNER_CAPABILITY,
]
const CONSOLE_PROVIDER = "lpr_seyali"
const ENGINE_PROVIDER = "paraframes"

export class HandoffError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 503
  readonly code: string
  readonly extra: Record<string, unknown>
  constructor(status: 400 | 403 | 404 | 409 | 413 | 503, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const REASONS: Record<string, string> = {
  organization_off: "Your organization turned cloud handoff off.",
  computer_off: "Cloud handoff is off for this computer.",
  cloud_unavailable: "The console has no cloud worker, so sessions can't move to the cloud.",
  sandbox_unavailable: "Cloud sessions must run in the console's sandbox, and the console's host can't run it right now. An admin can see why under Security.",
  no_console_url: "The console has no address the cloud copy can reach Seyali Guard at. An admin sets it in Security.",
  cloud_busy: "The cloud is running as many sessions as it may. This one moves when a place frees up.",
  checkpoint_stale: "The newest checkpoint is older than the session's last finished step, so moving it would lose work.",
  member_inactive: "This account is suspended.",
  no_checkpoint: "This session has no saved checkpoint yet, so it stays on this Mac.",
  session_idle: "This session isn't working, so it stays on this Mac.",
  ...HANDOFF_REASONS,
}

export const relativePath = z.string().max(4_096).refine(isSafeRelativePath, "Not a safe relative path inside the folder")
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "A lowercase hex sha256")
const id = z.string().trim().min(1).max(240)
const ManifestEntry = z.discriminatedUnion("kind", [
  z.object({ path: relativePath, kind: z.literal("file"), sha256, size: z.number().int().min(0), mode: z.number().int().min(0).max(0o7777) }),
  z.object({ path: relativePath, kind: z.literal("symlink"), target: z.string().min(1).max(4_096) }),
])
export const BeginCheckpoint = z.object({
  workspaceId: id,
  sessionId: id,
  folderName: z.string().trim().min(1).max(120),
  sessionStatus: z.enum(["running", "waiting", "idle"]),
  stepAt: z.number().int().nonnegative(),
  baseCheckpointId: z.string().trim().min(1).max(80).nullable().default(null),
  git: z.boolean(),
  ignores: z.array(z.string().max(1_000)).max(1_000).default([]),
  session: z.object({ sha256, size: z.number().int().min(2).max(SESSION_MAX_BYTES) }),
  files: z.array(ManifestEntry).max(MAX_FILES),
  deleted: z.array(relativePath).max(MAX_FILES).default([]),
})
export const StatusReport = z.object({
  workspaceId: id,
  sessionId: id,
  folderName: z.string().trim().min(1).max(120).optional(),
  status: z.enum(["running", "waiting", "idle"]),
  lastStepAt: z.number().int().nonnegative().nullable().default(null),
})
export const Acknowledgement = z.object({ conflicts: z.number().int().min(0).max(MAX_FILES).default(0), applied: z.literal(true) })
export const LeaveRequest = z.object({
  sessions: z
    .array(z.object({ workspaceId: id, sessionId: id, lastStepAt: z.number().int().nonnegative().nullable().default(null) }))
    .min(1)
    .max(100),
})
export const DiscardRequest = z.union([z.object({ handoffId: z.string().trim().min(1).max(80) }), z.object({ workspaceId: id, sessionId: id })])
const SessionExport = z.object({
  info: z.object({ id: z.string().min(1), title: z.string().optional(), parentID: z.string().nullish(), location: z.object({ directory: z.string() }).optional() }),
  messages: z.array(z.unknown()),
})
const SessionInfo = z.object({ title: z.string().optional(), model: z.object({ providerID: z.string(), id: z.string(), variant: z.string().optional() }).nullish() })

export type HandoffOptions = {
  root: string | null
  bin?: string | null
  consoleUrl?: string | null
  concurrency?: number
  launch?: Launcher
  sandbox?: Sandbox
  now?: () => number
  onError?: (error: unknown) => void
  observeMs?: number
  pollMs?: number
  stepWaitMs?: number
  settleWaitMs?: number
}

type Dirs = SessionLayout
type Live = {
  handoffId: string
  memberId: string
  runnerId: string
  workspaceId: string
  sessionId: string
  folderName: string
  engine: CloudEngine
  keyId: string
  keyExpiresAt: number
  commandId: string
  title: string
  firstSeen: Map<string, number>
  lastReport: string
  pausing: boolean
  status: SessionStatus | "error"
  updatedAt: number
}
type Computer = { memberId: string; auth: RunnerAuth; close: () => void }
type Pending = { items: RemoteSessionPending[]; forms: Map<string, Form> }

const alnum = (value: string) => value.replace(/[^a-zA-Z0-9]/g, "")
const isActive = (state: HandoffRow["state"]) => ACTIVE_STATES.some((candidate) => candidate === state)

export function createHandoffService(db: Db, hub: RemoteSessionHub, options: HandoffOptions) {
  const clock = options.now ?? now
  const launch = options.launch ?? launchEngine
  const store: BlobStore | null = options.root ? blobStore(options.root) : null
  const lives = new Map<string, Live>()
  const computers = new Map<string, Computer>()
  const locks = new Map<string, Promise<void>>()
  const leaving = new Map<string, number>()
  const inflight = new Set<Promise<void>>()
  const starting = new Set<string>()
  const pollMs = options.pollMs ?? 500
  const stepWaitMs = options.stepWaitMs ?? 2 * MINUTE
  const settleWaitMs = options.settleWaitMs ?? 30_000
  let observer: NodeJS.Timeout | null = null
  let stopped = false

  const fail = (error: unknown) => options.onError?.(error)
  const track = (work: Promise<void>) => {
    const tracked = work.catch(fail).finally(() => inflight.delete(tracked))
    inflight.add(tracked)
    return tracked
  }
  const locked = (key: string, work: () => Promise<void>) => {
    const previous = locks.get(key) ?? Promise.resolve()
    const next = previous.then(work, work)
    const settled = next.catch(fail)
    locks.set(key, settled)
    void settled.finally(() => {
      if (locks.get(key) === settled) locks.delete(key)
    })
    return next
  }
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

  const settings = () => readSettings(db).handoff
  const sessionMaxBytes = () => Math.min(SESSION_MAX_BYTES, requestBodyCeiling(db))
  const consoleUrl = () => options.consoleUrl?.replace(/\/+$/, "") || publicUrl(readSettings(db))
  const cloudReason = () => {
    if (!settings().enabled) return "organization_off"
    if (!store || !options.bin) return "cloud_unavailable"
    if (!consoleUrl()) return "no_console_url"
    if (sandboxPlan().kind === "blocked") return "sandbox_unavailable"
    return handoffRefusal(db, clock())?.code ?? null
  }
  const requireStore = () => {
    if (!store) throw new HandoffError(503, "cloud_unavailable", REASONS.cloud_unavailable ?? "")
    return store
  }
  const log = (actor: string, action: string, row: HandoffRow, detail: Record<string, unknown> = {}) =>
    audit(db, { actor, action, target: row.runner_id, detail: { handoffId: row.id, memberId: row.member_id, ...detail } })
  const memberEmail = (memberId: string) => getMember(db, memberId)?.email ?? memberId

  const dirsOf = (handoffId: string): Dirs => sessionLayout(path.join(requireStore().root, handoffId))
  const prepareDirs = async (handoffId: string, fresh: boolean) => {
    const dirs = dirsOf(handoffId)
    if (fresh) await rm(dirs.root, { recursive: true, force: true })
    await prepareLayout(dirs)
    return dirs
  }
  const sandboxPlan = (): SandboxPlan => options.sandbox?.plan() ?? { kind: "off" }

  const ownHandoff = (runner: RunnerAuth, handoffId: string) => {
    const row = getHandoff(db, handoffId)
    if (!row || row.member_id !== runner.member.id || row.runner_id !== runner.runnerId) throw new HandoffError(404, "unknown_handoff", "There's no such handoff for this computer.")
    return row
  }

  const view = (row: HandoffRow) => {
    const checkpoint = row.checkpoint_id ? getCheckpoint(db, row.checkpoint_id) : undefined
    return {
      handoffId: row.id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      state: row.state,
      sessionStatus: row.session_status,
      checkpoint: checkpoint ? { checkpointId: checkpoint.id, stepAt: checkpoint.step_at, committedAt: checkpoint.committed_at, files: checkpoint.files, bytes: checkpoint.bytes } : null,
      reason: row.reason ? { code: row.reason, message: REASONS[row.reason] ?? row.reason } : null,
      error: row.error_code ? { code: row.error_code, message: row.error_message ?? "" } : null,
      movedAt: row.moved_at,
      returnReady: row.state === "returning" && row.return_ready_at !== null,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }
  }

  const ensureHandoff = (runner: RunnerAuth, workspaceId: string, sessionId: string, folderName: string, status: SessionStatus) => {
    const existing = activeHandoff(db, runner.runnerId, workspaceId, sessionId)
    if (existing) return existing
    const at = clock()
    return insertHandoff(db, {
      id: newId("hof"),
      member_id: runner.member.id,
      runner_id: runner.runnerId,
      workspace_id: workspaceId,
      session_id: sessionId,
      folder_name: folderName,
      state: "local",
      session_status: status,
      last_step_at: null,
      checkpoint_id: null,
      base_checkpoint_id: null,
      reason: null,
      error_code: null,
      error_message: null,
      key_id: null,
      cloud_status: null,
      files: 0,
      bytes: 0,
      moved_at: null,
      returning_at: null,
      return_ready_at: null,
      return_resume: null,
      return_session_sha256: null,
      return_session_size: null,
      return_skipped: null,
      finished_at: null,
      created_at: at,
      updated_at: at,
      expires_at: at + RETENTION_MS,
    })
  }

  const requireEnabled = (runner: RunnerAuth) => {
    if (!settings().enabled) throw new HandoffError(403, "handoff_off", REASONS.organization_off ?? "")
    if (!computerEnabled(db, runner.runnerId)) throw new HandoffError(409, "handoff_off_here", "Turn on cloud handoff for this computer first.")
    const reason = cloudReason()
    if (reason) throw new HandoffError(503, reason, REASONS[reason] ?? reason)
  }

  const inCloud = (row: HandoffRow) => row.state === "moving" || row.state === "cloud" || row.state === "returning"

  const gc = async (memberId: string | null) => {
    if (!store) return
    for (const blob of unreferencedBlobs(db, memberId)) {
      await store.remove(blob.member_id, blob.sha256)
      deleteBlobRow(db, blob.member_id, blob.sha256)
    }
  }

  const registerCloud = (memberId: string) => {
    const existing = computers.get(memberId)
    if (existing) return existing
    const member = getMember(db, memberId)
    if (!member) throw new Error("The member is gone")
    const runnerId = `${CLOUD_RUNNER_PREFIX}${memberId}`
    const at = clock()
    db.prepare(
      `INSERT INTO automation_runners (id, member_id, platform, app_version, capabilities, created_at, last_seen_at, label) VALUES (?, ?, 'cloud', 'console', ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET capabilities = excluded.capabilities, last_seen_at = excluded.last_seen_at, label = excluded.label, disconnected_at = NULL`,
    ).run(runnerId, memberId, JSON.stringify(CLOUD_CAPABILITIES), at, at, CLOUD_LABEL)
    const auth: RunnerAuth = { member, runnerId, capabilities: CLOUD_CAPABILITIES }
    const close = hub.openRunnerStream(auth, { wake: () => void track(locked(`serve:${memberId}`, () => serve(memberId))), valid: () => !stopped, close: () => undefined })
    const computer = { memberId, auth, close }
    computers.set(memberId, computer)
    return computer
  }

  const publishCloud = (memberId: string) => {
    const computer = computers.get(memberId)
    if (!computer) return
    const mine = [...lives.values()].filter((live) => live.memberId === memberId)
    hub.putVirtualInventory(computer.auth, {
      computer: { label: CLOUD_LABEL, platform: "linux", appVersion: "console" },
      workspaces: mine.map((live) => ({ workspaceId: live.workspaceId, name: live.folderName, active: false, engine: "v2" as const, defaultModel: null, models: [] })),
    })
    hub.putSessions(computer.auth, {
      access: "all",
      chosen: true,
      sessions: mine.map((live) => ({ workspaceId: live.workspaceId, sessionId: live.sessionId, title: live.title.slice(0, 240), engine: "v2" as const, updatedAt: live.updatedAt, working: live.status === "running" || live.status === "waiting" })),
    })
  }

  const releaseCloud = (memberId: string) => {
    if ([...lives.values()].some((live) => live.memberId === memberId)) {
      publishCloud(memberId)
      return
    }
    const computer = computers.get(memberId)
    if (!computer) return
    computers.delete(memberId)
    computer.close()
    hub.retire(computer.auth.runnerId)
    db.prepare("DELETE FROM automation_runners WHERE id = ? AND platform = 'cloud'").run(computer.auth.runnerId)
  }

  const startEngine = async (row: HandoffRow, dirs: Dirs) => {
    const base = consoleUrl()
    if (!options.bin || !base) throw new HandoffError(503, "cloud_unavailable", REASONS.cloud_unavailable ?? "")
    const key = issueKey(db, { memberId: row.member_id, kind: "personal", name: "Seyali cloud handoff", lifetimeMs: KEY_LIFETIME_MS })
    try {
      const keyFile = await writeSecret(dirs, "model-key", key.secret)
      const engine = await launch({ bin: options.bin, cwd: dirs.work, env: { PARAFRAMES_MODEL_BASE_URL: `${base}/v1`, PARAFRAMES_MODEL_API_KEY_FILE: keyFile }, session: { layout: dirs, plan: sandboxPlan() } })
      return { engine, keyId: key.record.id, keyExpiresAt: clock() + KEY_LIFETIME_MS }
    } catch (error) {
      revokeKey(db, key.record.id)
      throw error
    }
  }

  const attachLive = async (row: HandoffRow, engine: CloudEngine, keyId: string, keyExpiresAt: number) => {
    const info = SessionInfo.safeParse(await engine.session(row.session_id).catch(() => ({})))
    const title = (info.success ? info.data.title : undefined)?.trim() || row.folder_name
    const computer = registerCloud(row.member_id)
    const commandId = hub.adopt(computer.auth, { workspaceId: row.workspace_id, sessionId: row.session_id, title })
    const live: Live = {
      handoffId: row.id,
      memberId: row.member_id,
      runnerId: row.runner_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      folderName: row.folder_name,
      engine,
      keyId,
      keyExpiresAt,
      commandId,
      title,
      firstSeen: new Map(),
      lastReport: "",
      pausing: false,
      status: "running",
      updatedAt: clock(),
    }
    lives.set(row.id, live)
    hub.hide(row.runner_id, row.workspace_id, row.session_id, true)
    publishCloud(row.member_id)
    return live
  }

  const stopLive = async (handoffId: string) => {
    const live = lives.get(handoffId)
    if (!live) return
    lives.delete(handoffId)
    const computer = computers.get(live.memberId)
    if (computer) hub.drop(computer.auth.runnerId, live.workspaceId, live.sessionId)
    revokeKey(db, live.keyId)
    await live.engine.stop().catch(fail)
    releaseCloud(live.memberId)
  }

  const toCloudPrompt = (macPath: string | null, cloudPath: string) =>
    `Continue where you left off. The Mac this session ran on went offline, so it moved to a private cloud copy of its folder.${macPath ? ` The folder that was at ${macPath} is now at ${cloudPath}; use paths under the new folder.` : ` The folder is now at ${cloudPath}.`} Files git ignores, and files over the size limit, were not copied.`
  const toMacPrompt = (cloudPath: string) =>
    `Continue where you left off. While this Mac was offline the session ran in a cloud copy of its folder at ${cloudPath}, and it is back on the Mac now: paths under that cloud folder are under this folder again. The cloud's file changes were applied. Where the Mac had also changed a file, the Mac's version was kept and the cloud's version is saved next to it with .cloud in its name.`

  const move = async (row: HandoffRow) => {
    const checkpoint = row.checkpoint_id ? getCheckpoint(db, row.checkpoint_id) : undefined
    const blobs = requireStore()
    if (!checkpoint || checkpoint.status !== "committed") throw new HandoffError(409, "no_checkpoint", "There is no committed checkpoint to move.")
    const at = clock()
    let current = updateHandoff(db, row.id, { state: "moving", reason: null, moved_at: at, base_checkpoint_id: checkpoint.id, updated_at: at, expires_at: at + RETENTION_MS })
    let engine: CloudEngine | null = null
    let keyId: string | null = null
    try {
      const dirs = await prepareDirs(row.id, true)
      await restore(dirs.work, filesOf(db, checkpoint.id), (hash) => blobs.blobPath(row.member_id, hash))
      const raw: unknown = parseJson(await readFile(blobs.blobPath(row.member_id, checkpoint.session_sha256), "utf8"))
      const parsed = SessionExport.safeParse(raw)
      if (!parsed.success || parsed.data.info.id !== row.session_id) throw new HandoffError(400, "session_invalid", "The checkpoint's session export is not this session.")
      if (parsed.data.info.parentID) throw new HandoffError(400, "session_invalid", "Only top-level sessions can move to the cloud.")
      const started = await startEngine(current, dirs)
      engine = started.engine
      keyId = started.keyId
      await started.engine.importSession(raw, dirs.work)
      current = updateHandoff(db, row.id, { key_id: started.keyId })
      const live = await attachLive(current, started.engine, started.keyId, started.keyExpiresAt)
      await started.engine.prompt(row.session_id, `msg_handoff${alnum(row.id)}${randomBytes(4).toString("hex")}`, toCloudPrompt(parsed.data.info.location?.directory ?? null, dirs.work))
      current = updateHandoff(db, row.id, { state: "cloud", cloud_status: "running", updated_at: clock() })
      log("system", "handoff.moved", current, { files: checkpoint.files, bytes: checkpoint.bytes })
      await observe(live)
    } catch (error) {
      if (lives.has(row.id)) await stopLive(row.id)
      else {
        if (keyId) revokeKey(db, keyId)
        if (engine) await engine.stop().catch(fail)
      }
      await abandon(getHandoff(db, row.id) ?? current, "failed", { code: error instanceof HandoffError ? error.code : "move_failed", message: messageOf(error) }, "handoff.failed")
    }
  }

  const abandon = async (row: HandoffRow, state: "returned" | "discarded" | "failed", error: { code: string; message: string } | null, action: string, actor = "system", detail: Record<string, unknown> = {}) => {
    await stopLive(row.id)
    if (store) await rm(dirsOf(row.id).root, { recursive: true, force: true })
    if (row.key_id) revokeKey(db, row.key_id)
    hub.hide(row.runner_id, row.workspace_id, row.session_id, false)
    const at = clock()
    const keep = row.moved_at !== null
    const current = getHandoff(db, row.id) ?? row
    if ((current.state === "moving" || current.state === "cloud") && current.moved_at !== null) recordHandoffTime(db, current.member_id, current.moved_at, at, current.id)
    transaction(db, () => {
      clearContent(db, row.id)
      if (keep)
        updateHandoff(db, row.id, {
          state,
          checkpoint_id: null,
          base_checkpoint_id: null,
          key_id: null,
          return_session_sha256: null,
          return_session_size: null,
          return_skipped: null,
          error_code: error?.code ?? null,
          error_message: error?.message.slice(0, 2_000) ?? null,
          finished_at: at,
          updated_at: at,
          expires_at: at + RETENTION_MS,
        })
      else deleteHandoff(db, row.id)
    })
    if (keep || actor !== "system") log(actor, action, row, { state, ...(error ? { code: error.code } : {}), ...detail })
    await gc(row.member_id)
  }

  const openRequests = async (live: Live): Promise<Pending> => {
    const [permissions, forms] = await Promise.all([live.engine.permissions(live.sessionId), live.engine.forms(live.sessionId).catch(() => [])])
    const items: RemoteSessionPending[] = []
    const mapped = new Map<string, Form>()
    for (const row of permissions) {
      const parsed = PermissionRow.safeParse(row)
      if (parsed.success && isOpenRow(row, live.sessionId)) items.push(permissionPending(parsed.data))
    }
    for (const row of forms) {
      const parsed = FormRow.safeParse(row)
      if (!parsed.success || !isOpenRow(row, live.sessionId)) continue
      const form = formPending(parsed.data)
      mapped.set(form.pending.requestId, form)
      items.push(form.pending)
    }
    return { items, forms: mapped }
  }

  const snapshotOf = async (live: Live) => {
    const [messages, active] = await Promise.all([live.engine.messages(live.sessionId, MESSAGE_WINDOW), live.engine.active()])
    const parsed = parseMessages(messages)
    const running = active.has(live.sessionId)
    const pending = running ? await openRequests(live).catch((): Pending => ({ items: [], forms: new Map() })) : { items: [], forms: new Map<string, Form>() }
    return { messages: parsed, running, pending, complete: messages.length < MESSAGE_WINDOW }
  }

  const observe = async (live: Live) => {
    if (live.pausing || !lives.has(live.handoffId)) return
    const computer = computers.get(live.memberId)
    if (!computer) return
    const seen = await snapshotOf(live)
    const at = clock()
    for (const item of seen.pending.items) {
      const first = live.firstSeen.get(item.requestId) ?? at
      live.firstSeen.set(item.requestId, first)
      if (at - first < APPROVAL_TIMEOUT_MS) continue
      if (item.kind === "permission") await live.engine.replyPermission(live.sessionId, item.requestId, "reject").catch(fail)
      else await live.engine.cancelForm(live.sessionId, item.requestId).catch(fail)
    }
    const first = seen.pending.items[0] ?? null
    const state = sessionState(seen.messages, seen.running, first?.kind ?? null)
    const active = state.status === "running" || state.status === "waiting"
    const info = SessionInfo.safeParse(await live.engine.session(live.sessionId).catch(() => ({})))
    const model = info.success && info.data.model ? { providerId: info.data.model.providerID === ENGINE_PROVIDER ? CONSOLE_PROVIDER : info.data.model.providerID, modelId: info.data.model.id, variant: info.data.model.variant ?? null } : null
    const tail = transcriptPage({ messages: seen.messages, from: "end", cursor: null, limit: TAIL_LIMIT, title: live.title, running: seen.running, pendingItems: seen.pending.items, completeHistory: seen.complete })
    const progress = {
      status: state.status,
      waitingFor: state.status === "waiting" ? state.waitingFor : null,
      engine: "v2" as const,
      model,
      ...(state.finalText !== null ? { finalText: state.finalText } : {}),
      error: state.error,
      messageCount: state.messageCount,
      latestStep: active ? latestStep(seen.messages) : null,
      pending: state.status === "waiting" ? first : null,
      tail,
    }
    const fingerprint = JSON.stringify(progress)
    if (state.status !== live.status) {
      live.status = state.status
      live.updatedAt = at
      updateHandoff(db, live.handoffId, { cloud_status: state.status, updated_at: at })
      publishCloud(live.memberId)
    }
    if (fingerprint !== live.lastReport) {
      const report = remoteSessionCommandSessionReportSchema.parse({ ...progress, observedAt: at })
      try {
        hub.reportProgress(computer.auth, live.commandId, report)
        live.lastReport = fingerprint
      } catch (error) {
        fail(error)
      }
    }
    await renewKey(live, active)
  }

  const renewKey = async (live: Live, active: boolean) => {
    const left = live.keyExpiresAt - clock()
    if (left > KEY_RENEW_IDLE_MS || (active && left > KEY_RENEW_FORCE_MS)) return
    const row = getHandoff(db, live.handoffId)
    if (!row) return
    const resume = active ? await pause(live) : false
    const dirs = dirsOf(row.id)
    await live.engine.stop().catch(fail)
    revokeKey(db, live.keyId)
    const started = await startEngine(row, dirs)
    live.engine = started.engine
    live.keyId = started.keyId
    live.keyExpiresAt = started.keyExpiresAt
    live.pausing = false
    updateHandoff(db, row.id, { key_id: started.keyId })
    if (resume) await started.engine.prompt(live.sessionId, `msg_renew${randomBytes(6).toString("hex")}`, "Continue where you left off.")
  }

  const pause = async (live: Live) => {
    live.pausing = true
    const engine = live.engine
    const running = async () => (await engine.active()).has(live.sessionId)
    if (!(await running())) return false
    const lastAssistant = async () => parseMessages(await engine.messages(live.sessionId, 20)).filter((message) => message.type === "assistant").at(-1)
    const waiting = (await openRequests(live).catch((): Pending => ({ items: [], forms: new Map() }))).items.length > 0
    if (!waiting) {
      const startedAt = Date.now()
      const current = await lastAssistant()
      if (current && current.time.completed === undefined) {
        while (Date.now() - startedAt < stepWaitMs) {
          await sleep(pollMs)
          if (!(await running())) break
          const latest = await lastAssistant()
          if (!latest || latest.id !== current.id || latest.time.completed !== undefined) break
        }
      }
    }
    await engine.interrupt(live.sessionId).catch(fail)
    const settleStarted = Date.now()
    while (Date.now() - settleStarted < settleWaitMs && (await running())) await sleep(pollMs)
    if (await running()) await engine.interrupt(live.sessionId).catch(fail)
    return true
  }

  const changed = (before: Entry, after: Entry) =>
    before.kind !== after.kind || before.sha256 !== after.sha256 || before.target !== after.target || (before.kind === "file" && (before.mode & 0o111) !== (after.mode & 0o111))

  const diff = async (row: HandoffRow, work: string) => {
    const blobs = requireStore()
    const checkpointId = row.base_checkpoint_id
    const checkpoint = checkpointId ? getCheckpoint(db, checkpointId) : undefined
    if (!checkpoint) throw new HandoffError(409, "no_checkpoint", "The checkpoint this cloud copy started from is gone.")
    const limits = settings()
    const ignores = z.array(z.string()).safeParse(parseJson(checkpoint.ignores))
    const base = new Map(filesOf(db, checkpoint.id).map((entry) => [entry.path, entry]))
    const { entries, skipped } = await walk(work, { git: checkpoint.git === 1, extra: ignores.success ? ignores.data : [], maxFileBytes: limits.maxFileBytes })
    const skippedPaths = new Set(skipped.map((item) => item.path))
    for (const file of base.keys()) {
      if (entries.has(file) || skippedPaths.has(file)) continue
      const entry = await entryAt(work, file, limits.maxFileBytes, true)
      if (isEntry(entry)) entries.set(file, entry)
      else if (entry) {
        skipped.push(entry)
        skippedPaths.add(entry.path)
      }
    }
    const changes: ChangeRow[] = []
    const baseFields = (before: Entry | undefined) => ({ base_kind: before?.kind ?? null, base_sha256: before?.sha256 ?? null, base_target: before?.target ?? null })
    for (const [file, before] of base) {
      if (before.kind === "symlink" && (!before.target || !isSafeLink(file, before.target))) continue
      if (skippedPaths.has(file)) continue
      const after = entries.get(file)
      if (!after) changes.push({ path: file, action: "delete", kind: null, sha256: null, size: null, mode: null, target: null, ...baseFields(before) })
      else if (changed(before, after)) changes.push({ path: file, action: "write", kind: after.kind, sha256: after.sha256, size: after.size, mode: after.mode, target: after.target, ...baseFields(before) })
    }
    for (const [file, after] of entries)
      if (!base.has(file)) changes.push({ path: file, action: "write", kind: after.kind, sha256: after.sha256, size: after.size, mode: after.mode, target: after.target, ...baseFields(undefined) })
    let total = 0
    const kept: ChangeRow[] = []
    const dropped: Skipped[] = [...skipped]
    for (const change of changes) {
      if (change.action === "write" && change.kind === "file") {
        if (total + (change.size ?? 0) > limits.maxFolderBytes) {
          dropped.push({ path: change.path, reason: "folder_limit" })
          continue
        }
        const stored = await blobs.storeFile(row.member_id, path.join(work, change.path))
        recordBlob(db, row.member_id, stored.sha256, stored.size, clock())
        total += stored.size
        kept.push({ ...change, sha256: stored.sha256, size: stored.size })
        continue
      }
      kept.push(change)
    }
    return { changes: kept, skipped: dropped }
  }

  const bringBack = async (row: HandoffRow) => {
    const blobs = requireStore()
    const at = clock()
    if ((row.state === "moving" || row.state === "cloud") && row.moved_at !== null) recordHandoffTime(db, row.member_id, row.moved_at, at, row.id)
    let current = updateHandoff(db, row.id, { state: "returning", returning_at: at, updated_at: at })
    let live = lives.get(row.id)
    if (!live) {
      const dirs = await prepareDirs(row.id, false)
      const started = await startEngine(current, dirs)
      live = await attachLive(current, started.engine, started.keyId, started.keyExpiresAt)
      current = updateHandoff(db, row.id, { key_id: started.keyId })
    }
    const resumed = await pause(live)
    const resume = resumed || current.cloud_status === "running" || current.cloud_status === "waiting"
    const exported = await live.engine.exportSession(row.session_id)
    const content = Buffer.from(JSON.stringify(exported))
    const sessionSha = await blobs.storeBytes(row.member_id, content)
    recordBlob(db, row.member_id, sessionSha, content.length, clock())
    const { changes, skipped } = await diff(current, dirsOf(row.id).work)
    putChanges(db, row.id, changes)
    await stopLive(row.id)
    const ready = clock()
    current = updateHandoff(db, row.id, {
      return_ready_at: ready,
      return_resume: resume ? 1 : 0,
      return_session_sha256: sessionSha,
      return_session_size: content.length,
      return_skipped: JSON.stringify(skipped.slice(0, 1_000)),
      key_id: null,
      updated_at: ready,
    })
    log("system", "handoff.return_ready", current, { writes: changes.filter((change) => change.action === "write").length, deletes: changes.filter((change) => change.action === "delete").length })
  }

  const runLocked = (row: HandoffRow, work: (row: HandoffRow) => Promise<void>) => {
    if (starting.has(row.id)) return
    starting.add(row.id)
    void track(
      locked(row.id, async () => {
        const current = getHandoff(db, row.id)
        if (current && current.state === row.state) await work(current)
      }).finally(() => starting.delete(row.id)),
    )
  }

  const startReturn = (row: HandoffRow) =>
    runLocked(row, async (current) => {
      try {
        await bringBack(current)
      } catch (error) {
        const live = lives.get(current.id)
        if (live) live.pausing = false
        updateHandoff(db, current.id, { state: "cloud", error_code: "return_failed", error_message: messageOf(error), updated_at: clock() })
        fail(error)
      }
    })

  const leftAt = (runnerId: string) => {
    const left = leaving.get(runnerId)
    if (left === undefined) return null
    const contact = hub.lastContact(runnerId)
    if (contact !== null && contact > left) {
      leaving.delete(runnerId)
      return null
    }
    return left
  }

  const macOfflineSince = (runner: RunnerRecord, at: number) => {
    const left = leftAt(runner.id)
    if (left !== null) return left - OFFLINE_MOVE_MS
    const presence = hub.offlineSince(runner, at)
    const contact = hub.lastContact(runner.id)
    const silent = contact !== null && at - contact >= CONTACT_WINDOW_MS ? contact + CONTACT_WINDOW_MS : null
    if (presence === null) return silent
    return silent === null ? presence : Math.min(presence, silent)
  }

  const macBack = (row: HandoffRow, runner: RunnerRecord, at: number) => {
    const contact = hub.lastContact(runner.id)
    if (contact !== null) return contact > (row.moved_at ?? 0) && at - contact < CONTACT_WINDOW_MS
    return hub.online(runner, at)
  }

  const triggers = () => {
    const at = clock()
    const live = [...lives.values()].length + [...starting].length
    let room = Math.max(1, options.concurrency ?? 2) - live
    for (const row of handoffsIn(db, ["checkpointed"])) {
      if (row.session_status === "idle") continue
      const runner = getRunner(db, row.runner_id)
      if (!runner) continue
      const since = macOfflineSince(runner, at)
      if (since === null || at - since < OFFLINE_MOVE_MS) {
        if (row.reason) updateHandoff(db, row.id, { reason: null })
        continue
      }
      const reason = blocked(row, room)
      if (reason) {
        if (row.reason !== reason) updateHandoff(db, row.id, { reason })
        continue
      }
      room -= 1
      runLocked(row, move)
    }
    for (const row of handoffsIn(db, ["cloud"])) {
      const runner = getRunner(db, row.runner_id)
      if (runner && macBack(row, runner, at)) startReturn(row)
    }
  }

  const leaveReason = (row: HandoffRow | undefined) => {
    if (!row || row.state === "local" || !row.checkpoint_id) return "no_checkpoint"
    if (row.session_status === "idle") return "session_idle"
    return row.reason
  }

  const blocked = (row: HandoffRow, room: number) => {
    const member = getMember(db, row.member_id)
    if (!member || member.status !== "active") return "member_inactive"
    const reason = cloudReason()
    if (reason) return reason
    if (!computerEnabled(db, row.runner_id)) return "computer_off"
    const checkpoint = row.checkpoint_id ? getCheckpoint(db, row.checkpoint_id) : undefined
    if (!checkpoint) return "checkpoint_stale"
    if (row.last_step_at !== null && checkpoint.step_at < row.last_step_at - CHECKPOINT_TOLERANCE_MS) return "checkpoint_stale"
    if (room <= 0) return "cloud_busy"
    return null
  }

  const expire = async () => {
    const at = clock()
    for (const row of expiredHandoffs(db, at)) {
      if (isActive(row.state))
        await locked(row.id, () => abandon(row, "discarded", { code: "expired", message: "Deleted after 7 days." }, "handoff.expired"))
      else deleteHandoff(db, row.id)
    }
    for (const row of handoffsIn(db, ["local", "checkpointed"]))
      if (row.session_status === "idle" && row.updated_at + IDLE_RETENTION_MS <= at) await locked(row.id, () => abandon(row, "discarded", null, "handoff.discarded"))
    for (const checkpoint of staleCheckpoints(db, at - PENDING_CHECKPOINT_TTL_MS)) deleteCheckpoint(db, checkpoint.id)
  }

  const claimCommand = (computer: Computer, commandId: string) => {
    try {
      return hub.claimCommand(computer.auth, commandId)
    } catch (error) {
      fail(error)
      return null
    }
  }

  const claimRequest = (computer: Computer, requestId: string) => {
    try {
      return hub.claimRequest(computer.auth, requestId)
    } catch (error) {
      fail(error)
      return null
    }
  }

  const liveFor = (memberId: string, workspaceId: string | null | undefined, sessionId: string | null | undefined) =>
    [...lives.values()].find((live) => live.memberId === memberId && live.sessionId === sessionId && live.workspaceId === workspaceId)

  const serve = async (memberId: string) => {
    const computer = computers.get(memberId)
    if (!computer) return
    const work = hub.work(computer.auth)
    for (const item of work.commands) {
      const claimed = claimCommand(computer, item.commandId)
      if (!claimed) continue
      const target = claimed.kind === "remote_session_attach" ? liveFor(memberId, claimed.workspaceId, claimed.sessionId) : undefined
      if (target) hub.completeCommand(computer.auth, item.commandId, { status: "delivered", sessionId: target.sessionId, workspaceId: target.workspaceId })
      else
        hub.completeCommand(computer.auth, item.commandId, {
          status: "failed",
          error:
            claimed.kind === "remote_session_attach"
              ? { code: "session_unavailable", message: "That session isn't in the cloud anymore." }
              : { code: "cloud_continues_only", message: "The Cloud only continues sessions that moved from your Mac. Start new tasks on a computer." },
        })
    }
    for (const item of work.requests) {
      const assignment = claimRequest(computer, item.requestId)
      if (!assignment) continue
      const live = liveFor(memberId, assignment.workspaceId, assignment.sessionId)
      const body = await execute(live, assignment)
      hub.completeRequest(computer.auth, item.requestId, remoteSessionRequestCompleteRequestSchema.parse(body))
      if (live && assignment.action !== "read") void track(locked(live.handoffId, () => observe(live)))
    }
  }

  const execute = async (live: Live | undefined, assignment: RemoteSessionRequestAssignment) => {
    if (!live) return { status: "failed" as const, error: { code: "session_unavailable", message: "That session isn't in the cloud anymore." } }
    if (live.pausing) return { status: "failed" as const, error: { code: "session_moving", message: "This session is moving back to your Mac. Follow it there in a moment." } }
    try {
      const engine = live.engine
      if (assignment.action === "read") {
        const seen = await snapshotOf(live)
        const result = transcriptPage({ messages: seen.messages, from: assignment.input.from, cursor: assignment.input.cursor, limit: assignment.input.limit, title: live.title, running: seen.running, pendingItems: seen.pending.items, completeHistory: seen.complete })
        return { status: "done" as const, outcome: { action: "read" as const, result } }
      }
      if (assignment.action === "send") {
        const messageId = assignment.input.messageId ?? `msg_${alnum(assignment.requestId)}`.slice(0, 160)
        const recent = parseMessages(await engine.messages(live.sessionId, 50))
        if (recent.some((message) => message.type === "user" && message.id === messageId)) return { status: "done" as const, outcome: { action: "send" as const, result: { messageId, alreadyPresent: true } } }
        const model = assignment.input.model
        if (model) await engine.setModel(live.sessionId, { providerID: model.providerId === CONSOLE_PROVIDER ? ENGINE_PROVIDER : model.providerId, id: model.modelId, ...(model.variant ? { variant: model.variant } : {}) })
        await engine.prompt(live.sessionId, messageId, assignment.input.prompt)
        return { status: "done" as const, outcome: { action: "send" as const, result: { messageId, alreadyPresent: false } } }
      }
      if (assignment.action === "stop") {
        const recent = parseMessages(await engine.messages(live.sessionId, 50))
        const lastUser = recent.filter((message) => message.type === "user").at(-1)?.id ?? null
        if (assignment.input.messageId !== null && lastUser !== assignment.input.messageId) return { status: "done" as const, outcome: { action: "stop" as const, result: { stopped: false, reason: "different_turn" as const } } }
        const stopped = await engine.interrupt(live.sessionId)
        return { status: "done" as const, outcome: { action: "stop" as const, result: { stopped, reason: null } } }
      }
      const answer = assignment.input
      const open = await openRequests(live)
      const named = open.items.filter((item) => item.requestId === answer.requestId)
      const item = named.find((candidate) => (candidate.kind === "permission") === (answer.kind === "permission"))
      if (!item) {
        if (answer.kind === "dismiss" && named.length) throw new Refusal("invalid_answer", "A permission can't be dismissed. Allow it once or reject it.")
        throw new Refusal("stale_request", "That question or permission is no longer pending. Read the session again.")
      }
      if (answer.kind === "permission") await engine.replyPermission(live.sessionId, answer.requestId, answer.decision)
      else if (answer.kind === "dismiss") await engine.cancelForm(live.sessionId, answer.requestId)
      else {
        const form = open.forms.get(answer.requestId)
        if (!form) throw new Refusal("stale_request", "That question is no longer pending.")
        if (!form.answerable) throw new Refusal("invalid_answer", "This step can't be answered from here.")
        const refusal = answerRefusal(questionsOf(item), answer.answers)
        if (refusal) throw new Refusal("invalid_answer", refusal)
        await engine.replyForm(live.sessionId, answer.requestId, formValues(form, answer.answers))
      }
      live.firstSeen.delete(answer.requestId)
      return { status: "done" as const, outcome: { action: "answer" as const, result: { requestId: answer.requestId, alreadyAnswered: false } } }
    } catch (error) {
      if (error instanceof Refusal) return { status: "failed" as const, error: { code: error.code, message: error.message.slice(0, 2_000) } }
      return { status: "failed" as const, error: { code: "execution_failed", message: messageOf(error).slice(0, 2_000) || "The cloud engine failed." } }
    }
  }

  const recover = async () => {
    if (cloudReason()) return
    for (const row of handoffsIn(db, ["moving"])) runLocked(updateHandoff(db, row.id, { state: "checkpointed", checkpoint_id: row.base_checkpoint_id ?? row.checkpoint_id }), move)
    for (const row of handoffsIn(db, ["returning"])) if (row.return_ready_at === null) updateHandoff(db, row.id, { state: "cloud" })
    for (const row of handoffsIn(db, ["cloud"]))
      runLocked(row, async (current) => {
        try {
          if (current.key_id) revokeKey(db, current.key_id)
          const dirs = await prepareDirs(current.id, false)
          const started = await startEngine(current, dirs)
          const updated = updateHandoff(db, current.id, { key_id: started.keyId })
          await attachLive(updated, started.engine, started.keyId, started.keyExpiresAt)
          if (current.cloud_status === "running" || current.cloud_status === "waiting")
            await started.engine.prompt(current.session_id, `msg_resume${randomBytes(6).toString("hex")}`, "Continue where you left off. The cloud copy restarted.")
        } catch (error) {
          await abandon(current, "failed", { code: "restart_failed", message: messageOf(error) }, "handoff.failed")
        }
      })
  }

  const settingsView = (runner: RunnerAuth) => {
    const limits = settings()
    const reason = cloudReason()
    return {
      organization: { enabled: limits.enabled },
      computer: { enabled: computerEnabled(db, runner.runnerId) },
      cloud: { available: reason === null, reason: reason ? { code: reason, message: REASONS[reason] ?? reason } : null },
      limits: { maxFolderBytes: limits.maxFolderBytes, maxFileBytes: limits.maxFileBytes, maxFiles: MAX_FILES, maxSessionBytes: sessionMaxBytes() },
      offlineMoveMs: OFFLINE_MOVE_MS,
      retentionMs: RETENTION_MS,
      defaultIgnores: ["node_modules/", ".build/", "DerivedData/", "dist/", "build/", ".venv/", "__pycache__/", ".DS_Store"],
    }
  }

  const settle = async () => {
    while (inflight.size) await Promise.all([...inflight])
  }

  return {
    settle,

    async start() {
      await recover()
      if (options.observeMs === 0) return
      observer = setInterval(() => {
        for (const live of lives.values()) void track(locked(live.handoffId, () => observe(live)))
      }, options.observeMs ?? 2_000)
      observer.unref()
    },

    async stop() {
      stopped = true
      if (observer) clearInterval(observer)
      await settle()
      for (const live of [...lives.values()]) {
        lives.delete(live.handoffId)
        await live.engine.stop().catch(fail)
      }
      for (const computer of computers.values()) computer.close()
    },

    async tick() {
      await expire()
      triggers()
      for (const live of lives.values()) void track(locked(live.handoffId, () => observe(live)))
    },

    async collect() {
      for (const checkpoint of staleCheckpoints(db, clock() - PENDING_CHECKPOINT_TTL_MS)) deleteCheckpoint(db, checkpoint.id)
      await gc(null)
      await store?.clearUploads(Date.now() - PENDING_CHECKPOINT_TTL_MS)
    },

    settings: (runner: RunnerAuth) => settingsView(runner),

    async setComputer(runner: RunnerAuth, enabled: boolean) {
      const before = computerEnabled(db, runner.runnerId)
      setComputer(db, runner.runnerId, runner.member.id, enabled, clock())
      if (before !== enabled) audit(db, { actor: runner.member.email, action: enabled ? "handoff.computer_enabled" : "handoff.computer_disabled", target: runner.runnerId })
      if (!enabled)
        for (const row of runnerHandoffs(db, runner.runnerId))
          if (row.state === "local" || row.state === "checkpointed") await locked(row.id, () => abandon(row, "discarded", null, "handoff.discarded"))
      return settingsView(runner)
    },

    status(runner: RunnerAuth, input: z.infer<typeof StatusReport>) {
      if (!settings().enabled || !computerEnabled(db, runner.runnerId)) return { handoff: null }
      const existing = activeHandoff(db, runner.runnerId, input.workspaceId, input.sessionId)
      if (!existing && input.status === "idle") return { handoff: null }
      const row = existing ?? ensureHandoff(runner, input.workspaceId, input.sessionId, input.folderName ?? "Folder", input.status)
      if (inCloud(row)) return { handoff: view(row) }
      const at = clock()
      const lastStepAt = input.lastStepAt === null ? row.last_step_at : Math.max(row.last_step_at ?? 0, input.lastStepAt)
      return { handoff: view(updateHandoff(db, row.id, { session_status: input.status, last_step_at: lastStepAt, updated_at: at, ...(row.state === "local" ? { expires_at: at + RETENTION_MS } : {}) })) }
    },

    leave(runner: RunnerAuth, input: z.infer<typeof LeaveRequest>) {
      requireEnabled(runner)
      const listed = input.sessions.map((session) => {
        const row = activeHandoff(db, runner.runnerId, session.workspaceId, session.sessionId)
        if (!row || inCloud(row) || session.lastStepAt === null) return { session, row }
        return { session, row: updateHandoff(db, row.id, { last_step_at: Math.max(row.last_step_at ?? 0, session.lastStepAt) }) }
      })
      leaving.set(runner.runnerId, clock())
      triggers()
      const items = listed.map(({ session, row }) => {
        const current = row ? getHandoff(db, row.id) : undefined
        const moving = current !== undefined && (inCloud(current) || starting.has(current.id))
        const code = moving ? null : leaveReason(current)
        return {
          workspaceId: session.workspaceId,
          sessionId: session.sessionId,
          moving,
          handoff: current ? view(current) : null,
          reason: code ? { code, message: REASONS[code] ?? code } : null,
        }
      })
      audit(db, { actor: runner.member.email, action: "handoff.leave", target: runner.runnerId, detail: { sessions: items.length, moving: items.filter((item) => item.moving).length } })
      return { items }
    },

    begin(runner: RunnerAuth, input: z.infer<typeof BeginCheckpoint>) {
      requireEnabled(runner)
      const limits = settings()
      const seen = new Set<string>()
      for (const entry of input.files) {
        if (seen.has(entry.path)) throw new HandoffError(400, "invalid_request", `files lists ${entry.path} twice.`)
        seen.add(entry.path)
      }
      for (const entry of input.files)
        if (entry.kind === "file" && entry.size > limits.maxFileBytes) throw tooLarge([{ path: entry.path, size: entry.size }], limits.maxFileBytes)
      if (input.session.size > sessionMaxBytes())
        throw new HandoffError(413, "session_too_large", `This session's history is over the ${formatBytes(sessionMaxBytes())} one upload can carry. Start a new session to move work to the cloud.`)
      const nested = underLink(input.files)
      if (nested.length) throw new HandoffError(400, "invalid_request", `${nested[0]?.path ?? "A path"} is inside a path the manifest lists as a symbolic link.`)
      const row = ensureHandoff(runner, input.workspaceId, input.sessionId, input.folderName, input.sessionStatus)
      if (inCloud(row)) throw new HandoffError(409, "session_in_cloud", "This session is in the cloud. Bring it back before saving checkpoints.", { handoff: view(row) })
      if (input.baseCheckpointId !== null && input.baseCheckpointId !== row.checkpoint_id)
        throw new HandoffError(409, "base_mismatch", "The base checkpoint is not this session's latest one. Send a full manifest with baseCheckpointId null.", { checkpointId: row.checkpoint_id })
      if (input.baseCheckpointId === null && input.deleted.length) throw new HandoffError(400, "invalid_request", "deleted is only allowed with a baseCheckpointId.")
      const at = clock()
      const checkpointId = newId("chk")
      const files: Entry[] = input.files.map((entry) =>
        entry.kind === "file"
          ? { path: entry.path, kind: "file", sha256: entry.sha256, size: entry.size, mode: entry.mode & 0o7777, target: null }
          : { path: entry.path, kind: "symlink", sha256: null, size: 0, mode: 0o777, target: entry.target },
      )
      const totals = transaction(db, () => {
        for (const checkpoint of checkpointsOf(db, row.id)) if (checkpoint.status === "pending") deleteCheckpoint(db, checkpoint.id)
        insertCheckpoint(db, {
          id: checkpointId,
          handoff_id: row.id,
          base_id: input.baseCheckpointId,
          status: "pending",
          session_status: input.sessionStatus,
          step_at: input.stepAt,
          session_sha256: input.session.sha256,
          session_size: input.session.size,
          git: input.git ? 1 : 0,
          ignores: JSON.stringify(input.ignores),
          files: 0,
          bytes: 0,
          created_at: at,
          committed_at: null,
        })
        if (input.baseCheckpointId !== null) {
          copyFiles(db, input.baseCheckpointId, checkpointId)
          removeFiles(db, checkpointId, input.deleted)
        }
        putFiles(db, checkpointId, files)
        const counted = checkpointTotals(db, checkpointId)
        db.prepare("UPDATE handoff_checkpoints SET files = ?, bytes = ? WHERE id = ?").run(counted.files, counted.bytes, checkpointId)
        return counted
      })
      const big = oversized(db, checkpointId, limits.maxFileBytes)
      if (big.length) {
        deleteCheckpoint(db, checkpointId)
        throw tooLarge(big, limits.maxFileBytes)
      }
      if (totals.files > MAX_FILES) {
        deleteCheckpoint(db, checkpointId)
        throw new HandoffError(413, "too_many_files", `This folder has ${totals.files} files to save; the most a checkpoint holds is ${MAX_FILES}.`, { files: totals.files, maxFiles: MAX_FILES })
      }
      if (totals.bytes + input.session.size > limits.maxFolderBytes) {
        deleteCheckpoint(db, checkpointId)
        throw new HandoffError(413, "checkpoint_too_large", `This folder has ${formatBytes(totals.bytes + input.session.size)} to save; the limit is ${formatBytes(limits.maxFolderBytes)}. Ignore large folders in .gitignore, or move big files out of the folder.`, {
          bytes: totals.bytes + input.session.size,
          maxFolderBytes: limits.maxFolderBytes,
        })
      }
      const missing = [...new Set([...checkpointHashes(db, checkpointId), input.session.sha256])].filter((hash) => !hasBlob(db, runner.member.id, hash))
      return { checkpointId, handoffId: row.id, missing, expiresAt: at + PENDING_CHECKPOINT_TTL_MS, files: totals.files, bytes: totals.bytes }
    },

    async upload(runner: RunnerAuth, hash: string, body: Readable | null, declared: number | null) {
      const blobs = requireStore()
      if (!isSha256(hash)) throw new HandoffError(400, "invalid_request", "Name the blob by its lowercase hex sha256.")
      const size = sizeOfHash(db, runner.member.id, hash)
      if (size === undefined) throw new HandoffError(404, "blob_not_expected", "No checkpoint waiting to be committed lists this blob.")
      if (hasBlob(db, runner.member.id, hash) && (await blobs.exists(runner.member.id, hash))) return { sha256: hash, size, created: false }
      if (declared !== null && declared !== size) throw new HandoffError(400, "size_mismatch", `The checkpoint lists ${size} bytes for this blob; the upload declares ${declared}.`)
      if (!body) throw new HandoffError(400, "invalid_request", "Send the blob's bytes as the request body.")
      try {
        await blobs.receive(runner.member.id, hash, body, size)
      } catch (error) {
        if (error instanceof BlobRejected) throw new HandoffError(400, error.code, error.message)
        throw error
      }
      recordBlob(db, runner.member.id, hash, size, clock())
      return { sha256: hash, size, created: true }
    },

    async commit(runner: RunnerAuth, checkpointId: string) {
      const checkpoint = getCheckpoint(db, checkpointId)
      const row = checkpoint ? getHandoff(db, checkpoint.handoff_id) : undefined
      if (!checkpoint || !row || row.member_id !== runner.member.id || row.runner_id !== runner.runnerId) throw new HandoffError(404, "unknown_checkpoint", "There's no such checkpoint for this computer.")
      if (inCloud(row)) throw new HandoffError(409, "session_in_cloud", "This session is in the cloud. Bring it back before saving checkpoints.", { handoff: view(row) })
      if (checkpoint.status === "committed") return { checkpointId, handoff: view(row) }
      const missing = [...new Set([...checkpointHashes(db, checkpointId), checkpoint.session_sha256])].filter((hash) => !hasBlob(db, runner.member.id, hash))
      if (missing.length) throw new HandoffError(409, "blobs_missing", `Upload ${missing.length} more blob${missing.length === 1 ? "" : "s"} before committing.`, { missing })
      const at = clock()
      const updated = transaction(db, () => {
        db.prepare("UPDATE handoff_checkpoints SET status = 'committed', committed_at = ? WHERE id = ?").run(at, checkpointId)
        for (const other of checkpointsOf(db, row.id)) if (other.id !== checkpointId && other.status === "committed") deleteCheckpoint(db, other.id)
        return updateHandoff(db, row.id, {
          state: "checkpointed",
          checkpoint_id: checkpointId,
          session_status: checkpoint.session_status,
          last_step_at: Math.max(row.last_step_at ?? 0, checkpoint.step_at),
          files: checkpoint.files,
          bytes: checkpoint.bytes + checkpoint.session_size,
          reason: null,
          updated_at: at,
          expires_at: at + RETENTION_MS,
        })
      })
      await gc(runner.member.id)
      return { checkpointId, handoff: view(updated) }
    },

    list(runner: RunnerAuth) {
      return { items: runnerHandoffs(db, runner.runnerId).map(view) }
    },

    async returns(runner: RunnerAuth, waitMs: number, signal: AbortSignal) {
      for (const row of runnerHandoffs(db, runner.runnerId)) if (row.state === "cloud") startReturn(row)
      const pending = () => runnerHandoffs(db, runner.runnerId).filter((row) => row.state === "returning" || row.state === "moving" || row.state === "cloud")
      const deadline = Date.now() + Math.min(waitMs, RETURN_WAIT_MAX_MS)
      while (Date.now() < deadline && !signal.aborted && pending().some((row) => row.return_ready_at === null)) await sleep(Math.min(pollMs, 250))
      return {
        items: pending().map((row) => ({ ...view(row), packagePath: row.return_ready_at === null ? null : `/v1/handoff/sessions/${row.id}/return` })),
      }
    },

    returnPackage(runner: RunnerAuth, handoffId: string) {
      const row = ownHandoff(runner, handoffId)
      if (row.state !== "returning" || row.return_ready_at === null || !row.return_session_sha256 || row.return_session_size === null)
        throw new HandoffError(409, "return_not_ready", "This session's return package is not ready yet.", { handoff: view(row) })
      const skipped = z.array(z.object({ path: z.string(), reason: z.string() })).safeParse(parseJson(row.return_skipped ?? "[]"))
      return {
        handoffId: row.id,
        workspaceId: row.workspace_id,
        sessionId: row.session_id,
        baseCheckpointId: row.base_checkpoint_id,
        createdAt: row.return_ready_at,
        resume: row.return_resume === 1,
        cloudStatus: row.cloud_status,
        continuePrompt: row.return_resume === 1 ? toMacPrompt(dirsOf(row.id).work) : null,
        session: { sha256: row.return_session_sha256, size: row.return_session_size },
        changes: changesOf(db, row.id).map((change) => ({
          path: change.path,
          action: change.action,
          ...(change.action === "write" ? { kind: change.kind, sha256: change.sha256, size: change.size, mode: change.mode, target: change.target } : {}),
          base: change.base_kind ? { kind: change.base_kind, sha256: change.base_sha256, target: change.base_target } : null,
        })),
        skipped: skipped.success ? skipped.data : [],
        expiresAt: row.expires_at,
      }
    },

    blob(runner: RunnerAuth, hash: string) {
      const blobs = requireStore()
      if (!isSha256(hash) || !memberOwnsBlob(db, runner.member.id, runner.runnerId, hash)) throw new HandoffError(404, "unknown_blob", "There's no such blob in this computer's return packages.")
      return blobs.blobPath(runner.member.id, hash)
    },

    async acknowledge(runner: RunnerAuth, handoffId: string, input: z.infer<typeof Acknowledgement>) {
      const row = ownHandoff(runner, handoffId)
      if (row.state === "returned") return { handoff: view(row) }
      if (row.state !== "returning" || row.return_ready_at === null) throw new HandoffError(409, "return_not_ready", "This session's return package is not ready yet.", { handoff: view(row) })
      const changes = changesOf(db, row.id)
      await locked(row.id, () =>
        abandon(row, "returned", null, "handoff.returned", runner.member.email, {
          writes: changes.filter((change) => change.action === "write").length,
          deletes: changes.filter((change) => change.action === "delete").length,
          conflicts: input.conflicts,
        }),
      )
      const after = getHandoff(db, row.id)
      return { handoff: after ? view(after) : null }
    },

    async discard(runner: RunnerAuth, input: z.infer<typeof DiscardRequest>) {
      const row = "handoffId" in input ? ownHandoff(runner, input.handoffId) : activeHandoff(db, runner.runnerId, input.workspaceId, input.sessionId)
      if (!row) return { discarded: false }
      if (!isActive(row.state) && row.state !== "returned") return { discarded: false }
      await locked(row.id, () => abandon(row, "discarded", null, "handoff.discarded", runner.member.email, { by: "computer" }))
      return { discarded: true }
    },

    admin() {
      const emails = new Map<string, string>()
      const email = (memberId: string) => {
        const cached = emails.get(memberId)
        if (cached !== undefined) return cached
        const found = memberEmail(memberId)
        emails.set(memberId, found)
        return found
      }
      return {
        storedBytes: storedBytes(db),
        cloud: { available: cloudReason() === null, reason: cloudReason() },
        handoffs: allHandoffs(db).map((row) => {
          const runner = getRunner(db, row.runner_id)
          return {
            handoffId: row.id,
            memberId: row.member_id,
            email: email(row.member_id),
            computerId: row.runner_id,
            computerLabel: runner?.label ?? null,
            state: row.state,
            reason: row.reason,
            error: row.error_code,
            files: row.files,
            bytes: row.bytes,
            createdAt: row.created_at,
            movedAt: row.moved_at,
            updatedAt: row.updated_at,
            expiresAt: row.expires_at,
          }
        }),
      }
    },

    async adminDiscard(actor: string, handoffId: string) {
      const row = getHandoff(db, handoffId)
      if (!row) throw new HandoffError(404, "unknown_handoff", "There's no such handoff.")
      if (!isActive(row.state) && row.state !== "returned") return { discarded: false }
      await locked(row.id, () => abandon(row, "discarded", null, "handoff.discarded", actor, { by: "admin" }))
      return { discarded: true }
    },

    liveCount: () => lives.size,
  }
}

export type HandoffService = ReturnType<typeof createHandoffService>

function tooLarge(files: { path: string; size: number }[], maxFileBytes: number) {
  return new HandoffError(413, "file_too_large", `${files.length === 1 ? "A file is" : `${files.length} files are`} over the ${formatBytes(maxFileBytes)} limit for one file: ${files.slice(0, 5).map((file) => file.path).join(", ")}. Ignore them in .gitignore or move them out of the folder.`, {
    files: files.slice(0, 20),
    maxFileBytes,
  })
}

export function formatBytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${value} bytes`
}

function messageOf(error: unknown) {
  if (error instanceof EngineError || error instanceof HandoffError || error instanceof Error) return error.message.slice(0, 2_000)
  return isRecord(error) ? (text(error.message) ?? "Something went wrong.") : "Something went wrong."
}
