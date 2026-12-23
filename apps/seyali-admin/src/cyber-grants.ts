import { createHmac, randomBytes } from "node:crypto"
import { z } from "zod"
import type { Db } from "./db.ts"
import { globMatch } from "./glob.ts"
import { memberGroupIds, type Member } from "./identity.ts"
import { now } from "./ids.ts"
import { many, one } from "./json.ts"
import { ValueRow } from "./rows.ts"
import { readSettings, type Settings } from "./settings.ts"

export const DAY_MS = 86_400_000
export const IP_KEEP_DAYS = 14
export const VETTED_PAGE = "/#vetted-access"
const SALT_KEY = "cyber_ip_salt"

export type VettedVerdict = { ok: true; grantId?: string } | { ok: false; reason: string; code: "vetted_access_required" }

const GrantMatchRow = z.object({ id: z.string(), model: z.string(), invited: z.number(), expires_at: z.number(), revoked_at: z.number().nullable() })

export function restrictedModels(settings: Settings) {
  return settings.vettedAccess.restrictedModels
}

export function isRestricted(settings: Settings, model: string) {
  return restrictedModels(settings).some((pattern) => globMatch(pattern, model))
}

export function applyHint(settings: Settings) {
  const origin = settings.sso.publicUrl?.replace(/\/+$/, "")
  return origin ? `at ${origin}${VETTED_PAGE}` : "in the Seyali Admin Console under Vetted access"
}

export function internalAccess(db: Db, settings: Settings, memberId: string, model: string) {
  const entries = settings.vettedAccess.internalGroups.filter((entry) => globMatch(entry.model, model) && entry.groupIds.length)
  if (!entries.length) return false
  const groups = new Set(memberGroupIds(db, memberId))
  return entries.some((entry) => entry.groupIds.some((id) => groups.has(id)))
}

export function grantsFor(db: Db, member: Pick<Member, "id" | "email">) {
  return many(
    GrantMatchRow,
    db
      .prepare("SELECT id, model, invited, expires_at, revoked_at FROM cyber_grants WHERE member_id = ? OR (member_id IS NULL AND invited = 1 AND email = ?) ORDER BY expires_at DESC")
      .all(member.id, member.email),
  )
}

export function vettedAccess(db: Db, member: Pick<Member, "id" | "email">, model: string, at = now()): VettedVerdict {
  const settings = readSettings(db)
  if (!isRestricted(settings, model)) return { ok: true }
  if (internalAccess(db, settings, member.id, model)) return { ok: true }
  const matching = grantsFor(db, member).filter((grant) => globMatch(grant.model, model))
  const active = matching.find((grant) => grant.revoked_at === null && grant.expires_at > at)
  if (active?.invited) db.prepare("UPDATE cyber_grants SET member_id = ?, invited = 0 WHERE id = ? AND member_id IS NULL").run(member.id, active.id)
  if (active) return { ok: true, grantId: active.id }
  const code = "vetted_access_required"
  const lapsed = matching.find((grant) => grant.revoked_at === null)
  if (lapsed)
    return { ok: false, code, reason: `Your vetted access to ${model} expired on ${new Date(lapsed.expires_at).toISOString().slice(0, 10)}. Renew it ${applyHint(settings)}.` }
  if (matching.length) return { ok: false, code, reason: `Your vetted access to ${model} was revoked. Ask your organization's cyber reviewer why.` }
  return { ok: false, code, reason: `${model} is available only through vetted access for security teams. Apply ${applyHint(settings)}.` }
}

function ipSalt(db: Db) {
  const row = one(ValueRow, db.prepare("SELECT value FROM settings WHERE key = ?").get(SALT_KEY))
  if (row) return row.value
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(SALT_KEY, randomBytes(32).toString("base64url"))
  return ValueRow.parse(db.prepare("SELECT value FROM settings WHERE key = ?").get(SALT_KEY)).value
}

export function hashIp(db: Db, ip: string) {
  return createHmac("sha256", ipSalt(db)).update(ip).digest("hex").slice(0, 32)
}

export function noteGrantUse(db: Db, grantId: string, ip: string, at = now()) {
  const day = Math.floor(at / DAY_MS)
  db.prepare("INSERT OR IGNORE INTO cyber_grant_ips (grant_id, day, ip_hash) VALUES (?, ?, ?)").run(grantId, day, hashIp(db, ip))
  db.prepare("DELETE FROM cyber_grant_ips WHERE day < ?").run(day - IP_KEEP_DAYS)
}
