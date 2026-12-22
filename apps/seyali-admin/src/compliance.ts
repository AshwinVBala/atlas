import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { enqueue } from "./events.ts"
import { newId, now } from "./ids.ts"
import type { Member } from "./identity.ts"
import { effectiveRetention } from "./policy.ts"
import { readSettings } from "./settings.ts"
import { many, parseJson } from "./json.ts"
import { withoutMedia } from "./media-placeholders.ts"
import { LegalHoldRow, TranscriptRow } from "./rows.ts"

const DAY = 86_400_000

export function storeTranscript(db: Db, input: { usageId: string; member: Member; model: string; request: unknown; response: string }) {
  const retention = effectiveRetention(db, input.member)
  if (retention.zeroDataRetention) return false
  const ts = now()
  const id = newId("trn")
  const request = withoutMedia(input.request)
  db.prepare(
    "INSERT INTO transcripts (id, usage_id, ts, member_id, model, request, response, delete_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, input.usageId, ts, input.member.id, input.model, JSON.stringify(request), input.response, ts + retention.transcriptDays * DAY)
  enqueue(db, "transcript", { id, ts, member: input.member.email, model: input.model, request, response: input.response })
  return true
}

export interface Transcript {
  id: string
  usage_id: string
  ts: number
  member_id: string
  model: string
  request: unknown
  response: string
}

export function listTranscripts(db: Db, options: { memberId?: string; since?: number; until?: number; limit?: number }) {
  const rows = many(
    TranscriptRow,
    db
      .prepare(
        `SELECT id, usage_id, ts, member_id, model, request, response FROM transcripts
         WHERE ts >= ? AND ts < ? AND (? IS NULL OR member_id = ?) ORDER BY ts, id LIMIT ?`,
      )
      .all(options.since ?? 0, options.until ?? Number.MAX_SAFE_INTEGER, options.memberId ?? null, options.memberId ?? null, Math.min(options.limit ?? 200, 2_000)),
  )
  return rows.map((row): Transcript => ({ ...row, request: parseJson(row.request) }))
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
  return many(LegalHoldRow, db.prepare("SELECT * FROM legal_holds ORDER BY created_at DESC").all())
}

export function applyRetention(db: Db, at = now()) {
  const settings = readSettings(db)
  const holds = listLegalHolds(db).filter((hold) => hold.released_at === null)
  if (holds.some((hold) => hold.member_id === null)) return { transcripts: 0, usage: 0, audit: 0, automationTexts: 0, artifactRows: 0, held: true }
  const held = holds.flatMap((hold) => (hold.member_id ? [hold.member_id] : []))
  const placeholders = held.map(() => "?").join(", ")
  const notHeld = held.length ? `AND member_id NOT IN (${placeholders})` : ""
  return transaction(db, () => {
    let transcripts = Number(db.prepare(`DELETE FROM transcripts WHERE delete_after <= ? ${notHeld}`).run(at, ...held).changes)
    if (settings.zeroDataRetention) transcripts += Number(db.prepare(`DELETE FROM transcripts WHERE 1 = 1 ${notHeld}`).run(...held).changes)
    const usage = Number(
      db.prepare(`DELETE FROM usage WHERE ts < ? ${notHeld}`).run(at - settings.retentionDays.usage * DAY, ...held).changes,
    )
    const audit = Number(db.prepare("DELETE FROM audit WHERE ts < ?").run(at - settings.retentionDays.audit * DAY).changes)
    const ownedRuns = `SELECT r.id FROM automation_runs r JOIN automations a ON a.id = r.automation_id WHERE r.finished_at IS NOT NULL ${held.length ? `AND a.owner_member_id NOT IN (${placeholders})` : ""}`
    const expired = settings.zeroDataRetention ? "" : "AND r.finished_at < ?"
    const cutoff = settings.zeroDataRetention ? [] : [at - settings.retentionDays.transcripts * DAY]
    const automationTexts =
      Number(db.prepare(`DELETE FROM automation_run_events WHERE type != 'usage' AND run_id IN (${ownedRuns} ${expired})`).run(...held, ...cutoff).changes) +
      Number(db.prepare(`UPDATE automation_runs SET result_summary = NULL WHERE result_summary IS NOT NULL AND id IN (${ownedRuns} ${expired})`).run(...held, ...cutoff).changes)
    const heldOwners = held.length ? `AND artifact_id NOT IN (SELECT id FROM artifacts WHERE owner_member_id IN (${placeholders}))` : ""
    const artifactRows = Number(
      (settings.zeroDataRetention
        ? db.prepare(`DELETE FROM artifact_rows WHERE 1 = 1 ${heldOwners}`).run(...held)
        : db.prepare(`DELETE FROM artifact_rows WHERE delete_after <= ? ${heldOwners}`).run(at, ...held)
      ).changes,
    )
    return { transcripts, usage, audit, automationTexts, artifactRows, held: false }
  })
}
