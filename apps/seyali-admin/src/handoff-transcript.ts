import type { RemoteSessionPending, RemoteSessionReadResult, RemoteSessionTranscriptMessage, RemoteSessionTranscriptPart } from "@openwork/types/automations"
import { z } from "zod"
import { isRecord, record, text } from "./json.ts"

const TEXT_LIMIT = 20_000
const REASONING_LIMIT = 4_000
const TOOL_FIELD_LIMIT = 2_000
const PARTS_LIMIT = 200
const TOOL_CALLS_LIMIT = 200
const TOOL_BUDGET_BYTES = 64 * 1024
const PAGE_BUDGET_BYTES = 224 * 1024
const ERROR_LIMIT = 2_000
const STEP_LIMIT = 120
export const PENDING_ITEMS_LIMIT = 5

const Time = z.object({ created: z.number().optional(), completed: z.number().optional() }).default({})
const Failure = z.object({ type: z.string().optional(), message: z.string().default("") })

export const EngineMessage = z.object({
  id: z.string().min(1),
  type: z.string(),
  text: z.string().optional(),
  time: Time,
  content: z.array(z.unknown()).optional(),
  error: Failure.nullish(),
  outcome: z.string().optional(),
})
export type EngineMessage = z.infer<typeof EngineMessage>

const ToolPart = z.object({
  type: z.literal("tool"),
  id: z.string(),
  name: z.string(),
  state: z.object({ status: z.string(), input: z.unknown().optional(), content: z.array(z.unknown()).optional(), error: Failure.nullish() }).optional(),
  time: z.object({ created: z.number().optional(), completed: z.number().optional() }).optional(),
})
type ToolPart = z.infer<typeof ToolPart>
const ProsePart = z.object({ type: z.enum(["text", "reasoning"]), text: z.string() })
type Part = { kind: "text"; text: string } | { kind: "reasoning"; text: string } | { kind: "tool"; tool: ToolPart }

export const PermissionRow = z.object({
  id: z.string().min(1),
  sessionID: z.string().optional(),
  action: z.string().default(""),
  resources: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})
export type PermissionRow = z.infer<typeof PermissionRow>

const FormOption = z.object({ label: z.string(), value: z.string().optional(), description: z.string().optional() })
const FormField = z.object({
  key: z.string(),
  type: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  hidden: z.boolean().optional(),
  default: z.unknown().optional(),
  options: z.array(FormOption).optional(),
  custom: z.boolean().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  when: z.array(z.object({ key: z.string(), op: z.string(), value: z.unknown() })).optional(),
})
export const FormRow = z.object({ id: z.string().min(1), sessionID: z.string().optional(), title: z.string().optional(), fields: z.array(FormField).min(1) })
type FormRow = z.infer<typeof FormRow>

export type Status = "running" | "waiting" | "idle" | "error"
type WireError = { code: string; message: string }
type Question = { header: string; question: string; options: { label: string; description: string }[]; multiple: boolean; custom: boolean }
type FieldMap = { key: string; type: "text" | "boolean" | "number" | "integer"; multiple: boolean; values: Map<string, string>; minimum: number | undefined; maximum: number | undefined; when: { key: string; equal: boolean; value: unknown }[] }
export type Form = { pending: RemoteSessionPending; fields: FieldMap[]; preset: Record<string, unknown>; answerable: boolean }

export class Refusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function parseMessages(rows: readonly unknown[]) {
  return rows.flatMap((row) => {
    const parsed = EngineMessage.safeParse(row)
    return parsed.success ? [parsed.data] : []
  })
}

function parts(message: EngineMessage): Part[] {
  return (message.content ?? []).flatMap((item): Part[] => {
    const tool = ToolPart.safeParse(item)
    if (tool.success) return [{ kind: "tool", tool: tool.data }]
    const prose = ProsePart.safeParse(item)
    if (prose.success) return [{ kind: prose.data.type, text: prose.data.text }]
    return []
  })
}

const visible = (messages: readonly EngineMessage[]) => messages.filter((message) => message.type === "user" || message.type === "assistant")

function replyText(message: EngineMessage) {
  return parts(message)
    .flatMap((part) => (part.kind === "text" && part.text.trim() ? [part.text.trim()] : []))
    .join("\n\n")
}

function hasOutput(message: EngineMessage) {
  return parts(message).some((part) => part.kind === "tool" || part.text.trim() !== "")
}

function classify(error: { type?: string | undefined; message: string }): WireError {
  const words = `${error.type ?? ""} ${error.message}`
  if (error.type === "ProviderAuthError" || /invalid\s+api\s+key|authentication\s+failed|unauthori[sz]ed|\b401\b/i.test(words))
    return { code: "provider_auth_failed", message: "The model provider rejected its credentials." }
  return { code: "execution_failed", message: (error.message || "The agent stopped with an error.").slice(0, ERROR_LIMIT) }
}

type SessionState = {
  status: Status
  waitingFor: "permission" | "question" | null
  finalText: string | null
  error: WireError | null
  messageCount: number
  lastUserMessageId: string | null
  replied: boolean
}

export function sessionState(messages: readonly EngineMessage[], running: boolean, waitingFor: "permission" | "question" | null): SessionState {
  const shown = visible(messages)
  let lastUser = -1
  messages.forEach((message, index) => {
    if (message.type === "user") lastUser = index
  })
  const turn = lastUser >= 0 ? messages.slice(lastUser + 1) : messages
  const replies = turn.filter((message) => message.type === "assistant")
  let failure: WireError | null = null
  const failed = [...replies].reverse().find((reply) => reply.error)
  if (failed?.error) failure = classify(failed.error)
  for (const message of turn) {
    if (message.type !== "idle") continue
    failure = message.outcome === "failed" ? classify(message.error ?? { message: "The agent stopped with an error." }) : null
  }
  const base = { messageCount: shown.length, lastUserMessageId: lastUser >= 0 ? (messages[lastUser]?.id ?? null) : null, replied: replies.some(hasOutput) }
  if (failure && !running) return { ...base, status: "error", waitingFor: null, finalText: null, error: failure }
  if (running && waitingFor) return { ...base, status: "waiting", waitingFor, finalText: null, error: null }
  if (running) return { ...base, status: "running", waitingFor: null, finalText: null, error: null }
  const finalText = [...replies].reverse().map(replyText).find((value) => value !== "") ?? null
  return { ...base, status: "idle", waitingFor: null, finalText: finalText === null ? null : finalText.slice(0, TEXT_LIMIT), error: null }
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function bounded(value: string | null) {
  if (value === null) return { value: null, cut: false }
  return value.length > TOOL_FIELD_LIMIT ? { value: value.slice(0, TOOL_FIELD_LIMIT), cut: true } : { value, cut: false }
}

function toolOutput(tool: ToolPart) {
  return (tool.state?.content ?? [])
    .flatMap((item) => {
      const value = text(record(item).text)
      return record(item).type === "text" && value ? [value] : []
    })
    .join("\n")
}

function toolCall(tool: ToolPart) {
  const input = tool.state?.input === undefined ? null : JSON.stringify(tool.state.input)
  const output = toolOutput(tool)
  const cutInput = bounded(input)
  const cutOutput = bounded(output === "" ? null : output)
  const cutError = bounded(tool.state?.error?.message ?? null)
  return {
    id: tool.id.slice(0, 240),
    name: tool.name.slice(0, 240),
    status: (tool.state?.status ?? "pending").slice(0, 60),
    input: cutInput.value,
    output: cutOutput.value,
    error: cutError.value,
    truncated: cutInput.cut || cutOutput.cut || cutError.cut,
  }
}
type ToolCall = ReturnType<typeof toolCall>

function withinBudget(call: ToolCall, budget: { left: number }): ToolCall {
  const size = bytes(call)
  if (size > budget.left) {
    budget.left = 0
    return { ...call, input: null, output: null, error: null, truncated: call.truncated || call.input !== null || call.output !== null || call.error !== null }
  }
  budget.left -= size
  return call
}

const millis = (value: number | undefined) => (value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null)

export function transcriptMessage(message: EngineMessage): RemoteSessionTranscriptMessage {
  if (message.type === "user") {
    const trimmed = (message.text ?? "").trim()
    const kept = trimmed.slice(0, TEXT_LIMIT)
    const created = millis(message.time.created)
    return { id: message.id.slice(0, 240), role: "user", createdAt: created && created > 0 ? created : null, text: kept, truncated: trimmed.length > TEXT_LIMIT, toolCalls: [], error: null, parts: kept ? [{ type: "text", text: kept }] : [], completedAt: null }
  }
  const all = parts(message)
  const tools = all.flatMap((part) => (part.kind === "tool" ? [part.tool] : []))
  const callBudget = { left: TOOL_BUDGET_BYTES }
  const calls = tools.slice(0, TOOL_CALLS_LIMIT).map((tool) => withinBudget(toolCall(tool), callBudget))
  const partBudget = { left: TOOL_BUDGET_BYTES }
  let prose = TEXT_LIMIT
  const wire: RemoteSessionTranscriptPart[] = []
  for (const part of all) {
    if (wire.length >= PARTS_LIMIT) break
    if (part.kind === "tool") {
      wire.push({ type: "tool", ...withinBudget(toolCall(part.tool), partBudget) })
      continue
    }
    if (!part.text.trim()) continue
    const kept = part.text.slice(0, Math.max(0, Math.min(part.kind === "text" ? TEXT_LIMIT : REASONING_LIMIT, prose)))
    prose -= kept.length
    wire.push(part.kind === "text" ? { type: "text", text: kept } : { type: "reasoning", text: kept })
  }
  const reply = replyText(message)
  return {
    id: message.id.slice(0, 240),
    role: "assistant",
    createdAt: millis(message.time.created),
    text: reply.slice(0, TEXT_LIMIT),
    truncated: reply.length > TEXT_LIMIT || tools.length > TOOL_CALLS_LIMIT,
    toolCalls: calls,
    error: message.error ? classify(message.error) : null,
    parts: wire,
    completedAt: millis(message.time.completed),
  }
}

export function transcriptPage(input: {
  messages: readonly EngineMessage[]
  from: "start" | "end"
  cursor: string | null
  limit: number
  title: string | null
  running: boolean
  pendingItems: readonly RemoteSessionPending[]
  completeHistory: boolean
}): RemoteSessionReadResult {
  const shown = visible(input.messages)
  const limit = Math.min(Math.max(input.limit, 1), 100)
  let cursorIndex = -1
  if (input.cursor !== null) {
    cursorIndex = shown.findIndex((message) => message.id === input.cursor)
    if (cursorIndex < 0) throw new Refusal("invalid_cursor", `No message ${input.cursor} in this session; read again without a cursor.`)
  }
  const forward = input.from === "start"
  const page: RemoteSessionTranscriptMessage[] = []
  let used = 0
  let index = forward ? (input.cursor !== null ? cursorIndex + 1 : 0) : input.cursor !== null ? cursorIndex - 1 : shown.length - 1
  for (; index >= 0 && index < shown.length && page.length < limit; index += forward ? 1 : -1) {
    const current = shown[index]
    if (!current) break
    const mapped = transcriptMessage(current)
    const size = bytes(mapped)
    if (page.length > 0 && used + size > PAGE_BUDGET_BYTES) break
    page.push(mapped)
    used += size
  }
  const more = index >= 0 && index < shown.length
  if (!forward) page.reverse()
  const pending = input.running ? (input.pendingItems[0] ?? null) : null
  const state = sessionState(input.messages, input.running, pending?.kind ?? null)
  return {
    historyScope: input.completeHistory ? "full" : "context",
    title: input.title === null ? null : input.title.slice(0, 240),
    status: state.status,
    waitingFor: state.status === "waiting" ? state.waitingFor : null,
    lastError: state.error,
    messageCount: shown.length,
    from: input.from,
    messages: page,
    nextCursor: more && page.length ? (forward ? (page.at(-1)?.id ?? null) : (page[0]?.id ?? null)) : null,
    pending,
    pendingItems: input.pendingItems.slice(0, PENDING_ITEMS_LIMIT),
  }
}

function stepSentence(tool: ToolPart) {
  const name = tool.name.trim()
  if (!name) return null
  const input = record(tool.state?.input)
  const field = (...names: string[]) => {
    for (const key of names) {
      const value = text(input[key])?.trim()
      if (value) return value
    }
    return null
  }
  const capitalized = (value: string) => `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`
  const lower = name.toLowerCase()
  if (lower === "bash" || lower === "shell") return `Ran ${field("description") ? capitalized(field("description") ?? "") : "a command"}`
  if (["read", "write", "edit", "multiedit", "patch"].includes(lower)) {
    const verb = lower === "read" ? "Read" : lower === "write" ? "Wrote" : "Edited"
    const file = field("filePath", "path", "file")
    return file ? `${verb} ${file.split("/").at(-1) ?? file}` : `${verb} a file`
  }
  if (lower === "grep" || lower === "glob") {
    const pattern = field("pattern", "query")
    return pattern ? `Searched for "${pattern}"` : "Searched files"
  }
  if (lower === "todowrite" || lower === "todoread") return "Updated the plan"
  if (lower === "task") {
    const description = field("description")
    return description ? `Asked a helper to ${description.slice(0, 1).toLowerCase()}${description.slice(1)}` : "Asked a helper"
  }
  return `Used ${name}`
}

export function latestStep(messages: readonly EngineMessage[]) {
  for (const message of [...messages].reverse()) {
    if (message.type === "user") return null
    if (message.type !== "assistant") continue
    for (const part of parts(message).reverse()) {
      if (part.kind !== "tool") continue
      const sentence = stepSentence(part.tool)
      if (!sentence) continue
      const line = sentence.split(/\s+/).join(" ")
      return line.length > STEP_LIMIT ? `${line.slice(0, STEP_LIMIT - 1)}…` : line
    }
  }
  return null
}

const PERMISSION_TITLES: Record<string, string> = {
  bash: "Run a command",
  shell: "Run a command",
  edit: "Edit files",
  write: "Write files",
  read: "Read files",
  webfetch: "Fetch a web page",
  websearch: "Search the web",
  external_directory: "Use a folder outside the workspace",
  task: "Start a helper",
  doom_loop: "Keep repeating the same step",
}

function words(value: string) {
  const spaced = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_.-]/g, " ").trim().toLowerCase()
  return spaced ? `${spaced.slice(0, 1).toUpperCase()}${spaced.slice(1)}` : "Use a tool"
}

export function permissionPending(row: PermissionRow): RemoteSessionPending {
  const described = text(row.metadata?.description)?.trim() ?? ""
  let command = text(row.metadata?.command)?.trim() || null
  if (!command && (row.action === "bash" || row.action === "shell")) command = row.resources[0]?.trim() || null
  const detail = described || row.resources.filter((resource) => resource !== command).join(", ")
  return {
    kind: "permission",
    requestId: row.id.slice(0, 240),
    title: (PERMISSION_TITLES[row.action] ?? words(row.action)).slice(0, 240),
    detail: detail.slice(0, 2_000),
    ...(command ? { command: command.slice(0, 2_000) } : {}),
  }
}

function formValue(value: unknown) {
  if (typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

export function formPending(row: FormRow): Form {
  const requestId = row.id.slice(0, 240)
  const preset: Record<string, unknown> = {}
  const asked = row.fields.filter((field) => field.type !== "external" && field.hidden !== true)
  const external = row.fields.find((field) => field.type === "external")
  for (const field of row.fields) if (field.hidden === true && field.default !== undefined && formValue(field.default)) preset[field.key] = field.default
  if (external || asked.length === 0) {
    const title = external?.title ?? row.title ?? ""
    return {
      pending: { kind: "question", requestId, questions: [{ header: title.slice(0, 240), question: external ? "This step opens a link, so it can't be answered from here." : "This step can't be answered from here.", options: [], multiple: false, custom: false }] },
      fields: [],
      preset: {},
      answerable: false,
    }
  }
  const fields = asked.slice(0, 10)
  const questions: Question[] = fields.map((field) => {
    const options =
      field.type === "boolean"
        ? [{ label: "Yes", description: "" }, { label: "No", description: "" }]
        : (field.options ?? []).filter((option) => option.label !== "").slice(0, 50).map((option) => ({ label: option.label.slice(0, 240), description: (option.description ?? "").slice(0, 1_000) }))
    const custom = field.type === "boolean" ? false : field.type === "number" || field.type === "integer" ? true : field.custom !== false
    return { header: (field.title ?? "").slice(0, 240), question: (field.description ?? field.title ?? "").slice(0, 2_000), options, multiple: field.type === "multiselect", custom }
  })
  const mapped: FieldMap[] = fields.map((field) => ({
    key: field.key,
    type: field.type === "boolean" || field.type === "number" || field.type === "integer" ? field.type : "text",
    multiple: field.type === "multiselect",
    values: new Map((field.options ?? []).flatMap((option) => (option.value === undefined ? [] : [[option.label, option.value]]))),
    minimum: field.minimum,
    maximum: field.maximum,
    when: (field.when ?? []).map((condition) => ({ key: condition.key, equal: condition.op === "eq", value: condition.value })),
  }))
  return { pending: { kind: "question", requestId, questions }, fields: mapped, preset, answerable: true }
}

export function answerRefusal(questions: readonly Question[], answers: readonly (readonly string[])[]) {
  if (answers.length !== questions.length) return `Expected ${questions.length} answer${questions.length === 1 ? "" : "s"}, one per question, got ${answers.length}.`
  for (const [index, question] of questions.entries()) {
    const answer = answers[index] ?? []
    if (answer.length === 0) return `Question ${index + 1} needs an answer.`
    if (!question.multiple && answer.length > 1) return `Question ${index + 1} takes one answer.`
    const labels = new Set(question.options.map((option) => option.label))
    if (answer.some((value) => !labels.has(value)) && !question.custom) return `Question ${index + 1} does not take that answer; choose one of its options.`
  }
  return null
}

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function formValues(form: Form, answers: readonly (readonly string[])[]) {
  const values: Record<string, unknown> = { ...form.preset }
  for (const [index, field] of form.fields.entries()) {
    const applies = field.when.every((condition) => {
      const value = values[condition.key]
      if (value === undefined) return false
      const matches = Array.isArray(value) ? value.includes(typeof condition.value === "string" ? condition.value : JSON.stringify(condition.value)) : sameValue(value, condition.value)
      return condition.equal ? matches : !matches
    })
    if (!applies) continue
    const given = answers[index] ?? []
    if (field.type === "boolean") {
      values[field.key] = given[0] === "Yes"
      continue
    }
    if (field.type === "number" || field.type === "integer") {
      const number = Number((given[0] ?? "").trim())
      if (!given[0]?.trim() || !Number.isFinite(number)) throw new Refusal("invalid_answer", `Question ${index + 1} takes a number.`)
      if (field.type === "integer" && !Number.isInteger(number)) throw new Refusal("invalid_answer", `Question ${index + 1} takes a whole number.`)
      if (field.minimum !== undefined && number < field.minimum) throw new Refusal("invalid_answer", `Question ${index + 1} must be at least ${field.minimum}.`)
      if (field.maximum !== undefined && number > field.maximum) throw new Refusal("invalid_answer", `Question ${index + 1} must be at most ${field.maximum}.`)
      values[field.key] = number
      continue
    }
    const chosen = given.map((value) => field.values.get(value) ?? value)
    values[field.key] = field.multiple ? chosen : (chosen[0] ?? "")
  }
  return values
}

export function questionsOf(pending: RemoteSessionPending): Question[] {
  return pending.kind === "question" ? pending.questions : []
}

export function isOpenRow(row: unknown, sessionId: string) {
  return isRecord(row) && (row.sessionID === undefined || row.sessionID === sessionId)
}
