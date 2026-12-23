import { createHash, createHmac, randomBytes } from "node:crypto"
import { z } from "zod"
import {
  AUTOMATION_CLOUD_DEFAULT_MODEL,
  AUTOMATION_DEFAULT_MAXIMUM_RUNTIME_MS,
  AUTOMATION_DESKTOP_RUNNER_PRESENCE_WINDOW_MS,
  AUTOMATION_MAXIMUM_ATTEMPTS,
  AUTOMATION_MODEL_ATTENTION_CAPABILITY,
  AUTOMATION_RETRY_DELAY_MS,
  AUTOMATION_RUNNER_WORK_RUN_LIMIT,
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  REMOTE_SESSION_ONLY_RUNNER_CAPABILITY,
  REMOTE_SESSION_RECOVERY_RUNNER_CAPABILITY,
  automationErrorSchema,
  automationNeedsAttentionReasonSchema,
  automationScheduleSchema,
  automationSharingSchema,
  isAutomationCloudDefaultModel,
  type AutomationDesktopRunnerRegistration,
  type AutomationDesktopRunnerResult,
  type AutomationError,
  type AutomationExecutionTarget,
  type AutomationModel,
  type AutomationRunTrigger,
  type AutomationSchedule,
  type AutomationSharing,
} from "@openwork/types/automations"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { PROVIDER_ID, type RunnerAuth } from "./den.ts"
import { orgIdOf } from "./tenant.ts"
import { getMember, listMembers, memberGroupIds, type Authenticated, type Member } from "./identity.ts"
import { newId, now, safeEqual } from "./ids.ts"
import { many, one, parseJson } from "./json.ts"
import { effectiveModelAccess, effectiveRetention } from "./policy.ts"
import { ValueRow } from "./rows.ts"
import { nextDueAt } from "./schedule.ts"

export const LEASE_MS = 60_000
export const UNCLAIMED_WINDOW_MS = 15 * 60_000
export const RUNNER_TOKEN_LIFETIME_MS = 60 * 60_000
export const CLOUD_WORKER_PRESENCE_MS = 2 * 60_000
export const RUNNER_CAPABILITIES: readonly string[] = [
  AUTOMATION_MODEL_ATTENTION_CAPABILITY,
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_ONLY_RUNNER_CAPABILITY,
  REMOTE_SESSION_RECOVERY_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY,
]
export const EVENTS_PATH = "/v1/automation-runners/events"
export const CLOUD_RUNNER_PREFIX = "seyali-cloud-"
const RUNNER_SECRET_KEY = "automation_runner_secret"
const CLOUD_WORKER_KEY = "automation_cloud_worker"
const TERMINAL = ["succeeded", "failed", "cancelled", "skipped"] as const

export class AutomationRequestError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409
  readonly code: string
  constructor(status: 400 | 401 | 403 | 404 | 409, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const Origin = z.enum(["automation", "one_off"])
const State = z.enum(["active", "inactive", "needs_attention", "archived"])
const Target = z.enum(["desktop", "cloud"])
const RunStatus = z.enum(["queued", "claimed", "running", "succeeded", "failed", "cancelled", "skipped"])

export const AutomationRow = z.object({
  id: z.string(),
  owner_member_id: z.string(),
  name: z.string(),
  origin: Origin,
  state: State,
  current_revision_id: z.string(),
  next_due_at: z.number().nullable(),
  latest_run_at: z.number().nullable(),
  latest_successful_run_id: z.string().nullable(),
  attention: z.string().nullable(),
  sharing: z.string(),
  shared_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  archived_at: z.number().nullable(),
})
export type AutomationRow = z.infer<typeof AutomationRow>

const RevisionRow = z.object({
  id: z.string(),
  automation_id: z.string(),
  version: z.number(),
  instructions: z.string(),
  schedule: z.string(),
  provider_id: z.string(),
  model_id: z.string(),
  model_variant: z.string().nullable(),
  execution_target: Target,
  workspace_id: z.string().nullable(),
  maximum_runtime_ms: z.number(),
  digest: z.string(),
  created_at: z.number(),
})
export type RevisionRow = z.infer<typeof RevisionRow>

export const RunRow = z.object({
  id: z.string(),
  automation_id: z.string(),
  revision_id: z.string(),
  trigger: z.enum(["scheduled", "recovery", "manual"]),
  scheduled_for: z.number().nullable(),
  idempotency_key: z.string(),
  status: RunStatus,
  execution_target: Target,
  provider_id: z.string(),
  model_id: z.string(),
  model_variant: z.string().nullable(),
  available_at: z.number(),
  lease_owner: z.string().nullable(),
  lease_expires_at: z.number().nullable(),
  heartbeat_at: z.number().nullable(),
  attempt_count: z.number(),
  cancel_requested: z.number(),
  started_at: z.number().nullable(),
  finished_at: z.number().nullable(),
  error: z.string().nullable(),
  result_summary: z.string().nullable(),
  session_id: z.string().nullable(),
  workspace_id: z.string().nullable(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  cost_micros: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type RunRow = z.infer<typeof RunRow>

const EventRow = z.object({
  id: z.string(),
  run_id: z.string(),
  attempt: z.number(),
  sequence: z.number(),
  type: z.string(),
  payload: z.string(),
  created_at: z.number(),
})

const RunnerRow = z.object({
  id: z.string(),
  member_id: z.string(),
  platform: z.enum(["darwin", "win32", "linux", "cloud"]),
  app_version: z.string(),
  capabilities: z.string(),
  created_at: z.number(),
  last_seen_at: z.number(),
  label: z.string().nullable(),
  disconnected_at: z.number().nullable(),
  session_access: z.enum(["off", "created", "all"]).nullable().default(null),
  session_access_chosen: z.number().nullable().default(null),
})
export type RunnerRecord = z.infer<typeof RunnerRow>
const Capabilities = z.array(z.string())

const KeyStateRow = z.object({ revoked_at: z.number().nullable(), expires_at: z.number().nullable() })
const Payload = z.record(z.string(), z.unknown())
const Sharing = automationSharingSchema

export type Definition = {
  name: string
  instructions: string
  schedule: AutomationSchedule
  model: AutomationModel
  executionTarget: AutomationExecutionTarget
  workspaceId: string | null
  maximumRuntimeMs: number
}

export type ResolvedModel = { providerId: string; modelId: string; variant: string | null }
type Resolution = { ok: true; model: ResolvedModel } | { ok: false; error: AutomationError }

const failure = (code: AutomationError["code"], message: string, retryable = false): AutomationError => ({ code, message: message.slice(0, 2_000), retryable })

export function canShareOrgWide(member: Member) {
  return member.role === "owner" || member.role === "admin"
}

export function getAutomation(db: Db, id: string) {
  return one(AutomationRow, db.prepare("SELECT * FROM automations WHERE id = ?").get(id))
}

export function getRevision(db: Db, id: string) {
  return one(RevisionRow, db.prepare("SELECT * FROM automation_revisions WHERE id = ?").get(id))
}

export function getRun(db: Db, id: string) {
  return one(RunRow, db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(id))
}

function mustRevision(db: Db, id: string) {
  const revision = getRevision(db, id)
  if (!revision) throw new AutomationRequestError(404, "not_found", "This Automation has no saved version")
  return revision
}

function mustRun(db: Db, id: string) {
  const run = getRun(db, id)
  if (!run) throw new AutomationRequestError(404, "not_found", "No such run")
  return run
}

export function ownedAutomation(db: Db, member: Member, id: string) {
  const automation = getAutomation(db, id)
  if (!automation || automation.owner_member_id !== member.id || automation.origin !== "automation")
    throw new AutomationRequestError(404, "not_found", "No such Automation")
  return automation
}

export function ownedRun(db: Db, member: Member, runId: string) {
  const run = getRun(db, runId)
  const automation = run ? getAutomation(db, run.automation_id) : undefined
  if (!run || !automation || automation.owner_member_id !== member.id) throw new AutomationRequestError(404, "not_found", "No such run")
  return { run, automation }
}

export function scheduleOf(revision: RevisionRow): AutomationSchedule {
  return automationScheduleSchema.parse(parseJson(revision.schedule))
}

function modelOf(revision: RevisionRow): AutomationModel {
  return { providerId: revision.provider_id, modelId: revision.model_id, variant: revision.model_variant }
}

function definitionOf(automation: AutomationRow, revision: RevisionRow): Definition {
  return {
    name: automation.name,
    instructions: revision.instructions,
    schedule: scheduleOf(revision),
    model: modelOf(revision),
    executionTarget: revision.execution_target,
    workspaceId: revision.workspace_id,
    maximumRuntimeMs: revision.maximum_runtime_ms,
  }
}

function errorOf(value: string | null) {
  return value === null ? null : automationErrorSchema.parse(parseJson(value))
}

export function automationJson(row: AutomationRow, organizationId: string) {
  return {
    id: row.id,
    organizationId,
    ownerMemberId: row.owner_member_id,
    name: row.name,
    state: row.state,
    currentRevisionId: row.current_revision_id,
    nextDueAt: row.next_due_at,
    latestRunAt: row.latest_run_at,
    latestSuccessfulRunId: row.latest_successful_run_id,
    needsAttentionReason: row.attention === null ? null : automationNeedsAttentionReasonSchema.parse(parseJson(row.attention)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  }
}

export function revisionJson(row: RevisionRow) {
  const model = modelOf(row)
  return {
    id: row.id,
    automationId: row.automation_id,
    version: row.version,
    instructions: row.instructions,
    schedule: scheduleOf(row),
    model,
    action: { kind: "agent" as const, instructions: row.instructions, model },
    executionTarget: row.execution_target,
    workspaceId: row.workspace_id,
    maximumRuntimeMs: row.maximum_runtime_ms,
    digest: row.digest,
    createdAt: row.created_at,
  }
}

export function runJson(row: RunRow) {
  return {
    id: row.id,
    automationId: row.automation_id,
    revisionId: row.revision_id,
    trigger: row.trigger,
    scheduledFor: row.scheduled_for,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    attemptCount: row.attempt_count,
    executionTarget: row.execution_target,
    executionThread: null,
    providerId: row.provider_id,
    modelId: row.model_id,
    modelVariant: row.model_variant,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: errorOf(row.error),
    resultSummary: row.result_summary,
    usage: { inputTokens: row.input_tokens, outputTokens: row.output_tokens, costMicros: row.cost_micros },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function eventJson(row: z.infer<typeof EventRow>) {
  return {
    id: row.id,
    runId: row.run_id,
    attempt: row.attempt,
    sequence: row.sequence,
    type: row.type,
    payload: Payload.parse(parseJson(row.payload)),
    createdAt: row.created_at,
  }
}

export function latestRun(db: Db, automationId: string) {
  return one(RunRow, db.prepare("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(automationId))
}

export function detailJson(db: Db, automation: AutomationRow) {
  const run = latestRun(db, automation.id)
  return { automation: automationJson(automation, orgIdOf(db)), revision: revisionJson(mustRevision(db, automation.current_revision_id)), latestRun: run ? runJson(run) : null }
}

const UNKEPT_FOR_MS = 24 * 60 * 60_000
const UNKEPT_AFTER_VIEW_MS = 10 * 60_000
const UNKEPT_EVENTS_MAX = 500
const UNKEPT_PAYLOAD_MAX = 50_000

type Unkept = { summary: string | null; payloads: Map<string, Record<string, unknown>>; viewedAt: number | null; expiresAt: number }

const unkept = new Map<string, Unkept>()

function unkeptFor(runId: string, at: number) {
  const held = unkept.get(runId)
  if (held && held.expiresAt > at) return held
  const fresh: Unkept = { summary: null, payloads: new Map(), viewedAt: null, expiresAt: at + UNKEPT_FOR_MS }
  unkept.set(runId, fresh)
  return fresh
}

function sweepUnkept(at: number) {
  for (const [runId, held] of unkept) if (held.expiresAt <= at) unkept.delete(runId)
}

export function forgetUnkeptResults() {
  unkept.clear()
}

export function receiptJson(db: Db, run: RunRow, automation: AutomationRow, at = now()) {
  sweepUnkept(at)
  const events = many(EventRow, db.prepare("SELECT * FROM automation_run_events WHERE run_id = ? ORDER BY attempt, sequence").all(run.id))
  const held = unkept.get(run.id)
  if (held && run.finished_at !== null && held.viewedAt === null) {
    held.viewedAt = at
    held.expiresAt = Math.min(held.expiresAt, at + UNKEPT_AFTER_VIEW_MS)
  }
  const runView = runJson(run)
  const keepsNoData = ownerKeepsNoData(db, run)
  return {
    run: held?.summary ? { ...runView, resultSummary: held.summary } : runView,
    automation: automationJson(automation, orgIdOf(db)),
    revision: revisionJson(mustRevision(db, run.revision_id)),
    events: events.map((row) => {
      const event = eventJson(row)
      const payload = held?.payloads.get(`${row.attempt}:${row.sequence}`)
      return payload ? { ...event, payload } : event
    }),
    retention: {
      kept: !keepsNoData,
      availableUntil: keepsNoData && held ? new Date(held.expiresAt).toISOString() : null,
    },
  }
}

export function listOwnAutomations(db: Db, member: Member, offset: number, limit: number) {
  const rows = many(
    AutomationRow,
    db
      .prepare("SELECT * FROM automations WHERE owner_member_id = ? AND origin = 'automation' AND state != 'archived' ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
      .all(member.id, limit + 1, offset),
  )
  return { rows: rows.slice(0, limit), more: rows.length > limit }
}

export function listRuns(db: Db, automationId: string, offset: number, limit: number) {
  const rows = many(RunRow, db.prepare("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?").all(automationId, limit + 1, offset))
  return { rows: rows.slice(0, limit), more: rows.length > limit }
}

export function resolveModel(db: Db, owner: Member, model: AutomationModel): Resolution {
  const access = effectiveModelAccess(db, owner)
  if (isAutomationCloudDefaultModel(model)) {
    if (!access.defaultModel)
      return { ok: false, error: failure("provider_unavailable", "Your organization has no default model. An admin can set one in Agent & models.") }
    const allowed = access.allowed(access.defaultModel)
    if (!allowed.ok) return { ok: false, error: failure("model_access_lost", allowed.reason) }
    return { ok: true, model: { providerId: PROVIDER_ID, modelId: access.defaultModel, variant: model.variant ?? null } }
  }
  const allowed = access.allowed(model.modelId)
  if (!allowed.ok) return { ok: false, error: failure("model_access_lost", allowed.reason) }
  return { ok: true, model: { providerId: model.providerId, modelId: model.modelId, variant: model.variant ?? null } }
}

function digestOf(definition: Definition) {
  const content = {
    instructions: definition.instructions,
    schedule: definition.schedule,
    model: { providerId: definition.model.providerId, modelId: definition.model.modelId, variant: definition.model.variant ?? null },
    executionTarget: definition.executionTarget,
    workspaceId: definition.workspaceId,
    maximumRuntimeMs: definition.maximumRuntimeMs,
  }
  return createHash("sha256").update(JSON.stringify(content)).digest("hex")
}

function attentionFor(schedule: AutomationSchedule, at: number) {
  if (schedule.kind !== "calendar") return null
  return { code: "execution_runtime_unavailable" as const, message: "Meeting triggers need Google Calendar, which the Seyali Admin Console does not connect to. Pick a clock schedule instead.", occurredAt: at }
}

function validate(db: Db, owner: Member, definition: Definition) {
  if (definition.executionTarget === "cloud" && !cloudWorkerAvailable(db))
    throw new AutomationRequestError(400, "cloud_unavailable", "Cloud runs are not set up in this organization. Run it on your desktop instead.")
  const resolved = resolveModel(db, owner, definition.model)
  if (!resolved.ok) throw new AutomationRequestError(400, "invalid_model", resolved.error.message)
}

function insertRevision(db: Db, automationId: string, version: number, definition: Definition, at: number): RevisionRow {
  const row: RevisionRow = {
    id: newId("arv"),
    automation_id: automationId,
    version,
    instructions: definition.instructions,
    schedule: JSON.stringify(definition.schedule),
    provider_id: definition.model.providerId,
    model_id: definition.model.modelId,
    model_variant: definition.model.variant ?? null,
    execution_target: definition.executionTarget,
    workspace_id: definition.workspaceId,
    maximum_runtime_ms: definition.maximumRuntimeMs,
    digest: digestOf(definition),
    created_at: at,
  }
  db.prepare(
    `INSERT INTO automation_revisions (id, automation_id, version, instructions, schedule, provider_id, model_id, model_variant, execution_target, workspace_id, maximum_runtime_ms, digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.automation_id, row.version, row.instructions, row.schedule, row.provider_id, row.model_id, row.model_variant, row.execution_target, row.workspace_id, row.maximum_runtime_ms, row.digest, row.created_at)
  return row
}

function mustAutomation(db: Db, id: string) {
  const automation = getAutomation(db, id)
  if (!automation) throw new AutomationRequestError(404, "not_found", "No such Automation")
  return automation
}

export function createAutomation(
  db: Db,
  owner: Member,
  input: Omit<Definition, "maximumRuntimeMs" | "workspaceId"> & { workspaceId?: string | null; maximumRuntimeMs?: number },
  options: { origin?: "automation" | "one_off"; at?: number } = {},
) {
  const at = options.at ?? now()
  const origin = options.origin ?? "automation"
  const definition: Definition = { ...input, workspaceId: input.workspaceId ?? null, maximumRuntimeMs: input.maximumRuntimeMs ?? AUTOMATION_DEFAULT_MAXIMUM_RUNTIME_MS }
  validate(db, owner, definition)
  const id = newId("aut")
  const attention = attentionFor(definition.schedule, at)
  const state = origin === "one_off" ? "inactive" : attention ? "needs_attention" : "active"
  return transaction(db, () => {
    db.prepare(
      `INSERT INTO automations (id, owner_member_id, name, origin, state, current_revision_id, next_due_at, attention, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
    ).run(id, owner.id, definition.name, origin, state, state === "active" ? nextDueAt(definition.schedule, at) : null, attention ? JSON.stringify(attention) : null, at, at)
    const revision = insertRevision(db, id, 1, definition, at)
    db.prepare("UPDATE automations SET current_revision_id = ? WHERE id = ?").run(revision.id, id)
    return mustAutomation(db, id)
  })
}

export type AutomationPatch = {
  name?: string
  instructions?: string
  schedule?: AutomationSchedule
  model?: AutomationModel
  executionTarget?: AutomationExecutionTarget
  workspaceId?: string | null
  maximumRuntimeMs?: number
}

export function updateAutomation(db: Db, owner: Member, automation: AutomationRow, patch: AutomationPatch, at = now()) {
  if (automation.state === "archived") throw new AutomationRequestError(409, "archived", "This Automation is archived")
  const current = mustRevision(db, automation.current_revision_id)
  const before = definitionOf(automation, current)
  const next: Definition = {
    name: patch.name ?? before.name,
    instructions: patch.instructions ?? before.instructions,
    schedule: patch.schedule ?? before.schedule,
    model: patch.model ?? before.model,
    executionTarget: patch.executionTarget ?? before.executionTarget,
    workspaceId: patch.workspaceId === undefined ? before.workspaceId : patch.workspaceId,
    maximumRuntimeMs: patch.maximumRuntimeMs ?? before.maximumRuntimeMs,
  }
  validate(db, owner, next)
  return transaction(db, () => {
    let revisionId = current.id
    if (digestOf(next) !== current.digest) revisionId = insertRevision(db, automation.id, current.version + 1, next, at).id
    const attention = attentionFor(next.schedule, at)
    const state = automation.state === "inactive" ? "inactive" : attention ? "needs_attention" : "active"
    db.prepare("UPDATE automations SET name = ?, current_revision_id = ?, state = ?, attention = ?, next_due_at = ?, updated_at = ? WHERE id = ?").run(
      next.name,
      revisionId,
      state,
      attention ? JSON.stringify(attention) : null,
      state === "active" ? nextDueAt(next.schedule, at) : null,
      at,
      automation.id,
    )
    return mustAutomation(db, automation.id)
  })
}

export function setActive(db: Db, automation: AutomationRow, active: boolean, at = now()) {
  if (automation.state === "archived") throw new AutomationRequestError(409, "archived", "This Automation is archived")
  if (!active) {
    db.prepare("UPDATE automations SET state = 'inactive', next_due_at = NULL, updated_at = ? WHERE id = ?").run(at, automation.id)
    return mustAutomation(db, automation.id)
  }
  const owner = getMember(db, automation.owner_member_id)
  const revision = mustRevision(db, automation.current_revision_id)
  if (!owner) throw new AutomationRequestError(404, "not_found", "No such Automation")
  const resolved = resolveModel(db, owner, modelOf(revision))
  if (!resolved.ok) throw new AutomationRequestError(400, "invalid_model", resolved.error.message)
  const schedule = scheduleOf(revision)
  const attention = attentionFor(schedule, at)
  db.prepare("UPDATE automations SET state = ?, attention = ?, next_due_at = ?, updated_at = ? WHERE id = ?").run(
    attention ? "needs_attention" : "active",
    attention ? JSON.stringify(attention) : null,
    attention ? null : nextDueAt(schedule, at),
    at,
    automation.id,
  )
  return mustAutomation(db, automation.id)
}

export function archiveAutomation(db: Db, automation: AutomationRow, at = now()) {
  transaction(db, () => {
    db.prepare("UPDATE automations SET state = 'archived', archived_at = coalesce(archived_at, ?), next_due_at = NULL, updated_at = ? WHERE id = ?").run(at, at, automation.id)
    db.prepare("UPDATE automation_runs SET status = 'cancelled', error = ?, finished_at = ?, updated_at = ? WHERE automation_id = ? AND status = 'queued'").run(
      JSON.stringify(failure("cancelled", "The Automation was archived")),
      at,
      at,
      automation.id,
    )
    db.prepare("UPDATE automation_runs SET cancel_requested = 1, updated_at = ? WHERE automation_id = ? AND status IN ('claimed', 'running')").run(at, automation.id)
  })
  return mustAutomation(db, automation.id)
}

function needsAttention(db: Db, automationId: string, error: AutomationError, at: number) {
  if (error.code !== "model_access_lost" && error.code !== "provider_unavailable" && error.code !== "owner_membership_lost") return
  const reason = { code: error.code, message: error.message, occurredAt: at }
  db.prepare("UPDATE automations SET state = 'needs_attention', attention = ?, next_due_at = NULL, updated_at = ? WHERE id = ? AND state = 'active'").run(JSON.stringify(reason), at, automationId)
}

export function queueRun(
  db: Db,
  automation: AutomationRow,
  revision: RevisionRow,
  input: { trigger: AutomationRunTrigger; scheduledFor: number | null; executionTarget: AutomationExecutionTarget; idempotencyKey?: string; at?: number },
) {
  const at = input.at ?? now()
  const owner = getMember(db, automation.owner_member_id)
  const resolution: Resolution = owner && owner.status === "active"
    ? resolveModel(db, owner, modelOf(revision))
    : { ok: false, error: failure("owner_membership_lost", "The owner of this Automation is no longer an active member") }
  const id = newId("arn")
  const model = resolution.ok ? resolution.model : { providerId: revision.provider_id, modelId: revision.model_id, variant: revision.model_variant }
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO automation_runs (id, automation_id, revision_id, trigger, scheduled_for, idempotency_key, status, execution_target, provider_id, model_id, model_variant,
        available_at, error, finished_at, workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      automation.id,
      revision.id,
      input.trigger,
      input.scheduledFor,
      input.idempotencyKey ?? `${automation.id}:manual:${id}`,
      resolution.ok ? "queued" : "failed",
      input.executionTarget,
      model.providerId,
      model.modelId,
      model.variant,
      at,
      resolution.ok ? null : JSON.stringify(resolution.error),
      resolution.ok ? null : at,
      revision.workspace_id,
      at,
      at,
    )
  if (result.changes === 0) return undefined
  db.prepare("UPDATE automations SET latest_run_at = ?, updated_at = ? WHERE id = ?").run(at, at, automation.id)
  if (!resolution.ok) needsAttention(db, automation.id, resolution.error, at)
  return mustRun(db, id)
}

export function runNow(db: Db, automation: AutomationRow, target: AutomationExecutionTarget | undefined, at = now()) {
  if (automation.state === "archived") throw new AutomationRequestError(409, "archived", "This Automation is archived")
  const revision = mustRevision(db, automation.current_revision_id)
  const executionTarget = target ?? revision.execution_target
  if (executionTarget === "cloud" && !cloudWorkerAvailable(db, at))
    throw new AutomationRequestError(400, "cloud_unavailable", "Cloud runs are not set up in this organization. Run it on your desktop instead.")
  const run = queueRun(db, automation, revision, { trigger: "manual", scheduledFor: null, executionTarget, at })
  if (!run) throw new AutomationRequestError(409, "conflict", "This run was already started")
  return run
}

function ownerKeepsNoData(db: Db, run: RunRow) {
  const owner = one(z.object({ owner_member_id: z.string() }), db.prepare("SELECT owner_member_id FROM automations WHERE id = ?").get(run.automation_id))
  const member = owner ? getMember(db, owner.owner_member_id) : undefined
  return member ? effectiveRetention(db, member).zeroDataRetention : false
}

function finish(db: Db, run: RunRow, result: { status: (typeof TERMINAL)[number]; error: AutomationError | null; resultSummary?: string | null; usage?: AutomationDesktopRunnerResult["usage"]; sessionId?: string | null; workspaceId?: string | null }, at: number) {
  const keepsNoData = ownerKeepsNoData(db, run)
  if (keepsNoData && result.resultSummary) unkeptFor(run.id, at).summary = result.resultSummary.slice(0, 20_000)
  db.prepare(
    `UPDATE automation_runs SET status = ?, error = ?, result_summary = ?, input_tokens = ?, output_tokens = ?, cost_micros = ?, session_id = coalesce(?, session_id),
       workspace_id = coalesce(?, workspace_id), lease_owner = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?`,
  ).run(
    result.status,
    result.error ? JSON.stringify(result.error) : null,
    keepsNoData ? null : result.resultSummary?.slice(0, 20_000) ?? null,
    result.usage?.inputTokens ?? null,
    result.usage?.outputTokens ?? null,
    result.usage?.costMicros ?? null,
    result.sessionId ?? null,
    result.workspaceId ?? null,
    at,
    at,
    run.id,
  )
  if (result.status === "succeeded") db.prepare("UPDATE automations SET latest_successful_run_id = ?, updated_at = ? WHERE id = ?").run(run.id, at, run.automation_id)
  if (result.error) needsAttention(db, run.automation_id, result.error, at)
  return mustRun(db, run.id)
}

export function cancelRun(db: Db, run: RunRow, at = now()) {
  if (run.status === "queued") return finish(db, run, { status: "cancelled", error: failure("cancelled", "Cancelled before it started") }, at)
  if (run.status === "claimed" || run.status === "running") db.prepare("UPDATE automation_runs SET cancel_requested = 1, updated_at = ? WHERE id = ?").run(at, run.id)
  return mustRun(db, run.id)
}

export function tickAutomations(db: Db, at = now()) {
  sweepUnkept(at)
  const counts = { queued: 0, requeued: 0, leaseLost: 0, skipped: 0 }
  transaction(db, () => {
    const expired = many(RunRow, db.prepare("SELECT * FROM automation_runs WHERE status IN ('claimed', 'running') AND lease_expires_at < ?").all(at))
    for (const run of expired) {
      if (run.cancel_requested) finish(db, run, { status: "cancelled", error: failure("cancelled", "Cancelled while it was running") }, at)
      else if (run.attempt_count < AUTOMATION_MAXIMUM_ATTEMPTS) {
        db.prepare("UPDATE automation_runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, available_at = ?, updated_at = ? WHERE id = ?").run(at + AUTOMATION_RETRY_DELAY_MS, at, run.id)
        counts.requeued += 1
      } else {
        finish(db, run, { status: "failed", error: failure("lease_lost", "The computer running this stopped reporting progress, twice. Check that it stays awake and online.") }, at)
        counts.leaseLost += 1
      }
    }
    const waiting = many(RunRow, db.prepare("SELECT * FROM automation_runs WHERE status = 'queued'").all())
    for (const run of waiting) {
      const automation = getAutomation(db, run.automation_id)
      const owner = automation ? getMember(db, automation.owner_member_id) : undefined
      if (!owner || owner.status !== "active") {
        finish(db, run, { status: "skipped", error: failure("owner_membership_lost", "The owner of this Automation is no longer an active member") }, at)
        counts.skipped += 1
      } else if (run.available_at < at - UNCLAIMED_WINDOW_MS) {
        const message = run.execution_target === "desktop"
          ? "No desktop picked this up. Keep Seyali Agent open and signed in on a computer to run Desktop Automations."
          : "The cloud worker did not pick this up. Ask an admin to check that it is running."
        finish(db, run, { status: "skipped", error: failure("runner_unavailable", message, true) }, at)
        counts.skipped += 1
      }
    }
    const due = many(AutomationRow, db.prepare("SELECT * FROM automations WHERE state = 'active' AND next_due_at IS NOT NULL AND next_due_at <= ?").all(at))
    for (const automation of due) {
      const scheduledFor = automation.next_due_at ?? at
      const revision = mustRevision(db, automation.current_revision_id)
      const owner = getMember(db, automation.owner_member_id)
      db.prepare("UPDATE automations SET next_due_at = ?, updated_at = ? WHERE id = ?").run(nextDueAt(scheduleOf(revision), at), at, automation.id)
      if (!owner || owner.status !== "active") continue
      const run = queueRun(db, automation, revision, {
        trigger: "scheduled",
        scheduledFor,
        executionTarget: revision.execution_target,
        idempotencyKey: `${automation.id}:${scheduledFor}`,
        at,
      })
      if (run) counts.queued += 1
    }
  })
  return counts
}

function setting(db: Db, key: string) {
  return one(ValueRow, db.prepare("SELECT value FROM settings WHERE key = ?").get(key))?.value
}

function putSetting(db: Db, key: string, value: string) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
}

function runnerSecret(db: Db) {
  const existing = setting(db, RUNNER_SECRET_KEY)
  if (existing) return Buffer.from(existing, "hex")
  const created = randomBytes(32)
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(RUNNER_SECRET_KEY, created.toString("hex"))
  return Buffer.from(setting(db, RUNNER_SECRET_KEY) ?? created.toString("hex"), "hex")
}

export function markCloudWorkerSeen(db: Db, at = now()) {
  putSetting(db, CLOUD_WORKER_KEY, JSON.stringify({ lastSeenAt: at }))
}

export function cloudWorkerLastSeen(db: Db) {
  const value = setting(db, CLOUD_WORKER_KEY)
  if (!value) return null
  const parsed = z.object({ lastSeenAt: z.number() }).safeParse(parseJson(value))
  return parsed.success ? parsed.data.lastSeenAt : null
}

export function cloudWorkerAvailable(db: Db, at = now()) {
  const seen = cloudWorkerLastSeen(db)
  return seen !== null && seen > at - CLOUD_WORKER_PRESENCE_MS
}

const TokenPayload = z.object({
  v: z.literal(2),
  a: z.string(),
  o: z.string(),
  m: z.string(),
  r: z.string(),
  k: z.string(),
  c: z.array(z.string()),
  iat: z.number(),
  exp: z.number(),
})

function sign(db: Db, payload: string) {
  return createHmac("sha256", runnerSecret(db)).update(payload).digest("base64url")
}

export function getRunner(db: Db, id: string) {
  return one(RunnerRow, db.prepare("SELECT * FROM automation_runners WHERE id = ?").get(id))
}

export function memberRunners(db: Db, memberId: string) {
  return many(RunnerRow, db.prepare("SELECT * FROM automation_runners WHERE member_id = ? ORDER BY last_seen_at DESC").all(memberId))
}

export function allRunners(db: Db) {
  return many(RunnerRow, db.prepare("SELECT * FROM automation_runners ORDER BY last_seen_at DESC").all())
}

export function runnerCapabilities(runner: RunnerRecord): readonly string[] {
  const parsed = Capabilities.safeParse(parseJson(runner.capabilities))
  return parsed.success ? parsed.data : []
}

export function disconnectRunner(db: Db, id: string, at = now()) {
  db.prepare("UPDATE automation_runners SET disconnected_at = ? WHERE id = ?").run(at, id)
}

export function mintRunnerToken(db: Db, auth: Authenticated, registration: AutomationDesktopRunnerRegistration, audience: string, at = now()) {
  const capabilities = registration.capabilities.filter((capability) => RUNNER_CAPABILITIES.includes(capability))
  if (registration.runnerId.startsWith(CLOUD_RUNNER_PREFIX))
    throw new AutomationRequestError(409, "automation_runner_identity_conflict", "This computer id is reserved for the console's Cloud computer")
  const existing = getRunner(db, registration.runnerId)
  if (existing && existing.member_id !== auth.member.id)
    throw new AutomationRequestError(409, "automation_runner_identity_conflict", "This computer is registered to someone else in your organization")
  if (existing && existing.disconnected_at !== null && auth.key.created_at <= existing.disconnected_at)
    throw new AutomationRequestError(403, "computer_disconnected", "An admin disconnected this computer. Sign in again to connect it.")
  db.prepare(
    `INSERT INTO automation_runners (id, member_id, platform, app_version, capabilities, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET platform = excluded.platform, app_version = excluded.app_version,
       capabilities = excluded.capabilities, last_seen_at = excluded.last_seen_at, disconnected_at = NULL`,
  ).run(registration.runnerId, auth.member.id, registration.platform, registration.appVersion, JSON.stringify(capabilities), at, at)
  const expiresAt = at + RUNNER_TOKEN_LIFETIME_MS
  const payload = Buffer.from(
    JSON.stringify({ v: 2, a: audience, o: orgIdOf(db), m: auth.member.id, r: registration.runnerId, k: auth.key.id, c: capabilities, iat: at, exp: expiresAt }),
  ).toString("base64url")
  return { token: `${payload}.${sign(db, payload)}`, expiresAt, eventsPath: EVENTS_PATH }
}

export type RunnerCredential = { kind: "ok"; auth: RunnerAuth } | { kind: "disconnected" } | { kind: "invalid" }

export function runnerCredential(db: Db, token: string, at = now()): RunnerCredential {
  const [payload, signature, extra] = token.split(".")
  if (!payload || !signature || extra !== undefined || !safeEqual(signature, sign(db, payload))) return { kind: "invalid" }
  let decoded: unknown
  try {
    decoded = parseJson(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return { kind: "invalid" }
  }
  const claims = TokenPayload.safeParse(decoded)
  if (!claims.success || claims.data.o !== orgIdOf(db) || claims.data.exp <= at) return { kind: "invalid" }
  const runner = getRunner(db, claims.data.r)
  const member = getMember(db, claims.data.m)
  const key = one(KeyStateRow, db.prepare("SELECT revoked_at, expires_at FROM keys WHERE id = ? AND member_id = ?").get(claims.data.k, claims.data.m))
  if (!runner || runner.member_id !== claims.data.m || !member || member.status !== "active" || member.signed_out_at > claims.data.iat) return { kind: "invalid" }
  if (!key || key.revoked_at !== null || (key.expires_at !== null && key.expires_at <= at)) return { kind: "invalid" }
  if (runner.disconnected_at !== null && runner.disconnected_at >= claims.data.iat) return { kind: "disconnected" }
  if (at - runner.last_seen_at > 30_000) db.prepare("UPDATE automation_runners SET last_seen_at = ? WHERE id = ?").run(at, runner.id)
  return { kind: "ok", auth: { member, runnerId: runner.id, capabilities: claims.data.c } }
}

export function verifyRunnerToken(db: Db, token: string, at = now()): RunnerAuth | undefined {
  const credential = runnerCredential(db, token, at)
  return credential.kind === "ok" ? credential.auth : undefined
}

export function runnerPresence(db: Db, member: Member, at = now()) {
  const row = one(z.object({ at: z.number().nullable() }), db.prepare("SELECT max(last_seen_at) AS at FROM automation_runners WHERE member_id = ? AND disconnected_at IS NULL AND capabilities NOT LIKE ?").get(member.id, `%${REMOTE_SESSION_ONLY_RUNNER_CAPABILITY}%`))
  const lastSeenAt = row?.at ?? null
  return { connected: lastSeenAt !== null && lastSeenAt > at - AUTOMATION_DESKTOP_RUNNER_PRESENCE_WINDOW_MS, lastSeenAt }
}

export function executionTargets(db: Db, member: Member, at = now()) {
  const runners = memberRunners(db, member.id).filter((runner) => runner.disconnected_at === null && !runnerCapabilities(runner).includes(REMOTE_SESSION_ONLY_RUNNER_CAPABILITY))
  const cloud = cloudWorkerAvailable(db, at)
  return {
    items: [
      ...runners.map((runner) => ({
        kind: "desktop" as const,
        id: runner.id,
        platform: runner.platform,
        appVersion: runner.app_version,
        lastSeenAt: runner.last_seen_at,
        connected: runner.last_seen_at > at - AUTOMATION_DESKTOP_RUNNER_PRESENCE_WINDOW_MS,
      })),
      { kind: "cloud" as const, available: cloud, runtime: cloud ? ("headless" as const) : null, cloudComputer: false },
    ],
  }
}

export function desktopWork(db: Db, runner: RunnerAuth, at = now()) {
  if (runner.capabilities.includes(REMOTE_SESSION_ONLY_RUNNER_CAPABILITY)) return { items: [] }
  const rows = many(
    RunRow,
    db
      .prepare(
        `SELECT r.* FROM automation_runs r JOIN automations a ON a.id = r.automation_id
         WHERE a.owner_member_id = ? AND r.status = 'queued' AND r.execution_target = 'desktop' AND r.available_at <= ?
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      )
      .all(runner.member.id, at, AUTOMATION_RUNNER_WORK_RUN_LIMIT),
  )
  return { items: rows.map((run) => ({ runId: run.id, executionTarget: "desktop" as const, ...(run.workspace_id ? { workspaceId: run.workspace_id } : {}) })) }
}

type Lease = { owner: string; memberId: string }

function preflight(db: Db, automation: AutomationRow, revision: RevisionRow): Resolution {
  const owner = getMember(db, automation.owner_member_id)
  if (!owner || owner.status !== "active") return { ok: false, error: failure("owner_membership_lost", "The owner of this Automation is no longer an active member") }
  return resolveModel(db, owner, modelOf(revision))
}

export type Claimed = { run: RunRow; automation: AutomationRow; revision: RevisionRow; model: ResolvedModel }
type Refused = { error: AutomationError; taken: boolean }

function claim(db: Db, run: RunRow, lease: Lease, at: number): Claimed | Refused {
  const automation = mustAutomation(db, run.automation_id)
  const revision = mustRevision(db, run.revision_id)
  const ready = preflight(db, automation, revision)
  if (!ready.ok) {
    finish(db, run, { status: "failed", error: ready.error }, at)
    return { error: ready.error, taken: false }
  }
  const updated = db
    .prepare(
      `UPDATE automation_runs SET status = 'claimed', attempt_count = attempt_count + 1, lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?,
         started_at = coalesce(started_at, ?), provider_id = ?, model_id = ?, model_variant = ?, updated_at = ?
       WHERE id = ? AND status = 'queued' AND available_at <= ?`,
    )
    .run(lease.owner, at + LEASE_MS, at, at, ready.model.providerId, ready.model.modelId, ready.model.variant, at, run.id, at)
  if (updated.changes === 0) return { error: failure("internal_error", "Someone else already took this run", true), taken: true }
  return { run: mustRun(db, run.id), automation, revision, model: ready.model }
}

export function claimDesktopRun(db: Db, runner: RunnerAuth, runId: string, at = now()) {
  const { run } = ownedRun(db, runner.member, runId)
  if (run.execution_target !== "desktop" || run.status !== "queued" || run.available_at > at)
    throw new AutomationRequestError(409, "automation_run_unavailable", "This run is not waiting for a desktop")
  const claimed = claim(db, run, { owner: runner.runnerId, memberId: runner.member.id }, at)
  if ("error" in claimed) throw new AutomationRequestError(409, claimed.error.code, claimed.error.message)
  return {
    executionTarget: "desktop" as const,
    runId: claimed.run.id,
    automationId: claimed.automation.id,
    automationName: claimed.automation.name,
    instructions: claimed.revision.instructions,
    model: claimed.model,
    timeoutMs: claimed.revision.maximum_runtime_ms,
    leaseExpiresAt: claimed.run.lease_expires_at ?? at + LEASE_MS,
    attempt: claimed.run.attempt_count,
    workspaceId: claimed.run.workspace_id,
  }
}

export function claimCloudRun(db: Db, workerId: string, at = now()): Claimed | undefined {
  for (;;) {
    const run = one(RunRow, db.prepare("SELECT * FROM automation_runs WHERE status = 'queued' AND execution_target = 'cloud' AND available_at <= ? ORDER BY available_at, rowid LIMIT 1").get(at))
    if (!run) return undefined
    const automation = mustAutomation(db, run.automation_id)
    const claimed = claim(db, run, cloudLease(workerId, automation.owner_member_id), at)
    if (!("error" in claimed)) return claimed
    if (claimed.taken) return undefined
  }
}

function heldRun(db: Db, runId: string, lease: Lease, attempt: number, at: number) {
  const run = getRun(db, runId)
  const automation = run ? getAutomation(db, run.automation_id) : undefined
  if (!run || !automation || automation.owner_member_id !== lease.memberId) throw new AutomationRequestError(404, "not_found", "No such run")
  const held = (run.status === "claimed" || run.status === "running") && run.lease_owner === lease.owner && run.attempt_count === attempt && (run.lease_expires_at ?? 0) >= at
  if (!held) throw new AutomationRequestError(409, "runner_lease_lost", "This runner no longer holds the run")
  return run
}

export function runnerLease(runner: RunnerAuth): Lease {
  return { owner: runner.runnerId, memberId: runner.member.id }
}

export function cloudLease(workerId: string, memberId: string): Lease {
  return { owner: `cloud:${workerId}`, memberId }
}

export function heartbeat(db: Db, lease: Lease, runId: string, attempt: number, at = now()) {
  const run = heldRun(db, runId, lease, attempt, at)
  const leaseExpiresAt = at + LEASE_MS
  db.prepare("UPDATE automation_runs SET status = 'running', lease_expires_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?").run(leaseExpiresAt, at, at, run.id)
  return { attempt, leaseValid: true as const, cancelRequested: run.cancel_requested === 1, leaseExpiresAt }
}

export function recordEvent(
  db: Db,
  lease: Lease,
  runId: string,
  event: { attempt: number; sequence: number; type: string; payload: Record<string, unknown>; createdAt: number },
  at = now(),
) {
  const run = heldRun(db, runId, lease, event.attempt, at)
  const unkeptText = event.type !== "usage" && ownerKeepsNoData(db, run)
  if (unkeptText) {
    const held = unkeptFor(run.id, at)
    if (held.payloads.size < UNKEPT_EVENTS_MAX && JSON.stringify(event.payload).length <= UNKEPT_PAYLOAD_MAX)
      held.payloads.set(`${event.attempt}:${event.sequence}`, event.payload)
  }
  db.prepare("INSERT OR IGNORE INTO automation_run_events (id, run_id, attempt, sequence, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    newId("aev"),
    run.id,
    event.attempt,
    event.sequence,
    event.type,
    JSON.stringify(unkeptText ? {} : event.payload),
    event.createdAt,
  )
  if (run.status === "claimed") db.prepare("UPDATE automation_runs SET status = 'running', updated_at = ? WHERE id = ?").run(at, run.id)
}

export function completeRun(db: Db, lease: Lease, runId: string, result: AutomationDesktopRunnerResult, at = now()) {
  const run = heldRun(db, runId, lease, result.attempt, at)
  return finish(db, run, result, at)
}

export function finishClaimed(db: Db, run: RunRow, result: Parameters<typeof finish>[2], at = now()) {
  return finish(db, run, result, at)
}

export function extendCloudLease(db: Db, run: RunRow, at = now()) {
  db.prepare("UPDATE automation_runs SET status = 'running', lease_expires_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ?").run(at + LEASE_MS, at, at, run.id, run.lease_owner)
  return mustRun(db, run.id)
}

export function sharingOf(automation: AutomationRow): AutomationSharing {
  return Sharing.parse(parseJson(automation.sharing))
}

export function setSharing(db: Db, owner: Member, automation: AutomationRow, input: AutomationSharing, at = now()) {
  if (input.orgWide && !canShareOrgWide(owner)) throw new AutomationRequestError(403, "forbidden", "Only owners and admins can share with the whole organization")
  const members = new Set(listMembers(db).map((member) => member.id))
  const groups = new Set(many(z.object({ id: z.string() }), db.prepare("SELECT id FROM groups").all()).map((group) => group.id))
  const sharing = {
    orgWide: input.orgWide,
    memberIds: [...new Set(input.memberIds)].filter((id) => members.has(id) && id !== owner.id),
    teamIds: [...new Set(input.teamIds)].filter((id) => groups.has(id)),
  }
  const shared = sharing.orgWide || sharing.memberIds.length > 0 || sharing.teamIds.length > 0
  db.prepare("UPDATE automations SET sharing = ?, shared_at = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(sharing), shared ? (automation.shared_at ?? at) : null, at, automation.id)
  return sharing
}

export function sharedWith(db: Db, member: Member) {
  const groups = new Set(memberGroupIds(db, member.id))
  const names = new Map(listMembers(db).map((person) => [person.id, person.name || person.email]))
  const rows = many(
    AutomationRow,
    db.prepare("SELECT * FROM automations WHERE origin = 'automation' AND state != 'archived' AND owner_member_id != ? AND shared_at IS NOT NULL ORDER BY shared_at DESC").all(member.id),
  )
  return rows
    .filter((row) => {
      const sharing = sharingOf(row)
      return sharing.orgWide || sharing.memberIds.includes(member.id) || sharing.teamIds.some((id) => groups.has(id))
    })
    .map((row) => {
      const revision = revisionJson(mustRevision(db, row.current_revision_id))
      return {
        id: row.id,
        name: row.name,
        sharedBy: { memberId: row.owner_member_id, name: names.get(row.owner_member_id) ?? "" },
        sharedAt: new Date(row.shared_at ?? row.created_at).toISOString(),
        schedule: revision.schedule,
        executionTarget: revision.executionTarget,
        action: revision.action,
      }
    })
}

export function copyShared(db: Db, member: Member, id: string, input: { name?: string | undefined; model?: AutomationModel | undefined }) {
  const source = getAutomation(db, id)
  if (!source || !sharedWith(db, member).some((item) => item.id === id)) throw new AutomationRequestError(404, "not_found", "No such shared Automation")
  const revision = mustRevision(db, source.current_revision_id)
  return createAutomation(db, member, {
    name: input.name ?? source.name,
    instructions: revision.instructions,
    schedule: scheduleOf(revision),
    model: input.model ?? modelOf(revision),
    executionTarget: revision.execution_target,
    maximumRuntimeMs: revision.maximum_runtime_ms,
  })
}

export function startCloudRun(db: Db, member: Member, input: { instructions: string; modelId?: string; name: string; trigger: "manual" }) {
  const automation = createAutomation(
    db,
    member,
    {
      name: input.name.trim().slice(0, 120) || "Cloud run",
      instructions: input.instructions,
      schedule: { kind: "event" },
      model: input.modelId
        ? { providerId: PROVIDER_ID, modelId: input.modelId, variant: null }
        : { providerId: AUTOMATION_CLOUD_DEFAULT_MODEL.providerId, modelId: AUTOMATION_CLOUD_DEFAULT_MODEL.modelId, variant: null },
      executionTarget: "cloud",
    },
    { origin: "one_off" },
  )
  const run = queueRun(db, automation, mustRevision(db, automation.current_revision_id), { trigger: input.trigger, scheduledFor: null, executionTarget: "cloud" })
  if (!run) throw new AutomationRequestError(409, "conflict", "This run was already started")
  return run.id
}

export async function waitForRun(db: Db, runId: string, timeoutMs: number, pollMs = 250) {
  const deadline = now() + timeoutMs
  for (;;) {
    const run = mustRun(db, runId)
    if (TERMINAL.some((status) => status === run.status) || now() >= deadline) return runJson(run)
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - now()))))
  }
}

export function adminOverview(db: Db, at = now()) {
  const people = new Map(listMembers(db).map((person) => [person.id, person]))
  const owner = (id: string) => {
    const person = people.get(id)
    return { id, email: person?.email ?? "", name: person?.name ?? "" }
  }
  const automations = many(AutomationRow, db.prepare("SELECT * FROM automations WHERE origin = 'automation' AND state != 'archived' ORDER BY created_at DESC").all()).map((row) => {
    const revision = mustRevision(db, row.current_revision_id)
    const run = latestRun(db, row.id)
    return {
      id: row.id,
      name: row.name,
      owner: owner(row.owner_member_id),
      state: row.state,
      schedule: scheduleOf(revision),
      executionTarget: revision.execution_target,
      model: modelOf(revision),
      nextDueAt: row.next_due_at,
      attention: automationJson(row, orgIdOf(db)).needsAttentionReason,
      latestRun: run ? { id: run.id, status: run.status, error: errorOf(run.error), finishedAt: run.finished_at } : null,
    }
  })
  const runs = many(
    z.object({ run: z.string(), name: z.string(), owner_member_id: z.string(), origin: Origin }),
    db.prepare("SELECT r.id AS run, a.name, a.owner_member_id, a.origin FROM automation_runs r JOIN automations a ON a.id = r.automation_id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 50").all(),
  ).flatMap((row) => {
    const run = getRun(db, row.run)
    if (!run) return []
    return [{
      id: run.id,
      automationName: row.name,
      oneOff: row.origin === "one_off",
      owner: owner(row.owner_member_id),
      status: run.status,
      trigger: run.trigger,
      executionTarget: run.execution_target,
      modelId: run.model_id,
      attemptCount: run.attempt_count,
      error: errorOf(run.error),
      createdAt: run.created_at,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
    }]
  })
  return { automations, runs, cloudWorker: { available: cloudWorkerAvailable(db, at), lastSeenAt: cloudWorkerLastSeen(db) } }
}

export function adminAutomation(db: Db, id: string) {
  const automation = getAutomation(db, id)
  if (!automation || automation.origin !== "automation") throw new AutomationRequestError(404, "not_found", "No such Automation")
  return automation
}
