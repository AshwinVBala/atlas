import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { enqueue } from "./events.ts"
import { newId, now } from "./ids.ts"
import type { Member } from "./identity.ts"
import { effectiveRetention } from "./policy.ts"
import { readSettings } from "./settings.ts"

const DAY = 86_400_000

/** Stores a prompt and its reply unless zero data retention applies to the member. Returns whether it was stored. */
export function storeTranscript(db: Db, input: { usageId: string; member: Member; model: string; request: unknown; response: string }) {
  const retention = effectiveRetention(db, input.member)
  if (retention.zeroDataRetention) return false
  const ts = now()
  const id = newId("trn")
  db.prepare(
    "INSERT INTO transcripts (id, usage_id, ts, member_id, model, request, response, delete_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, input.usageId, ts, input.member.id, input.model, JSON.stringify(input.request), input.response, ts + retention.transcriptDays * DAY)
  enqueue(db, "transcript", { id, ts, member: input.member.email, model: input.model, request: input.request, response: input.response })
  return true
}

export interface TranscriptRow {
  id: string
  usage_id: string
  ts: number
  member_id: string
  model: string
  request: unknown
  response: string
}

/** Transcripts for eDiscovery and compliance review, oldest first, paged by `after` (the last ID's timestamp). */
export function listTranscripts(db: Db, options: { memberId?: string; since?: number; until?: number; limit?: number }) {
  const rows = db
    .prepare(
      `SELECT id, usage_id, ts, member_id, model, request, response FROM transcripts
       WHERE ts >= ? AND ts < ? AND (? IS NULL OR member_id = ?) ORDER BY ts, id LIMIT ?`,
    )
    .all(
      options.since ?? 0,
      options.until ?? Number.MAX_SAFE_INTEGER,
      options.memberId ?? null,
      options.memberId ?? null,
      Math.min(options.limit ?? 200, 2_000),
    ) as (Omit<TranscriptRow, "request"> & { request: string })[]
  return rows.map((row): TranscriptRow => ({ ...row, request: JSON.parse(row.request) as unknown }))
}

export function placeLegalHold(db: Db, input: { memberId: string | null; reason: string }) {
  const id = newId("hold")
  db.prepare("INSERT INTO legal_holds (id, member_id, reason, created_at) VALUES (?, ?, ?, ?)").run(id, input.memberId, input.reason.trim(), now())
  return id
}

export function releaseLegalHold(db: Db, id: string) {
  db.prepare("UPDATE legal_holds SET released_at = coalesce(released_at, ?) WHERE id = ?").run(now(), id)
}

export function listLegalHolds(db: Db) {
  return db.prepare("SELECT * FROM legal_holds ORDER BY created_at DESC").all() as {
    id: string
    member_id: string | null
    reason: string
    created_at: number
    released_at: number | null
  }[]
}

/**
 * Deletes what the retention schedule says is due: transcripts past their deletion date (unless a legal hold
 * covers the member or everyone), and usage and audit records older than their retention. Also drops stored
 * transcripts of members now under zero data retention.
 */
export function applyRetention(db: Db, at = now()) {
  const settings = readSettings(db)
  const holds = listLegalHolds(db).filter((hold) => hold.released_at === null)
  if (holds.some((hold) => hold.member_id === null)) return { transcripts: 0, usage: 0, audit: 0, held: true }
  const held = holds.map((hold) => hold.member_id as string)
  const placeholders = held.map(() => "?").join(", ")
  const notHeld = held.length ? `AND member_id NOT IN (${placeholders})` : ""
  return transaction(db, () => {
    let transcripts = Number(db.prepare(`DELETE FROM transcripts WHERE delete_after <= ? ${notHeld}`).run(at, ...held).changes)
    if (settings.zeroDataRetention) transcripts += Number(db.prepare(`DELETE FROM transcripts WHERE 1 = 1 ${notHeld}`).run(...held).changes)
    const usage = Number(
      db.prepare(`DELETE FROM usage WHERE ts < ? ${notHeld}`).run(at - settings.retentionDays.usage * DAY, ...held).changes,
    )
    const audit = Number(db.prepare("DELETE FROM audit WHERE ts < ?").run(at - settings.retentionDays.audit * DAY).changes)
    return { transcripts, usage, audit, held: false }
  })
}
