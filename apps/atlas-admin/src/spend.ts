import { z } from "zod"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { enqueue } from "./events.ts"
import { newId, now } from "./ids.ts"
import { memberGroupIds, type Member } from "./identity.ts"
import { readSettings } from "./settings.ts"

export const BudgetSchema = z
  .object({
    scopeType: z.enum(["org", "group", "member", "tier"]),
    /** Group or member ID, or `standard` / `premium` for a seat tier. Empty for the organization. */
    scopeId: z.string().default(""),
    period: z.enum(["day", "week", "month"]),
    limitUsd: z.number().min(0),
    mode: z.enum(["hard", "soft"]).default("hard"),
    /** For a group: one budget the whole group shares, or the same budget for each member. */
    pooled: z.boolean().default(true),
  })
  .refine((budget) => budget.scopeType !== "tier" || ["standard", "premium"].includes(budget.scopeId), "A seat tier is standard or premium")
  .refine((budget) => budget.scopeType === "org" || budget.scopeId !== "", "Name the group, member, or tier")
export type BudgetInput = z.infer<typeof BudgetSchema>

export interface Budget {
  id: string
  scope_type: "org" | "group" | "member" | "tier"
  scope_id: string
  period: "day" | "week" | "month"
  limit_usd: number
  mode: "hard" | "soft"
  pooled: number
}

export function listBudgets(db: Db) {
  return db.prepare("SELECT id, scope_type, scope_id, period, limit_usd, mode, pooled FROM budgets ORDER BY scope_type, scope_id").all() as unknown as Budget[]
}

export function createBudget(db: Db, input: unknown) {
  const budget = BudgetSchema.parse(input)
  const id = newId("bud")
  db.prepare("INSERT INTO budgets (id, scope_type, scope_id, period, limit_usd, mode, pooled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    budget.scopeType,
    budget.scopeId,
    budget.period,
    budget.limitUsd,
    budget.mode,
    budget.pooled ? 1 : 0,
    now(),
  )
  return id
}

export function deleteBudget(db: Db, id: string) {
  db.prepare("DELETE FROM budgets WHERE id = ?").run(id)
}

/** Start of the current UTC day, ISO week (Monday), or month. */
export function periodStart(period: Budget["period"], at = now()) {
  const date = new Date(at)
  date.setUTCHours(0, 0, 0, 0)
  if (period === "week") date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
  if (period === "month") date.setUTCDate(1)
  return date.getTime()
}

export interface BudgetState {
  budget: Budget
  spentUsd: number
  exceeded: boolean
}

/** Every budget that applies to this member, with what has been spent against it this period. */
export function budgetStates(db: Db, member: Member, at = now()): BudgetState[] {
  const groups = new Set(memberGroupIds(db, member.id))
  return listBudgets(db)
    .filter(
      (budget) =>
        budget.scope_type === "org" ||
        (budget.scope_type === "member" && budget.scope_id === member.id) ||
        (budget.scope_type === "tier" && budget.scope_id === member.seat_tier) ||
        (budget.scope_type === "group" && groups.has(budget.scope_id)),
    )
    .map((budget) => {
      const since = periodStart(budget.period, at)
      const spentUsd =
        budget.scope_type === "org"
          ? sum(db, "SELECT coalesce(sum(cost_usd), 0) AS s FROM usage WHERE ts >= ?", since)
          : budget.scope_type === "group" && budget.pooled
            ? sum(
                db,
                "SELECT coalesce(sum(u.cost_usd), 0) AS s FROM usage u JOIN usage_groups g ON g.usage_id = u.id WHERE u.ts >= ? AND g.group_id = ?",
                since,
                budget.scope_id,
              )
            : sum(db, "SELECT coalesce(sum(cost_usd), 0) AS s FROM usage WHERE ts >= ? AND member_id = ?", since, member.id)
      return { budget, spentUsd, exceeded: spentUsd >= budget.limit_usd }
    })
}

function sum(db: Db, sql: string, ...params: (string | number)[]) {
  return (db.prepare(sql).get(...params) as { s: number }).s
}

export function costOf(db: Db, model: string, inputTokens: number, outputTokens: number) {
  const prices = readSettings(db).modelPrices
  const price = prices[model] ?? Object.entries(prices).find(([pattern]) => pattern.endsWith("*") && model.startsWith(pattern.slice(0, -1)))?.[1]
  if (!price) return 0
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000
}

export interface UsageRecord {
  member: Member
  model: string
  client: string
  inputTokens: number
  outputTokens: number
  status: number
  verdict: "allowed" | "blocked_dlp" | "blocked_policy" | "blocked_budget" | "blocked_network" | "redacted_dlp" | "upstream_error"
}

/** Records one request, attributed to the member and each group they belong to now, so pooled budgets add up. */
export function recordUsage(db: Db, record: UsageRecord) {
  const id = newId("use")
  const ts = now()
  const cost = costOf(db, record.model, record.inputTokens, record.outputTokens)
  transaction(db, () => {
    db.prepare(
      "INSERT INTO usage (id, ts, member_id, model, client, input_tokens, output_tokens, cost_usd, status, verdict) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, ts, record.member.id, record.model, record.client, record.inputTokens, record.outputTokens, cost, record.status, record.verdict)
    const insert = db.prepare("INSERT INTO usage_groups (usage_id, group_id) VALUES (?, ?)")
    for (const group of memberGroupIds(db, record.member.id)) insert.run(id, group)
  })
  enqueue(db, "usage", {
    id,
    ts,
    member: record.member.email,
    model: record.model,
    client: record.client,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    costUsd: cost,
    status: record.status,
    verdict: record.verdict,
  })
  return { id, costUsd: cost }
}
