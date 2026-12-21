import { z } from "zod"
import type { Db } from "./db.ts"
import { many } from "./json.ts"
import { CountRow } from "./rows.ts"
import { newId, now } from "./ids.ts"
import type { Member } from "./identity.ts"

export const GroupBy = z.enum(["day", "member", "group", "model", "client"])
export type GroupBy = z.infer<typeof GroupBy>

const KEY: Record<GroupBy, string> = {
  day: "strftime('%Y-%m-%d', u.ts / 1000, 'unixepoch')",
  member: "m.email",
  group: "coalesce(g.name, '(no group)')",
  model: "u.model",
  client: "u.client",
}

const UsageRow = z.object({
  key: z.string(),
  requests: z.number(),
  members: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
  blocked: z.number(),
})
export type UsageRow = z.infer<typeof UsageRow>
const AdoptionRow = z.object({ day: z.string(), activeMembers: z.number() })
const CodingRow = z.object({
  member: z.string(),
  linesAdded: z.number(),
  linesRemoved: z.number(),
  linesAccepted: z.number(),
  commits: z.number(),
  costUsd: z.number(),
  costPerCommit: z.number().nullable(),
  costPerAcceptedLine: z.number().nullable(),
})

export function usageReport(db: Db, options: { since: number; until: number; groupBy: GroupBy }) {
  const joinGroups =
    options.groupBy === "group" ? "LEFT JOIN usage_groups ug ON ug.usage_id = u.id LEFT JOIN groups g ON g.id = ug.group_id" : ""
  const rows = db
    .prepare(
      `SELECT ${KEY[options.groupBy]} AS key, count(*) AS requests, count(DISTINCT u.member_id) AS members,
              sum(u.input_tokens) AS inputTokens, sum(u.output_tokens) AS outputTokens, round(sum(u.cost_usd), 6) AS costUsd,
              sum(CASE WHEN u.verdict LIKE 'blocked%' THEN 1 ELSE 0 END) AS blocked
       FROM usage u LEFT JOIN members m ON m.id = u.member_id ${joinGroups}
       WHERE u.ts >= ? AND u.ts < ? GROUP BY key ORDER BY key`,
    )
    .all(options.since, options.until)
  return many(UsageRow, rows)
}

export function adoption(db: Db, options: { since: number; until: number }) {
  const total = CountRow.parse(db.prepare("SELECT count(*) AS n FROM members WHERE status = 'active'").get()).n
  const days = many(AdoptionRow, db
    .prepare(
      `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, count(DISTINCT member_id) AS activeMembers
       FROM usage WHERE ts >= ? AND ts < ? GROUP BY day ORDER BY day`,
    )
    .all(options.since, options.until))
  return { activeSeats: total, days }
}

export const CodingEventSchema = z.object({
  sessionId: z.string().max(200).default(""),
  linesAdded: z.number().int().min(0).max(1_000_000).default(0),
  linesRemoved: z.number().int().min(0).max(1_000_000).default(0),
  linesAccepted: z.number().int().min(0).max(1_000_000).default(0),
  commits: z.number().int().min(0).max(10_000).default(0),
})

export function recordCodingEvent(db: Db, member: Member, input: unknown) {
  const event = CodingEventSchema.parse(input)
  db.prepare(
    "INSERT INTO coding_events (id, ts, member_id, session_id, lines_added, lines_removed, lines_accepted, commits) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(newId("cev"), now(), member.id, event.sessionId, event.linesAdded, event.linesRemoved, event.linesAccepted, event.commits)
}

export function codingReport(db: Db, options: { since: number; until: number }) {
  const rows = db
    .prepare(
      `SELECT m.email AS member,
              coalesce(c.lines_added, 0) AS linesAdded, coalesce(c.lines_removed, 0) AS linesRemoved,
              coalesce(c.lines_accepted, 0) AS linesAccepted, coalesce(c.commits, 0) AS commits,
              round(coalesce(s.cost, 0), 6) AS costUsd,
              CASE WHEN coalesce(c.commits, 0) > 0 THEN round(coalesce(s.cost, 0) / c.commits, 6) END AS costPerCommit,
              CASE WHEN coalesce(c.lines_accepted, 0) > 0 THEN round(coalesce(s.cost, 0) / c.lines_accepted, 6) END AS costPerAcceptedLine
       FROM members m
       LEFT JOIN (SELECT member_id, sum(lines_added) AS lines_added, sum(lines_removed) AS lines_removed,
                         sum(lines_accepted) AS lines_accepted, sum(commits) AS commits
                  FROM coding_events WHERE ts >= ? AND ts < ? GROUP BY member_id) c ON c.member_id = m.id
       LEFT JOIN (SELECT member_id, sum(cost_usd) AS cost FROM usage WHERE ts >= ? AND ts < ? GROUP BY member_id) s ON s.member_id = m.id
       WHERE c.member_id IS NOT NULL OR s.member_id IS NOT NULL ORDER BY m.email`,
    )
    .all(options.since, options.until, options.since, options.until)
  return many(CodingRow, rows)
}

export function toCsv(rows: readonly object[]) {
  const first = rows[0]
  if (!first) return ""
  const columns = Object.keys(first)
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)
    if (typeof value !== "number" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [columns.join(","), ...rows.map((row) => {
      const values = new Map(Object.entries(row))
      return columns.map((column) => cell(values.get(column))).join(",")
    })].join("\n") + "\n"
}
