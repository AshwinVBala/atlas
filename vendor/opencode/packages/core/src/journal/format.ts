export * as JournalFormat from "./format.js"

import { randomBytes } from "node:crypto"
import { Journal } from "@opencode/schema/journal"
import { ImportedMcp } from "../imported/mcp.js"
import { Token } from "../util/token.js"

/**
 * The journal on disk: `.seyali/journal/YYYY-MM.md`, one Markdown file a month. Each entry is a `<!-- journal {...} -->`
 * line holding its id, time, type, session, refs and proof, then a `###` heading and the body. People can edit the
 * heading and body; the comment line keeps the entry's identity, so edits, merges and the apps find it again.
 */

export const DIRECTORY = ".seyali/journal"
/** Present while the person has the journal off for this folder. It goes with the folder, so a cloud copy stays off too. */
export const OFF_MARKER = `${DIRECTORY}/.off`
export const OFF_TEXT = "The journal is off for this folder. Turn it on in Settings, Journal.\n"
/** The line `.git/info/exclude` holds while the journal stays out of git. */
export const EXCLUDE_LINE = "/.seyali/journal/"
const EXCLUDE_COMMENT = "# Seyali Agent journal, kept out of git (Settings, Journal, Include in git)"

export const LABELS: Record<Journal.Type, string> = {
  decision: "Decision",
  "dead-end": "Dead end",
  assumption: "Assumption",
  question: "Open question",
  verification: "Verification",
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

export type Entry = Journal.Entry

export interface Draft {
  readonly type: Journal.Type
  readonly title: string
  readonly body: string
  readonly refs?: ReadonlyArray<string>
  readonly session?: string
  readonly proof?: Journal.Proof
}

export const newID = () => `j${randomBytes(5).toString("hex")}`

/** `2026-12` for a time. */
export const month = (time: Date) => time.toISOString().slice(0, 7)

export const fileFor = (time: Date) => `${DIRECTORY}/${month(time)}.md`

export function header(monthKey: string) {
  const [year, number] = monthKey.split("-")
  const name = MONTHS[Number(number) - 1] ?? monthKey
  return `# Agent journal, ${name} ${year}\n\nWritten by Seyali Agent as it works: decisions, dead ends, assumptions, open questions and checks. Edit any entry; keep its journal comment line above it.\n`
}

const stamp = (time: string) => `${time.slice(0, 10)} ${time.slice(11, 16)} UTC`

interface Meta {
  readonly id: string
  readonly time: string
  readonly type: Journal.Type
  readonly session?: string
  readonly refs?: ReadonlyArray<string>
  readonly proof?: Journal.Proof
  readonly resolved?: boolean
}

export function renderEntry(entry: Entry) {
  const meta: Meta = {
    id: entry.id,
    time: entry.time,
    type: entry.type,
    ...(entry.session ? { session: entry.session } : {}),
    ...(entry.refs.length ? { refs: entry.refs } : {}),
    ...(entry.proof ? { proof: entry.proof } : {}),
    ...(entry.resolved ? { resolved: true } : {}),
  }
  const lines = [
    `<!-- journal ${JSON.stringify(meta).replaceAll("--", "-\\u002d")} -->`,
    `### ${LABELS[entry.type]}${entry.resolved ? " (answered)" : ""}, ${stamp(entry.time)}: ${oneLine(entry.title)}`,
  ]
  if (entry.proof) lines.push("", ...proofLines(entry.proof))
  if (entry.body.trim()) lines.push("", entry.body.trim())
  if (entry.refs.length) lines.push("", `Refs: ${entry.refs.join(", ")}`)
  return `${lines.join("\n")}\n`
}

function proofLines(proof: Journal.Proof) {
  const exit = proof.exit === null ? "no exit code" : `exit ${proof.exit}`
  const excerpt = proof.excerpt.trim().split("\n")
  return [`> Ran \`${oneLine(proof.command)}\`, ${exit}${excerpt[0] ? `: ${excerpt[0]}` : ""}`, ...excerpt.slice(1).map((line) => `> ${line}`)]
}

export function renderFile(monthKey: string, entries: ReadonlyArray<Entry>) {
  return [header(monthKey), ...entries.toSorted(byTime).map(renderEntry)].join("\n")
}

const META = /^<!-- journal (\{.*\}) -->\s*$/
const HEADING = /^###\s+(.*)$/

/** Entries in one month's file. Text the person wrote outside entries is left alone on disk, and ignored here. */
export function parseFile(text: string, file: string): Entry[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const entries: Entry[] = []
  let index = 0
  while (index < lines.length) {
    const match = lines[index].match(META)
    if (!match) {
      index++
      continue
    }
    const meta = decodeMeta(match[1])
    let end = index + 1
    while (end < lines.length && !META.test(lines[end])) end++
    if (meta) entries.push(parseBlock(meta, lines.slice(index + 1, end), file))
    index = end
  }
  return entries
}

function decodeMeta(json: string): Meta | undefined {
  try {
    const value: unknown = JSON.parse(json)
    if (typeof value !== "object" || value === null) return
    const record = value as Record<string, unknown>
    if (typeof record.id !== "string" || typeof record.time !== "string") return
    const type = Object.hasOwn(LABELS, String(record.type)) ? (record.type as Journal.Type) : "decision"
    const proof = record.proof as Record<string, unknown> | undefined
    return {
      id: record.id,
      time: record.time,
      type,
      ...(typeof record.session === "string" ? { session: record.session } : {}),
      ...(Array.isArray(record.refs) ? { refs: record.refs.filter((ref): ref is string => typeof ref === "string") } : {}),
      ...(proof && typeof proof.command === "string"
        ? {
            proof: {
              command: proof.command,
              exit: typeof proof.exit === "number" ? proof.exit : null,
              excerpt: typeof proof.excerpt === "string" ? proof.excerpt : "",
              ...(typeof proof.call === "string" ? { call: proof.call } : {}),
            },
          }
        : {}),
      ...(record.resolved === true ? { resolved: true } : {}),
    }
  } catch {
    return
  }
}

function parseBlock(meta: Meta, lines: string[], file: string): Entry {
  let cursor = 0
  while (cursor < lines.length && !lines[cursor].trim()) cursor++
  const heading = lines[cursor]?.match(HEADING)
  let title = ""
  if (heading) {
    const text = heading[1]
    const colon = text.indexOf(": ")
    title = colon === -1 ? text : text.slice(colon + 2)
    cursor++
  }
  while (cursor < lines.length && !lines[cursor].trim()) cursor++
  if (meta.proof && lines[cursor]?.startsWith("> Ran `")) while (cursor < lines.length && lines[cursor].startsWith(">")) cursor++
  const rest = lines.slice(cursor)
  // The trailing refs line is rendered from the comment; the comment keeps them.
  const last = rest.findLastIndex((line) => line.trim() !== "")
  if (last !== -1 && rest[last].startsWith("Refs: ")) rest.splice(last)
  return {
    id: meta.id,
    time: meta.time,
    type: meta.type,
    title: title.trim(),
    body: rest.join("\n").trim(),
    refs: [...(meta.refs ?? [])],
    ...(meta.session ? { session: meta.session } : {}),
    ...(meta.proof ? { proof: meta.proof } : {}),
    ...(meta.resolved ? { resolved: true } : {}),
    file,
  }
}

export const byTime = (left: Entry, right: Entry) => left.time.localeCompare(right.time) || left.id.localeCompare(right.id)

/**
 * Merges two versions of one month's file entry by entry: every entry of either side is kept, and an entry both sides
 * hold keeps the `primary` side's text. Used when the cloud and the computer both wrote to the journal.
 */
export function mergeFiles(monthKey: string, primary: string, other: string, file: string) {
  const mine = parseFile(primary, file)
  const ids = new Set(mine.map((entry) => entry.id))
  return renderFile(monthKey, [...mine, ...parseFile(other, file).filter((entry) => !ids.has(entry.id))])
}

// Scrubbing

const SECRET_NAME = /(token|secret|password|passwd|pwd|api[-_]?key|apikey|auth|credential|bearer|private[-_]?key|access[-_]?key)/i
const KNOWN_KEY = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[abprs]-[\w-]{10,}|sk-[\w-]{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*)/g
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g
const ASSIGNMENT = /\b([A-Za-z_][\w.-]*)(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\3/g
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):([^\s/@]+)@/gi

/**
 * Hides secret values in journal text: keys with a known shape, private keys, bearer tokens, passwords in URLs and
 * `name=value` or `name: value` where the name says it is a secret. Commit hashes and file paths stay.
 */
export function scrub(text: string) {
  return text
    .replace(PRIVATE_KEY, "[hidden private key]")
    .replace(KNOWN_KEY, "[hidden]")
    .replace(BEARER, "$1 [hidden]")
    .replace(URL_PASSWORD, "$1:[hidden]@")
    .replace(ASSIGNMENT, (whole, name: string, separator: string, quote: string, value: string) =>
      SECRET_NAME.test(name) && value !== "[hidden]" ? `${name}${separator}${quote}[hidden]${quote}` : whole,
    )
}

/** A command line with secret flags and values hidden, using the engine's redaction for imported commands. */
export function scrubCommand(command: string) {
  const parts = command.trim().split(/\s+/).filter(Boolean)
  // The imported-setup redaction hides `--token value`, `NAME=value` and key-shaped values; text scrubbing does the rest.
  return scrub(parts.length ? ImportedMcp.redact(parts).replaceAll('"', "") : command)
}

// Near-duplicates

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((word) => word.length > 2),
  )

/** Share of words two texts have in common, from 0 to 1. */
export function similarity(left: string, right: string) {
  const a = words(left)
  const b = words(right)
  if (a.size === 0 || b.size === 0) return left.trim().toLowerCase() === right.trim().toLowerCase() ? 1 : 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / (a.size + b.size - shared)
}

/** An earlier entry the draft repeats: the same type and a title, or title and body, that say nearly the same. */
export function duplicateOf(draft: Draft, recent: ReadonlyArray<Entry>) {
  return recent.findLast(
    (entry) =>
      entry.type === draft.type &&
      !entry.resolved &&
      (similarity(entry.title, draft.title) >= 0.7 || similarity(`${entry.title} ${entry.body}`, `${draft.title} ${draft.body}`) >= 0.8),
  )
}

/** The entry with the draft merged in: a body or refs it adds are appended, and a newer proof replaces the old. */
export function merge(entry: Entry, draft: Draft): Entry {
  const body = draft.body.trim()
  const addsBody = body !== "" && similarity(entry.body, body) < 0.8 && !entry.body.includes(body)
  return {
    ...entry,
    body: addsBody ? `${entry.body.trim()}\n\n${body}`.trim() : entry.body,
    refs: [...new Set([...entry.refs, ...(draft.refs ?? [])])],
    ...(draft.proof ? { proof: draft.proof } : {}),
  }
}

// Digest

/**
 * Tokens the journal digest may take in a request: 2% of the model's window, from 120 to 3,000. A 16k window gets
 * about 320 tokens, a 200k window 3,000. A model with no known window gets 1,500.
 */
export function budget(window: number) {
  if (!(window > 0)) return 1_500
  return Math.min(3_000, Math.max(120, Math.floor(window * 0.02)))
}

const WEIGHT: Record<Journal.Type, number> = {
  question: 5,
  "dead-end": 4,
  decision: 3,
  assumption: 2,
  verification: 1,
}

/** Most relevant first: open questions, then dead ends, decisions, assumptions and checks, newer before older. */
export function rank(entries: ReadonlyArray<Entry>, now: Date) {
  const score = (entry: Entry) => {
    const age = Math.max(0, now.getTime() - Date.parse(entry.time)) / 86_400_000
    const weight = entry.type === "question" && entry.resolved ? 0.5 : WEIGHT[entry.type]
    return weight / (1 + age / 7)
  }
  return entries.toSorted((left, right) => score(right) - score(left) || right.time.localeCompare(left.time))
}

const DIGEST_INTRO =
  "Your journal for this project, most relevant first. These are earlier sessions' decisions, dead ends, assumptions, open questions and checks. Follow them unless the person says otherwise, don't retry a dead end without a new reason, and ask about open questions when they matter. Search older entries with journal_search."

function digestLine(entry: Entry, detail: boolean) {
  const date = entry.time.slice(0, 10)
  const label = entry.type === "question" && entry.resolved ? "Answered question" : LABELS[entry.type]
  const base = `- ${date} ${label}: ${oneLine(entry.title)}`
  const proof = entry.proof ? ` (\`${oneLine(entry.proof.command)}\`, exit ${entry.proof.exit ?? "none"})` : ""
  if (!detail || !entry.body.trim()) return `${base}${proof}`
  const body = oneLine(entry.body)
  return `${base}${proof}. ${body.length > 240 ? `${body.slice(0, 237)}...` : body}`
}

/**
 * The digest for a model with `window` tokens: whole lines while they fit, details only where the budget allows,
 * and a count of what was left out. Undefined when there is nothing to show.
 */
export function digest(entries: ReadonlyArray<Entry>, window: number, now: Date) {
  if (entries.length === 0) return
  const tokens = budget(window)
  // Small windows get one line an entry; larger ones get the reason too.
  const detail = tokens >= 600
  const lines: string[] = []
  let used = Token.estimate(DIGEST_INTRO)
  const ranked = rank(entries, now)
  let shown = 0
  for (const entry of ranked) {
    const line = digestLine(entry, detail)
    const size = Token.estimate(line) + 1
    if (used + size > tokens) {
      if (detail) {
        const short = digestLine(entry, false)
        const shortSize = Token.estimate(short) + 1
        if (used + shortSize <= tokens) {
          lines.push(short)
          used += shortSize
          shown++
        }
      }
      continue
    }
    lines.push(line)
    used += size
    shown++
  }
  if (shown === 0) return
  const more = entries.length - shown
  return [DIGEST_INTRO, ...lines, ...(more > 0 ? [`- ${more} older entries in ${DIRECTORY}/.`] : [])].join("\n")
}

export const GUIDANCE = [
  "Keep this project's journal with the journal tool. It records why, not what: the diff already shows what changed.",
  "Write one short entry, without being asked, when you:",
  "- choose between approaches (decision, with the reason);",
  "- give up on an approach (dead-end, with why it failed);",
  "- act on something you could not confirm (assumption);",
  "- need the person to decide or answer (question), and when you end a turn or hand off with questions open;",
  "- run a check that proves something works (verification: pass the command; the tool attaches the real exit code and output).",
  "Skip routine steps. Never copy the chat, restate the diff or include secret values. A few entries a turn at most.",
].join("\n")

/** Search: entries matching every word of the query in their title, body, refs or proof, newest first. */
export function search(entries: ReadonlyArray<Entry>, query: string) {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.replace(/^["']|["']$/g, ""))
    .filter(Boolean)
  if (terms.length === 0) return entries.toSorted(byTime).toReversed()
  const scored = entries.flatMap((entry) => {
    const title = entry.title.toLowerCase()
    const text = [entry.body, entry.refs.join(" "), entry.proof?.command ?? "", entry.proof?.excerpt ?? "", LABELS[entry.type]]
      .join(" ")
      .toLowerCase()
    if (!terms.every((term) => title.includes(term) || text.includes(term))) return []
    return [{ entry, score: terms.filter((term) => title.includes(term)).length }]
  })
  return scored.toSorted((left, right) => right.score - left.score || right.entry.time.localeCompare(left.entry.time)).map((item) => item.entry)
}

// .git/info/exclude

/** The exclude file's text with the journal listed once. */
export function withExclude(text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  if (lines.some((line) => line.trim() === EXCLUDE_LINE)) return text
  const base = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`
  return `${base}${EXCLUDE_COMMENT}\n${EXCLUDE_LINE}\n`
}

/** The exclude file's text without the journal line or the comment written with it. */
export function withoutExclude(text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const kept = lines.filter((line) => line.trim() !== EXCLUDE_LINE && line.trim() !== EXCLUDE_COMMENT)
  return kept.join("\n")
}

function oneLine(text: string) {
  return text.replace(/\s+/g, " ").trim()
}
