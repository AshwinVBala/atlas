import { z } from "zod"
import type { Db } from "./db.ts"
import { PROVIDER_ID } from "./den.ts"
import { orgIdOf } from "./tenant.ts"
import type { Member } from "./identity.ts"
import { now } from "./ids.ts"
import { many } from "./json.ts"
import { budgetStates, describeBudget, periodEnd, periodStart, priceOf, type BudgetState } from "./spend.ts"
import { CountRow } from "./rows.ts"
import { memberCredits } from "./credits.ts"

const DAY = 86_400_000
const PERIODS = ["day", "week", "month"] as const
const PERIOD_NAME = { day: "Daily", week: "Weekly", month: "Monthly" } as const
const COUNTED = "verdict IN ('allowed', 'redacted_dlp')"

const DailyRow = z.object({
  date: z.string(),
  model: z.string(),
  requests: z.number(),
  measured: z.number(),
  unreported: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  measuredInput: z.number(),
  measuredOutput: z.number(),
  costUsd: z.number(),
})

const micro = (usd: number) => Math.max(0, Math.round(usd * 1_000_000))
const iso = (at: number) => new Date(at).toISOString()
const isoDate = (at: number) => iso(at).slice(0, 10)

function binding(states: BudgetState[]) {
  const headroom = (state: BudgetState) => state.budget.limit_usd - state.spentUsd
  return [...states].sort((left, right) => {
    const blocked = Number(right.exceeded && right.budget.mode === "hard") - Number(left.exceeded && left.budget.mode === "hard")
    return blocked || headroom(left) - headroom(right) || Number(right.budget.mode === "hard") - Number(left.budget.mode === "hard")
  })[0]
}

function bucket(db: Db, state: BudgetState, at: number) {
  const allowance = micro(state.budget.limit_usd)
  const used = micro(state.spentUsd)
  const scope = describeBudget(db, state.budget)
  return {
    id: state.budget.id,
    timeframe: state.budget.period,
    policyId: state.budget.id,
    policyName: `${PERIOD_NAME[state.budget.period]} ${scope} budget`,
    baseAllowanceMicroUsd: allowance,
    extensionMicroUsd: 0,
    allowanceMicroUsd: allowance,
    usedMicroUsd: used,
    remainingMicroUsd: allowance - used,
    resetAt: iso(periodEnd(state.budget.period, at)),
    hardLimit: state.budget.mode === "hard",
    allowRequestReset: false,
    canRequestReset: false,
    resetRequestStatus: null,
  }
}

function unpricedSince(db: Db, member: Member, since: number) {
  const models = many(
    z.object({ model: z.string(), n: z.number() }),
    db
      .prepare(`SELECT model, count(*) AS n FROM usage WHERE member_id = ? AND ts >= ? AND ${COUNTED} AND cost_usd = 0 AND input_tokens + output_tokens > 0 GROUP BY model`)
      .all(member.id, since),
  )
  return models.filter((row) => !priceOf(db, row.model)).reduce((total, row) => total + row.n, 0)
}

export function usageLimitStatus(db: Db, member: Member, at = now()) {
  const states = budgetStates(db, member, at)
  const buckets = PERIODS.flatMap((period) => {
    const winner = binding(states.filter((state) => state.budget.period === period))
    return winner ? [bucket(db, winner, at)] : []
  })
  const state: "unlimited" | "blocked" | "over_limit" | "within_limit" = !states.length
    ? "unlimited"
    : states.some((item) => item.exceeded && item.budget.mode === "hard")
      ? "blocked"
      : states.some((item) => item.exceeded)
        ? "over_limit"
        : "within_limit"
  const firstUse = CountRow.parse(db.prepare("SELECT coalesce(min(ts), 0) AS n FROM usage").get()).n
  const unpriced = unpricedSince(db, member, periodStart("month", at))
  return {
    serverTime: iso(at),
    organizationId: orgIdOf(db),
    memberId: member.id,
    state,
    credits: memberCredits(db, member, at),
    coverage: {
      complete: unpriced === 0,
      unpricedRequests: unpriced,
      historicalCoverage: "tracked_since_epoch" as const,
      trackingStartedAt: firstUse ? iso(firstUse) : null,
    },
    buckets,
  }
}

export interface UsableModel {
  id: string
  providerName: string
}

export function memberUsage(db: Db, member: Member, options: { days: number; models: UsableModel[] }, at = now()) {
  const days = Math.min(366, Math.max(1, Math.trunc(options.days)))
  const today = new Date(at)
  today.setUTCHours(0, 0, 0, 0)
  const from = today.getTime() - (days - 1) * DAY
  const rows = many(
    DailyRow,
    db
      .prepare(
        `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS date, model, count(*) AS requests,
                sum(CASE WHEN input_tokens > 0 AND output_tokens > 0 THEN 1 ELSE 0 END) AS measured,
                sum(CASE WHEN input_tokens = 0 AND output_tokens = 0 THEN 1 ELSE 0 END) AS unreported,
                sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
                sum(CASE WHEN input_tokens > 0 AND output_tokens > 0 THEN input_tokens ELSE 0 END) AS measuredInput,
                sum(CASE WHEN input_tokens > 0 AND output_tokens > 0 THEN output_tokens ELSE 0 END) AS measuredOutput,
                sum(cost_usd) AS costUsd
         FROM usage WHERE member_id = ? AND ts >= ? AND ${COUNTED} GROUP BY date, model ORDER BY date, model`,
      )
      .all(member.id, from),
  )
  const priced = (row: z.infer<typeof DailyRow>) => row.costUsd > 0 || row.inputTokens + row.outputTokens === 0 || Boolean(priceOf(db, row.model))
  const models = [...new Set(rows.map((row) => row.model))]
  const daily = [...new Set(rows.map((row) => row.date))].map((date) => {
    const entries = rows.filter((row) => row.date === date)
    return {
      date,
      totalTokens: entries.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0),
      values: Object.fromEntries(entries.map((row) => [row.model, row.inputTokens + row.outputTokens])),
      totalCostMicroUsd: entries.reduce((total, row) => total + micro(row.costUsd), 0),
      costValues: Object.fromEntries(entries.map((row) => [row.model, priced(row) ? micro(row.costUsd) : null])),
    }
  })
  const series = models.map((model) => ({ id: model, label: model }))
  return {
    usage: {
      groupBy: "model" as const,
      days,
      from: isoDate(from),
      to: isoDate(today.getTime()),
      timezone: "UTC" as const,
      requestCount: rows.reduce((total, row) => total + row.requests, 0),
      totalTokens: daily.reduce((total, day) => total + day.totalTokens, 0),
      unreportedRequests: rows.reduce((total, row) => total + row.unreported, 0),
      totalCostMicroUsd: daily.reduce((total, day) => total + day.totalCostMicroUsd, 0),
      unpricedRequests: rows.filter((row) => !priced(row)).reduce((total, row) => total + row.requests - row.unreported, 0),
      series,
      daily,
      filterOptions: series,
    },
    tokenMix: models.map((model) => {
      const entries = rows.filter((row) => row.model === model)
      return {
        seriesId: model,
        measuredRequests: entries.reduce((total, row) => total + row.measured, 0),
        uncachedInputTokens: entries.reduce((total, row) => total + row.measuredInput, 0),
        outputTokens: entries.reduce((total, row) => total + row.measuredOutput, 0),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }
    }),
    models: options.models.map((model) => {
      const price = priceOf(db, model.id)
      return {
        id: model.id,
        name: model.id,
        providerName: model.providerName,
        providerId: PROVIDER_ID,
        upstreamModelId: model.id,
        seriesId: model.id,
        price: price ? { input: price.input, output: price.output, cacheRead: null, cacheWrite: null, contextTiers: [] } : null,
      }
    }),
  }
}
