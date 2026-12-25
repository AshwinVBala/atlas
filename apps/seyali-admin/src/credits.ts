import { z } from "zod"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { newId, now } from "./ids.ts"
import type { Member } from "./identity.ts"
import { many, one } from "./json.ts"
import { planRules, type Allowance } from "./plans.ts"
import type { CreditPrice } from "./providers.ts"
import { periodEnd, periodStart } from "./spend.ts"
import { tenantOf } from "./tenant.ts"

export const HOLD_MS = 15 * 60_000
export const WARN_AT = 0.8
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000

const SumRow = z.object({ s: z.number() })
const CountRow = z.object({ n: z.number() })
const ModelRow = z.object({ model: z.string(), credits: z.number(), requests: z.number() })

export function monthKey(at = now()) {
  return new Date(at).toISOString().slice(0, 7)
}

export function resetAt(at = now()) {
  return periodEnd("month", at)
}

export function resetDate(at = now()) {
  return new Date(resetAt(at)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" })
}

export function creditsFor(price: CreditPrice, inputTokens: number, outputTokens: number) {
  return (Math.max(0, inputTokens) * price.input + Math.max(0, outputTokens) * price.output) / 1_000_000
}

export interface OrgAllowance {
  plan: string
  seats: number
  perMember: boolean
  baseCredits: number
  extraCredits: number
  monthlyCredits: number
  requestsPerMinute: number
  handoffHours: number
  securityScans: number
}

function activeSeats(db: Db) {
  return CountRow.parse(db.prepare("SELECT count(*) AS n FROM members WHERE status = 'active'").get()).n
}

export function orgAllowance(db: Db, at = now()): OrgAllowance | null {
  const tenant = tenantOf(db)
  if (!tenant || tenant.kind === "internal") return null
  const allowance: Allowance | null = tenant.allowance()
  if (!allowance) return null
  const seats = allowance.perMember ? Math.max(1, activeSeats(db)) : 1
  const extra = tenant.extraCredits(monthKey(at))
  const base = allowance.monthlyCredits * seats
  return {
    plan: planRules(tenant.plan()).label,
    seats,
    perMember: allowance.perMember,
    baseCredits: base,
    extraCredits: extra,
    monthlyCredits: base + extra,
    requestsPerMinute: allowance.requestsPerMinute,
    handoffHours: allowance.handoffHours * seats,
    securityScans: allowance.securityScans * seats,
  }
}

function charged(db: Db, month: string) {
  return SumRow.parse(db.prepare("SELECT coalesce(sum(credits), 0) AS s FROM credit_ledger WHERE month = ? AND kind = 'charge'").get(month)).s
}

function held(db: Db, month: string, at: number) {
  return SumRow.parse(db.prepare("SELECT coalesce(sum(credits), 0) AS s FROM credit_ledger WHERE month = ? AND kind = 'hold' AND expires_at > ?").get(month, at)).s
}

export function exhaustedMessage(at = now()) {
  return `Your organization has used this month's credits. They reset on ${resetDate(at)}.`
}

export type Refusal = { ok: false; status: 402 | 429; code: string; message: string; retryAfter?: number }

export function rateLimit(db: Db, member: Member, at = now()): { ok: true } | Refusal {
  const allowance = orgAllowance(db, at)
  if (!allowance) return { ok: true }
  const minute = Math.floor(at / MINUTE_MS)
  const count = transaction(db, () => {
    db.prepare("DELETE FROM request_rate WHERE minute < ?").run(minute - 1)
    db.prepare("INSERT INTO request_rate (member_id, minute, count) VALUES (?, ?, 1) ON CONFLICT(member_id, minute) DO UPDATE SET count = count + 1").run(member.id, minute)
    return CountRow.parse(db.prepare("SELECT count AS n FROM request_rate WHERE member_id = ? AND minute = ?").get(member.id, minute)).n
  })
  if (count <= allowance.requestsPerMinute) return { ok: true }
  const retryAfter = Math.max(1, Math.ceil(((minute + 1) * MINUTE_MS - at) / 1000))
  return { ok: false, status: 429, code: "rate_limited", message: `You can send ${allowance.requestsPerMinute} requests a minute on your plan. Try again in ${retryAfter} seconds.`, retryAfter }
}

export function creditsLeft(db: Db, at = now()): { ok: true } | Refusal {
  const allowance = orgAllowance(db, at)
  if (!allowance) return { ok: true }
  const month = monthKey(at)
  if (charged(db, month) + held(db, month, at) < allowance.monthlyCredits) return { ok: true }
  return { ok: false, status: 402, code: "credits_exhausted", message: exhaustedMessage(at) }
}

export type Admission = { ok: true; holdId: string | null; percent: number | null } | Refusal

export function admit(db: Db, member: Member, model: string, estimate: number, at = now()): Admission {
  const allowance = orgAllowance(db, at)
  if (!allowance) return { ok: true, holdId: null, percent: null }
  const month = monthKey(at)
  return transaction(db, (): Admission => {
    db.prepare("DELETE FROM credit_ledger WHERE kind = 'hold' AND expires_at <= ?").run(at)
    const used = charged(db, month) + held(db, month, at)
    if (used >= allowance.monthlyCredits) return { ok: false, status: 402, code: "credits_exhausted", message: exhaustedMessage(at) }
    const holdId = newId("crh")
    db.prepare("INSERT INTO credit_ledger (id, ts, month, member_id, model, kind, credits, expires_at) VALUES (?, ?, ?, ?, ?, 'hold', ?, ?)").run(holdId, at, month, member.id, model, Math.max(0, estimate), at + HOLD_MS)
    const percent = allowance.monthlyCredits > 0 ? (used + Math.max(0, estimate)) / allowance.monthlyCredits : 1
    return { ok: true, holdId, percent: percent >= WARN_AT ? Math.min(100, Math.floor(percent * 100)) : null }
  })
}

export function settle(db: Db, holdId: string | null, charge: { member: Member; model: string; price: CreditPrice; inputTokens: number; outputTokens: number; usageId: string | null }, at = now()) {
  if (holdId === null) return 0
  const credits = creditsFor(charge.price, charge.inputTokens, charge.outputTokens)
  transaction(db, () => {
    db.prepare("DELETE FROM credit_ledger WHERE id = ? AND kind = 'hold'").run(holdId)
    if (credits > 0 || charge.inputTokens + charge.outputTokens > 0)
      db.prepare("INSERT INTO credit_ledger (id, ts, month, member_id, model, kind, credits, input_tokens, output_tokens, usage_id) VALUES (?, ?, ?, ?, ?, 'charge', ?, ?, ?, ?)").run(
        newId("crc"),
        at,
        monthKey(at),
        charge.member.id,
        charge.model,
        credits,
        Math.max(0, charge.inputTokens),
        Math.max(0, charge.outputTokens),
        charge.usageId,
      )
  })
  return credits
}

export function release(db: Db, holdId: string | null) {
  if (holdId !== null) db.prepare("DELETE FROM credit_ledger WHERE id = ? AND kind = 'hold'").run(holdId)
}

export type MeteredKind = "handoff_ms" | "scan"

export function meteredUse(db: Db, kind: MeteredKind, month = monthKey()) {
  return SumRow.parse(db.prepare("SELECT coalesce(sum(amount), 0) AS s FROM metered_use WHERE month = ? AND kind = ?").get(month, kind)).s
}

export function recordHandoffTime(db: Db, memberId: string, startedAt: number, endedAt: number, ref: string) {
  if (!orgAllowance(db, endedAt)) return
  const from = Math.max(startedAt, periodStart("month", endedAt))
  const amount = Math.max(0, endedAt - from)
  if (!amount) return
  db.prepare("INSERT INTO metered_use (id, ts, month, member_id, kind, amount, ref) VALUES (?, ?, ?, ?, 'handoff_ms', ?, ?)").run(newId("mtr"), endedAt, monthKey(endedAt), memberId, amount, ref)
}

const StartRow = z.object({ moved_at: z.number() })

export function liveHandoffMs(db: Db, at = now()) {
  const monthStart = periodStart("month", at)
  const starts = many(StartRow, db.prepare("SELECT moved_at FROM handoffs WHERE state IN ('moving', 'cloud') AND moved_at IS NOT NULL").all())
  return starts.reduce((total, row) => total + Math.max(0, at - Math.max(row.moved_at, monthStart)), 0)
}

export const HANDOFF_REASONS: Record<string, string> = {
  plan_no_handoff: "Cloud handoff isn't part of your plan.",
  handoff_hours_used: "Your organization has used this month's cloud handoff hours. They reset at the start of next month.",
}

export function handoffRefusal(db: Db, at = now()): { code: string; message: string } | null {
  const allowance = orgAllowance(db, at)
  if (!allowance) return null
  if (allowance.handoffHours <= 0) return { code: "plan_no_handoff", message: `Cloud handoff isn't part of the ${allowance.plan} plan.` }
  if (meteredUse(db, "handoff_ms", monthKey(at)) + liveHandoffMs(db, at) < allowance.handoffHours * HOUR_MS) return null
  return { code: "handoff_hours_used", message: `Your organization has used this month's cloud handoff hours. They reset on ${resetDate(at)}.` }
}

export function admitScan(db: Db, member: Member, ref: string, at = now()): { ok: true } | { ok: false; message: string } {
  const allowance = orgAllowance(db, at)
  if (!allowance) return { ok: true }
  if (allowance.securityScans <= 0) return { ok: false, message: `Security scans aren't part of the ${allowance.plan} plan.` }
  const month = monthKey(at)
  return transaction(db, () => {
    if (meteredUse(db, "scan", month) >= allowance.securityScans) return { ok: false as const, message: `Your organization has used this month's security scans. They reset on ${resetDate(at)}.` }
    db.prepare("INSERT INTO metered_use (id, ts, month, member_id, kind, amount, ref) VALUES (?, ?, ?, ?, 'scan', 1, ?)").run(newId("mtr"), at, month, member.id, ref)
    return { ok: true as const }
  })
}

export function refundScan(db: Db, ref: string) {
  db.prepare("DELETE FROM metered_use WHERE kind = 'scan' AND ref = ?").run(ref)
}

const round = (value: number) => Math.round(value * 100) / 100

export function usageSummary(db: Db, at = now()) {
  const allowance = orgAllowance(db, at)
  const month = monthKey(at)
  const used = charged(db, month)
  const top = many(
    ModelRow,
    db.prepare("SELECT model, sum(credits) AS credits, count(*) AS requests FROM credit_ledger WHERE month = ? AND kind = 'charge' GROUP BY model ORDER BY credits DESC, requests DESC LIMIT 10").all(month),
  )
  const handoffMs = meteredUse(db, "handoff_ms", month) + liveHandoffMs(db, at)
  const scans = meteredUse(db, "scan", month)
  return {
    metered: allowance !== null,
    month,
    resetAt: new Date(resetAt(at)).toISOString(),
    plan: allowance?.plan ?? null,
    seats: allowance?.seats ?? null,
    requestsPerMinute: allowance?.requestsPerMinute ?? null,
    credits: {
      allowance: allowance ? round(allowance.monthlyCredits) : null,
      base: allowance ? round(allowance.baseCredits) : null,
      extra: allowance ? round(allowance.extraCredits) : null,
      used: round(used),
      left: allowance ? round(Math.max(0, allowance.monthlyCredits - used)) : null,
      percent: allowance && allowance.monthlyCredits > 0 ? Math.min(100, Math.round((used / allowance.monthlyCredits) * 100)) : null,
    },
    topModels: top.map((row) => ({ model: row.model, credits: round(row.credits), requests: row.requests })),
    handoff: { hoursUsed: round(handoffMs / HOUR_MS), hoursAllowed: allowance ? round(allowance.handoffHours) : null },
    scans: { used: scans, allowed: allowance ? allowance.securityScans : null },
  }
}

export function memberCredits(db: Db, member: Member, at = now()) {
  const allowance = orgAllowance(db, at)
  if (!allowance) return null
  const month = monthKey(at)
  const mine = one(SumRow, db.prepare("SELECT coalesce(sum(credits), 0) AS s FROM credit_ledger WHERE month = ? AND kind = 'charge' AND member_id = ?").get(month, member.id))?.s ?? 0
  const used = charged(db, month)
  return {
    month,
    resetAt: new Date(resetAt(at)).toISOString(),
    usedByYou: round(mine),
    organizationUsed: round(used),
    allowance: round(allowance.monthlyCredits),
    left: round(Math.max(0, allowance.monthlyCredits - used)),
    percent: allowance.monthlyCredits > 0 ? Math.min(100, Math.round((used / allowance.monthlyCredits) * 100)) : 100,
  }
}
