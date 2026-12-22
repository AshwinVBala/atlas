import { z } from "zod"
import type { Db } from "./db.ts"
import type { Entry } from "./handoff-files.ts"
import { many, one } from "./json.ts"

export const HANDOFF_STATES = ["local", "checkpointed", "moving", "cloud", "returning", "returned", "discarded", "failed"] as const
export const ACTIVE_STATES = ["local", "checkpointed", "moving", "cloud", "returning"] as const
export const HandoffState = z.enum(HANDOFF_STATES)
export type HandoffState = z.infer<typeof HandoffState>
export const SessionStatus = z.enum(["running", "waiting", "idle"])
export type SessionStatus = z.infer<typeof SessionStatus>

export const HandoffRow = z.object({
  id: z.string(),
  member_id: z.string(),
  runner_id: z.string(),
  workspace_id: z.string(),
  session_id: z.string(),
  folder_name: z.string(),
  state: HandoffState,
  session_status: SessionStatus,
  last_step_at: z.number().nullable(),
  checkpoint_id: z.string().nullable(),
  base_checkpoint_id: z.string().nullable(),
  reason: z.string().nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  key_id: z.string().nullable(),
  cloud_status: z.string().nullable(),
  files: z.number(),
  bytes: z.number(),
  moved_at: z.number().nullable(),
  returning_at: z.number().nullable(),
  return_ready_at: z.number().nullable(),
  return_resume: z.number().nullable(),
  return_session_sha256: z.string().nullable(),
  return_session_size: z.number().nullable(),
  return_skipped: z.string().nullable(),
  finished_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  expires_at: z.number(),
})
export type HandoffRow = z.infer<typeof HandoffRow>
type Patch = Partial<Omit<HandoffRow, "id" | "member_id" | "runner_id" | "workspace_id" | "session_id" | "created_at">>

export const CheckpointRow = z.object({
  id: z.string(),
  handoff_id: z.string(),
  base_id: z.string().nullable(),
  status: z.enum(["pending", "committed"]),
  session_status: SessionStatus,
  step_at: z.number(),
  session_sha256: z.string(),
  session_size: z.number(),
  git: z.number(),
  ignores: z.string(),
  files: z.number(),
  bytes: z.number(),
  created_at: z.number(),
  committed_at: z.number().nullable(),
})
export type CheckpointRow = z.infer<typeof CheckpointRow>

const FileRow = z.object({
  path: z.string(),
  kind: z.enum(["file", "symlink"]),
  sha256: z.string().nullable(),
  size: z.number(),
  mode: z.number(),
  target: z.string().nullable(),
})

export const ChangeRow = z.object({
  path: z.string(),
  action: z.enum(["write", "delete"]),
  kind: z.enum(["file", "symlink"]).nullable(),
  sha256: z.string().nullable(),
  size: z.number().nullable(),
  mode: z.number().nullable(),
  target: z.string().nullable(),
  base_kind: z.enum(["file", "symlink"]).nullable(),
  base_sha256: z.string().nullable(),
  base_target: z.string().nullable(),
})
export type ChangeRow = z.infer<typeof ChangeRow>

const ComputerRow = z.object({ runner_id: z.string(), member_id: z.string(), enabled: z.number(), updated_at: z.number() })
const ShaRow = z.object({ sha256: z.string() })
const SizeRow = z.object({ size: z.number() })
const CountRow = z.object({ count: z.number() })

const active = ACTIVE_STATES.map((state) => `'${state}'`).join(", ")

export function getHandoff(db: Db, id: string) {
  return one(HandoffRow, db.prepare("SELECT * FROM handoffs WHERE id = ?").get(id))
}

export function activeHandoff(db: Db, runnerId: string, workspaceId: string, sessionId: string) {
  return one(HandoffRow, db.prepare(`SELECT * FROM handoffs WHERE runner_id = ? AND workspace_id = ? AND session_id = ? AND state IN (${active})`).get(runnerId, workspaceId, sessionId))
}

export function insertHandoff(db: Db, row: HandoffRow) {
  const keys = Object.keys(row)
  const values = Object.values(row)
  db.prepare(`INSERT INTO handoffs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...values)
  return row
}

export function updateHandoff(db: Db, id: string, patch: Patch) {
  const entries = Object.entries(patch).filter((entry) => entry[1] !== undefined)
  if (entries.length) {
    const values = entries.map((entry) => entry[1] ?? null)
    db.prepare(`UPDATE handoffs SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`).run(...values, id)
  }
  const row = getHandoff(db, id)
  if (!row) throw new Error(`Handoff ${id} is gone`)
  return row
}

export function handoffsIn(db: Db, states: readonly HandoffState[]) {
  if (!states.length) return []
  return many(HandoffRow, db.prepare(`SELECT * FROM handoffs WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at`).all(...states))
}

export function runnerHandoffs(db: Db, runnerId: string) {
  return many(HandoffRow, db.prepare("SELECT * FROM handoffs WHERE runner_id = ? ORDER BY created_at DESC").all(runnerId))
}

export function allHandoffs(db: Db) {
  return many(HandoffRow, db.prepare("SELECT * FROM handoffs ORDER BY updated_at DESC LIMIT 500").all())
}

export function expiredHandoffs(db: Db, at: number) {
  return many(HandoffRow, db.prepare("SELECT * FROM handoffs WHERE expires_at <= ?").all(at))
}

export function deleteHandoff(db: Db, id: string) {
  db.prepare("DELETE FROM handoffs WHERE id = ?").run(id)
}

export function getCheckpoint(db: Db, id: string) {
  return one(CheckpointRow, db.prepare("SELECT * FROM handoff_checkpoints WHERE id = ?").get(id))
}

export function insertCheckpoint(db: Db, row: CheckpointRow) {
  const keys = Object.keys(row)
  db.prepare(`INSERT INTO handoff_checkpoints (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row))
}

export function checkpointsOf(db: Db, handoffId: string) {
  return many(CheckpointRow, db.prepare("SELECT * FROM handoff_checkpoints WHERE handoff_id = ? ORDER BY created_at").all(handoffId))
}

export function staleCheckpoints(db: Db, before: number) {
  return many(CheckpointRow, db.prepare("SELECT * FROM handoff_checkpoints WHERE status = 'pending' AND created_at < ?").all(before))
}

export function deleteCheckpoint(db: Db, id: string) {
  db.prepare("DELETE FROM handoff_checkpoints WHERE id = ?").run(id)
}

export function copyFiles(db: Db, from: string, to: string) {
  db.prepare("INSERT INTO handoff_files (checkpoint_id, path, kind, sha256, size, mode, target) SELECT ?, path, kind, sha256, size, mode, target FROM handoff_files WHERE checkpoint_id = ?").run(to, from)
}

export function putFiles(db: Db, checkpointId: string, entries: readonly Entry[]) {
  const statement = db.prepare(
    `INSERT INTO handoff_files (checkpoint_id, path, kind, sha256, size, mode, target) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(checkpoint_id, path) DO UPDATE SET kind = excluded.kind, sha256 = excluded.sha256, size = excluded.size, mode = excluded.mode, target = excluded.target`,
  )
  for (const entry of entries) statement.run(checkpointId, entry.path, entry.kind, entry.sha256, entry.size, entry.mode, entry.target)
}

export function removeFiles(db: Db, checkpointId: string, paths: readonly string[]) {
  const statement = db.prepare("DELETE FROM handoff_files WHERE checkpoint_id = ? AND path = ?")
  for (const file of paths) statement.run(checkpointId, file)
}

export function filesOf(db: Db, checkpointId: string): Entry[] {
  return many(FileRow, db.prepare("SELECT path, kind, sha256, size, mode, target FROM handoff_files WHERE checkpoint_id = ? ORDER BY path").all(checkpointId))
}

export function checkpointTotals(db: Db, checkpointId: string) {
  const files = one(CountRow, db.prepare("SELECT count(*) AS count FROM handoff_files WHERE checkpoint_id = ?").get(checkpointId))?.count ?? 0
  const bytes = one(SizeRow, db.prepare("SELECT coalesce(sum(size), 0) AS size FROM handoff_files WHERE checkpoint_id = ?").get(checkpointId))?.size ?? 0
  return { files, bytes }
}

export function oversized(db: Db, checkpointId: string, maxFileBytes: number) {
  return many(z.object({ path: z.string(), size: z.number() }), db.prepare("SELECT path, size FROM handoff_files WHERE checkpoint_id = ? AND size > ? ORDER BY size DESC LIMIT 20").all(checkpointId, maxFileBytes))
}

export function checkpointHashes(db: Db, checkpointId: string) {
  return many(ShaRow, db.prepare("SELECT DISTINCT sha256 FROM handoff_files WHERE checkpoint_id = ? AND sha256 IS NOT NULL").all(checkpointId)).map((row) => row.sha256)
}

export function sizeOfHash(db: Db, memberId: string, sha256: string) {
  const file = one(
    SizeRow,
    db.prepare(
      `SELECT f.size AS size FROM handoff_files f JOIN handoff_checkpoints c ON c.id = f.checkpoint_id JOIN handoffs h ON h.id = c.handoff_id
       WHERE h.member_id = ? AND c.status = 'pending' AND f.sha256 = ? LIMIT 1`,
    ).get(memberId, sha256),
  )
  if (file) return file.size
  return one(
    SizeRow,
    db.prepare(
      `SELECT c.session_size AS size FROM handoff_checkpoints c JOIN handoffs h ON h.id = c.handoff_id
       WHERE h.member_id = ? AND c.status = 'pending' AND c.session_sha256 = ? LIMIT 1`,
    ).get(memberId, sha256),
  )?.size
}

export function putChanges(db: Db, handoffId: string, changes: readonly ChangeRow[]) {
  db.prepare("DELETE FROM handoff_changes WHERE handoff_id = ?").run(handoffId)
  const statement = db.prepare(
    "INSERT INTO handoff_changes (handoff_id, path, action, kind, sha256, size, mode, target, base_kind, base_sha256, base_target) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  for (const change of changes)
    statement.run(handoffId, change.path, change.action, change.kind, change.sha256, change.size, change.mode, change.target, change.base_kind, change.base_sha256, change.base_target)
}

export function changesOf(db: Db, handoffId: string) {
  return many(ChangeRow, db.prepare("SELECT path, action, kind, sha256, size, mode, target, base_kind, base_sha256, base_target FROM handoff_changes WHERE handoff_id = ? ORDER BY path").all(handoffId))
}

export function clearContent(db: Db, handoffId: string) {
  db.prepare("DELETE FROM handoff_changes WHERE handoff_id = ?").run(handoffId)
  db.prepare("DELETE FROM handoff_checkpoints WHERE handoff_id = ?").run(handoffId)
}

export function recordBlob(db: Db, memberId: string, sha256: string, size: number, at: number) {
  db.prepare("INSERT INTO handoff_blobs (member_id, sha256, size, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(member_id, sha256) DO NOTHING").run(memberId, sha256, size, at)
}

export function hasBlob(db: Db, memberId: string, sha256: string) {
  return one(ShaRow, db.prepare("SELECT sha256 FROM handoff_blobs WHERE member_id = ? AND sha256 = ?").get(memberId, sha256)) !== undefined
}

export function memberOwnsBlob(db: Db, memberId: string, runnerId: string, sha256: string) {
  return (
    one(
      ShaRow,
      db.prepare(
        `SELECT ? AS sha256 WHERE EXISTS (SELECT 1 FROM handoff_changes x JOIN handoffs h ON h.id = x.handoff_id WHERE h.member_id = ? AND h.runner_id = ? AND x.sha256 = ?)
         OR EXISTS (SELECT 1 FROM handoffs h WHERE h.member_id = ? AND h.runner_id = ? AND h.return_session_sha256 = ?)`,
      ).get(sha256, memberId, runnerId, sha256, memberId, runnerId, sha256),
    ) !== undefined
  )
}

export function unreferencedBlobs(db: Db, memberId: string | null) {
  return many(
    z.object({ member_id: z.string(), sha256: z.string() }),
    db
      .prepare(
        `SELECT b.member_id, b.sha256 FROM handoff_blobs b WHERE (? IS NULL OR b.member_id = ?)
         AND NOT EXISTS (SELECT 1 FROM handoff_files f JOIN handoff_checkpoints c ON c.id = f.checkpoint_id JOIN handoffs h ON h.id = c.handoff_id WHERE h.member_id = b.member_id AND f.sha256 = b.sha256)
         AND NOT EXISTS (SELECT 1 FROM handoff_checkpoints c JOIN handoffs h ON h.id = c.handoff_id WHERE h.member_id = b.member_id AND c.session_sha256 = b.sha256)
         AND NOT EXISTS (SELECT 1 FROM handoff_changes x JOIN handoffs h ON h.id = x.handoff_id WHERE h.member_id = b.member_id AND x.sha256 = b.sha256)
         AND NOT EXISTS (SELECT 1 FROM handoffs h WHERE h.member_id = b.member_id AND h.return_session_sha256 = b.sha256)`,
      )
      .all(memberId, memberId),
  )
}

export function deleteBlobRow(db: Db, memberId: string, sha256: string) {
  db.prepare("DELETE FROM handoff_blobs WHERE member_id = ? AND sha256 = ?").run(memberId, sha256)
}

export function blobMembers(db: Db) {
  return many(z.object({ member_id: z.string() }), db.prepare("SELECT DISTINCT member_id FROM handoff_blobs").all()).map((row) => row.member_id)
}

export function storedBytes(db: Db) {
  return one(SizeRow, db.prepare("SELECT coalesce(sum(size), 0) AS size FROM handoff_blobs").get())?.size ?? 0
}

export function computerEnabled(db: Db, runnerId: string) {
  return one(ComputerRow, db.prepare("SELECT * FROM handoff_computers WHERE runner_id = ?").get(runnerId))?.enabled === 1
}

export function setComputer(db: Db, runnerId: string, memberId: string, enabled: boolean, at: number) {
  db.prepare(
    "INSERT INTO handoff_computers (runner_id, member_id, enabled, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(runner_id) DO UPDATE SET member_id = excluded.member_id, enabled = excluded.enabled, updated_at = excluded.updated_at",
  ).run(runnerId, memberId, enabled ? 1 : 0, at)
}
