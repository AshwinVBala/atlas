import { createHmac } from "node:crypto"
import type { Db } from "./db.ts"
import { now } from "./ids.ts"
import { readSettings } from "./settings.ts"

export type EventKind = "audit" | "usage" | "transcript"

export interface AuditEntry {
  seq: number
  ts: number
  actor: string
  action: string
  target: string
  detail: Record<string, unknown>
  ip: string
}

/** Records an admin or authentication action, and queues it for the SIEM when audit streaming is on. */
export function audit(
  db: Db,
  input: { actor: string; action: string; target?: string; detail?: Record<string, unknown>; ip?: string },
) {
  const ts = now()
  const detail = input.detail ?? {}
  const result = db
    .prepare("INSERT INTO audit (ts, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)")
    .run(ts, input.actor, input.action, input.target ?? "", JSON.stringify(detail), input.ip ?? "")
  enqueue(db, "audit", { seq: Number(result.lastInsertRowid), ts, actor: input.actor, action: input.action, target: input.target ?? "", detail, ip: input.ip ?? "" })
}

export function listAudit(db: Db, options: { since?: number; until?: number; after?: number; limit?: number } = {}) {
  const rows = db
    .prepare("SELECT * FROM audit WHERE ts >= ? AND ts < ? AND seq > ? ORDER BY seq LIMIT ?")
    .all(options.since ?? 0, options.until ?? Number.MAX_SAFE_INTEGER, options.after ?? 0, Math.min(options.limit ?? 500, 5_000)) as {
    seq: number
    ts: number
    actor: string
    action: string
    target: string
    detail: string
    ip: string
  }[]
  return rows.map((row): AuditEntry => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }))
}

/** Puts an event in the SIEM outbox when streaming of its kind is on. */
export function enqueue(db: Db, kind: EventKind, event: Record<string, unknown>) {
  const settings = readSettings(db)
  if (!settings.siem.url || !settings.siem.include[kind === "transcript" ? "transcripts" : kind]) return
  db.prepare("INSERT INTO siem_outbox (ts, event) VALUES (?, ?)").run(now(), JSON.stringify({ kind, ...event }))
}

/**
 * Delivers queued events to the SIEM as NDJSON in order, at least once. Each batch is signed with
 * `X-Atlas-Signature: sha256=<hex HMAC of the body>` when a secret is set. A failed batch stays queued.
 */
export async function flushSiem(db: Db, fetcher: typeof fetch = fetch, batchSize = 500) {
  const settings = readSettings(db)
  if (!settings.siem.url) return { delivered: 0 }
  let delivered = 0
  for (;;) {
    const rows = db.prepare("SELECT seq, event FROM siem_outbox ORDER BY seq LIMIT ?").all(batchSize) as { seq: number; event: string }[]
    if (!rows.length) return { delivered }
    const body = rows.map((row) => row.event).join("\n") + "\n"
    const headers: Record<string, string> = { "content-type": "application/x-ndjson" }
    if (settings.siem.secret) headers["x-atlas-signature"] = `sha256=${createHmac("sha256", settings.siem.secret).update(body).digest("hex")}`
    const last = rows.at(-1)?.seq ?? 0
    try {
      const response = await fetcher(settings.siem.url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`SIEM answered ${response.status}`)
    } catch (error) {
      db.prepare("UPDATE siem_outbox SET attempts = attempts + 1 WHERE seq <= ?").run(last)
      return { delivered, error: error instanceof Error ? error.message : String(error) }
    }
    db.prepare("DELETE FROM siem_outbox WHERE seq <= ?").run(last)
    delivered += rows.length
  }
}
