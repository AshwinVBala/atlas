import { createHmac, randomBytes } from "node:crypto"
import { availableParallelism } from "node:os"
import { Worker } from "node:worker_threads"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { isRecord, many, one, parseJson, records, type Json } from "./json.ts"
import { KINDS, LABELS, type DetectRequest, type Kind } from "./privacy-detect.ts"
import { keepsNothing } from "./provider-retention.ts"
import { isPlatformProvider, type Provider } from "./providers.ts"
import type { Settings } from "./settings.ts"
import { tenantOf } from "./tenant.ts"

export const PRIVACY_TIMEOUT_MS = 2_000
export const REDACTIONS_HEADER = "x-seyali-redactions"
export const PRIVACY_FAILED = "Seyali couldn't check this request for private details, so it wasn't sent. Try again in a moment. If it keeps happening, send a shorter request or contact support."
export const PRIVACY_INSTRUCTION =
  "Some values in this conversation were replaced with stand-ins that start with SEYALI_ and end in four digits. Each stand-in is a real value the user can see. When you use one, copy it exactly as written, character for character, and never change, shorten, translate or explain it."

export class PrivacyCheckError extends Error {}

export type Detector = (request: DetectRequest, timeoutMs: number) => Promise<Int32Array>

export interface Vault {
  readonly real: ReadonlyMap<string, string>
}

export interface Tally {
  unmatched: number
}

export interface Shielded {
  vault: Vault
  counts: ReadonlyMap<Kind, number>
}

export type PrivacyPlan = { personal: boolean }

export function privacyPlan(db: Db, provider: Provider, settings: Settings): PrivacyPlan | undefined {
  const tenant = tenantOf(db)
  if (tenant?.privacyPaused()) return undefined
  if (keepsNothing(provider.retention)) return undefined
  const internal = !tenant || tenant.kind === "internal"
  if (!internal && !isPlatformProvider(db, provider) && !settings.privacy.ownProviders) return undefined
  return { personal: settings.privacy.hideDetails }
}

const NameRow = z.object({ name: z.string() })

export function memberNames(db: Db) {
  return many(NameRow, db.prepare("SELECT name FROM members WHERE name <> ''").all()).map((row) => row.name)
}

const LOCAL_SECRET_KEY = "privacy_cache_key_secret"
const SecretRow = z.object({ value: z.string() })

function localSecret(db: Db) {
  const existing = one(SecretRow, db.prepare("SELECT value FROM settings WHERE key = ?").get(LOCAL_SECRET_KEY))?.value
  if (existing) return existing
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(LOCAL_SECRET_KEY, randomBytes(32).toString("hex"))
  return one(SecretRow, db.prepare("SELECT value FROM settings WHERE key = ?").get(LOCAL_SECRET_KEY))?.value ?? ""
}

export function cacheKeyHasher(db: Db) {
  const tenant = tenantOf(db)
  if (tenant) return (value: string) => tenant.privacyHash(value)
  return (value: string) => createHmac("sha256", localSecret(db)).update(`prompt_cache_key\u0000${value}`).digest("base64url")
}

export function privacyLog(db: Db, action: string, detail: Record<string, unknown>) {
  const tenant = tenantOf(db)
  if (tenant && tenant.kind !== "internal") tenant.staffLog(action, detail)
  else audit(db, { actor: "guard", action, detail })
}

export function redactionHeader(counts: ReadonlyMap<Kind, number>) {
  const parts = KINDS.flatMap((kind) => {
    const count = counts.get(kind) ?? 0
    return count ? [`${kind}=${count}`] : []
  })
  return parts.length ? parts.join(",") : "none"
}

type Job = { id: number; request: DetectRequest; resolve: (spans: Int32Array) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout; worker?: Worker }

const WORKER_URL = new URL("./privacy-worker.ts", import.meta.url)

export function createDetectorPool(size = Math.max(1, Math.min(4, availableParallelism() - 1))) {
  const idle: Worker[] = []
  const running = new Map<Worker, Job>()
  const queue: Job[] = []
  let live = 0
  let nextId = 1

  const finish = (worker: Worker) => {
    const job = running.get(worker)
    running.delete(worker)
    if (job) clearTimeout(job.timer)
    return job
  }
  const spawn = () => {
    const worker = new Worker(WORKER_URL)
    live++
    let gone = false
    worker.on("message", (message: unknown) => {
      const job = finish(worker)
      if (!job) return
      const spans = isRecord(message) && message.id === job.id && message.spans instanceof Int32Array ? message.spans : undefined
      if (spans) job.resolve(spans)
      else job.reject(new PrivacyCheckError("detection failed"))
      idle.push(worker)
      pump()
    })
    const lost = () => {
      if (gone) return
      gone = true
      live--
      const at = idle.indexOf(worker)
      if (at !== -1) idle.splice(at, 1)
      finish(worker)?.reject(new PrivacyCheckError("detection stopped"))
      pump()
    }
    worker.on("error", lost)
    worker.on("exit", lost)
    worker.unref()
    return worker
  }
  const pump = () => {
    while (queue.length) {
      const worker = idle.pop() ?? (live < size ? spawn() : undefined)
      if (!worker) return
      const job = queue.shift()
      if (!job) {
        idle.push(worker)
        return
      }
      job.worker = worker
      running.set(worker, job)
      worker.postMessage({ id: job.id, ...job.request })
    }
  }
  const detect: Detector = (request, timeoutMs) =>
    new Promise<Int32Array>((resolve, reject) => {
      const job: Job = { id: nextId++, request, resolve, reject }
      job.timer = setTimeout(() => {
        const at = queue.indexOf(job)
        if (at !== -1) queue.splice(at, 1)
        const worker = job.worker
        if (worker && running.get(worker) === job) {
          running.delete(worker)
          void worker.terminate()
        }
        reject(new PrivacyCheckError("detection took too long"))
      }, timeoutMs)
      queue.push(job)
      pump()
    })
  const close = async () => {
    const workers = [...idle, ...running.keys()]
    for (const job of queue.splice(0)) {
      clearTimeout(job.timer)
      job.reject(new PrivacyCheckError("detection stopped"))
    }
    await Promise.all(workers.map((worker) => worker.terminate()))
  }
  return { detect, close }
}

let shared: ReturnType<typeof createDetectorPool> | undefined

export const workerDetector: Detector = (request, timeoutMs) => {
  shared ??= createDetectorPool()
  return shared.detect(request, timeoutMs)
}

type Slot = { text: string; key: string; write: (value: string) => void }

const NOTHING: ReadonlySet<string> = new Set()
const MESSAGE_SKIP: ReadonlySet<string> = new Set(["role", "tool_call_id", "id", "type"])
const PART_SKIP: ReadonlySet<string> = new Set(["type", "image_url", "input_audio", "file_data", "file_id", "url", "data", "detail", "format", "mime_type", "cache_control"])
const MEDIA_PARTS: ReadonlySet<unknown> = new Set(["image_url", "input_audio", "input_image", "image", "audio"])
const CALL_SKIP: ReadonlySet<string> = new Set(["id", "type", "index"])
const SCHEMA_TEXT: ReadonlySet<string> = new Set(["description", "title", "$comment"])
const SCHEMA_VALUES: ReadonlySet<string> = new Set(["default", "examples", "example", "const", "enum"])
const SCHEMA_MAP: ReadonlySet<string> = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"])
const SCHEMA_CHILD: ReadonlySet<string> = new Set([
  "items",
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
  "additionalItems",
  "anyOf",
  "oneOf",
  "allOf",
  "prefixItems",
])

function collect(body: Json) {
  const slots: Slot[] = []
  const finishers: (() => void)[] = []

  const walkValue = (value: unknown, write: (next: string) => void, skip: ReadonlySet<string>, touched?: () => void, key = "") => {
    if (typeof value === "string") {
      slots.push({
        text: value,
        key,
        write: (next) => {
          if (next === value) return
          touched?.()
          write(next)
        },
      })
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walkValue(item, (next) => void (value[index] = next), skip, touched, key))
      return
    }
    if (isRecord(value)) for (const [name, item] of Object.entries(value)) if (!skip.has(name)) walkValue(item, (next) => void (value[name] = next), skip, touched, name)
  }

  const walkArguments = (fn: Json) => {
    const raw = fn.arguments
    if (typeof raw !== "string") return
    let tree: unknown
    try {
      tree = parseJson(raw)
    } catch {
      walkValue(raw, (next) => void (fn.arguments = next), NOTHING)
      return
    }
    const holder: Json = { value: tree }
    let changed = false
    walkValue(holder.value, (next) => void (holder.value = next), NOTHING, () => void (changed = true))
    finishers.push(() => {
      if (changed) fn.arguments = JSON.stringify(holder.value)
    })
  }

  const walkFunction = (fn: Json) => {
    for (const [key, value] of Object.entries(fn)) {
      if (key === "name") continue
      if (key === "arguments") walkArguments(fn)
      else walkValue(value, (next) => void (fn[key] = next), NOTHING, undefined, key)
    }
  }

  const walkCall = (call: Json) => {
    for (const [key, value] of Object.entries(call)) {
      if (CALL_SKIP.has(key)) continue
      if (key === "function" && isRecord(value)) walkFunction(value)
      else walkValue(value, (next) => void (call[key] = next), MESSAGE_SKIP, undefined, key)
    }
  }

  const walkPart = (part: Json) => {
    if (MEDIA_PARTS.has(part.type)) return
    for (const [key, value] of Object.entries(part)) if (!PART_SKIP.has(key)) walkValue(value, (next) => void (part[key] = next), PART_SKIP, undefined, key)
  }

  const walkMessage = (message: Json) => {
    for (const [key, value] of Object.entries(message)) {
      if (MESSAGE_SKIP.has(key)) continue
      if (key === "content" && Array.isArray(value)) {
        for (const part of value) if (isRecord(part)) walkPart(part)
      } else if (key === "tool_calls" && Array.isArray(value)) {
        for (const call of value) if (isRecord(call)) walkCall(call)
      } else if (key === "function_call" && isRecord(value)) walkFunction(value)
      else walkValue(value, (next) => void (message[key] = next), MESSAGE_SKIP, undefined, key)
    }
  }

  const walkSchema = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walkSchema(item)
      return
    }
    if (!isRecord(node)) return
    for (const [key, value] of Object.entries(node)) {
      if (SCHEMA_TEXT.has(key) && typeof value === "string") walkValue(value, (next) => void (node[key] = next), NOTHING)
      else if (SCHEMA_VALUES.has(key)) walkValue(value, (next) => void (node[key] = next), NOTHING)
      else if (SCHEMA_MAP.has(key) && isRecord(value)) for (const child of Object.values(value)) walkSchema(child)
      else if (SCHEMA_CHILD.has(key)) walkSchema(value)
    }
  }

  const walkTool = (tool: Json) => {
    for (const [key, value] of Object.entries(tool)) {
      if (key === "description" && typeof value === "string") walkValue(value, (next) => void (tool[key] = next), NOTHING)
      else if (key === "parameters" || key === "format" || key === "input_schema") walkSchema(value)
    }
  }

  for (const message of records(body.messages)) walkMessage(message)
  for (const tool of records(body.tools)) walkTool(isRecord(tool.function) ? tool.function : isRecord(tool.custom) ? tool.custom : tool)
  for (const fn of records(body.functions)) walkTool(fn)
  if (isRecord(body.response_format) && isRecord(body.response_format.json_schema)) {
    const format = body.response_format.json_schema
    if (typeof format.description === "string") walkValue(format.description, (next) => void (format.description = next), NOTHING)
    walkSchema(format.schema)
  }
  if (body.prediction !== undefined) walkValue(body.prediction, (next) => void (body.prediction = next), PART_SKIP)
  return { slots, finishers }
}

function checkedSpans(spans: Int32Array, slots: Slot[]) {
  if (spans.length % 4 !== 0) throw new PrivacyCheckError("detection answered badly")
  const bySlot = new Map<number, [number, number, Kind][]>()
  let lastSlot = -1
  let lastEnd = 0
  for (let at = 0; at < spans.length; at += 4) {
    const [slot = -1, start = -1, end = -1, kindIndex = -1] = spans.subarray(at, at + 4)
    const kind = KINDS[kindIndex]
    const text = slots[slot]?.text
    if (text === undefined || kind === undefined || start < 0 || end <= start || end > text.length || slot < lastSlot) throw new PrivacyCheckError("detection answered badly")
    if (slot !== lastSlot) lastEnd = 0
    if (start < lastEnd) throw new PrivacyCheckError("detection answered badly")
    lastSlot = slot
    lastEnd = end
    const list = bySlot.get(slot) ?? []
    list.push([start, end, kind])
    bySlot.set(slot, list)
  }
  return bySlot
}

const STAND_IN_LIMIT = 9_999
const DEADLINE_GRACE_MS = 50

export async function protectRequest(
  body: Json,
  options: { personal: boolean; names: readonly string[]; detector: Detector; timeoutMs: number; cacheKey: (value: string) => string },
): Promise<Shielded> {
  delete body.metadata
  delete body.store
  if (typeof body.prompt_cache_key === "string") body.prompt_cache_key = options.cacheKey(body.prompt_cache_key)
  else delete body.prompt_cache_key

  const { slots, finishers } = collect(body)
  let spans: Int32Array
  let timer: NodeJS.Timeout | undefined
  try {
    const detected = options.detector({ segments: slots.map((slot) => slot.text), keys: slots.map((slot) => slot.key), personal: options.personal, names: options.personal ? [...options.names] : [] }, options.timeoutMs)
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new PrivacyCheckError("detection took too long")), options.timeoutMs + DEADLINE_GRACE_MS)
    })
    spans = await Promise.race([detected, late])
  } catch (failure) {
    throw failure instanceof PrivacyCheckError ? failure : new PrivacyCheckError("detection failed")
  } finally {
    clearTimeout(timer)
  }
  const bySlot = checkedSpans(spans, slots)

  const real = new Map<string, string>()
  const known = new Map<string, string>()
  const counts = new Map<Kind, number>()
  const standIn = (kind: Kind, value: string) => {
    const key = `${kind}\u0000${value}`
    const found = known.get(key)
    if (found) return found
    const number = (counts.get(kind) ?? 0) + 1
    if (number > STAND_IN_LIMIT) throw new PrivacyCheckError("too many values to replace")
    counts.set(kind, number)
    const token = `SEYALI_${LABELS[kind]}_${String(number).padStart(4, "0")}`
    known.set(key, token)
    real.set(token, value)
    return token
  }
  slots.forEach((slot, index) => {
    const found = bySlot.get(index)
    if (!found) return
    let out = ""
    let last = 0
    for (const [start, end, kind] of found) {
      out += slot.text.slice(last, start) + standIn(kind, slot.text.slice(start, end))
      last = end
    }
    slot.write(out + slot.text.slice(last))
  })
  for (const finish of finishers) finish()
  if (real.size && Array.isArray(body.messages)) body.messages.unshift({ role: "system", content: PRIVACY_INSTRUCTION })
  return { vault: { real }, counts }
}

const NEAR_STAND_IN = /seyali_?[a-z]{2,12}_?\d{1,6}/gi
const EXACT_STAND_IN = /^SEYALI_[A-Z]{2,12}_\d{4}$/

export function restoreText(text: string, vault: Vault, json: boolean, tally: Tally) {
  return text.replace(NEAR_STAND_IN, (match) => {
    const value = EXACT_STAND_IN.test(match) ? vault.real.get(match) : undefined
    if (value === undefined) {
      tally.unmatched++
      return match
    }
    return json ? JSON.stringify(value).slice(1, -1) : value
  })
}

const REPLY_SKIP: ReadonlySet<string> = new Set(["role", "id", "type", "name", "index"])

function restoreValue(value: unknown, write: (next: string) => void, json: boolean, vault: Vault, tally: Tally) {
  if (typeof value === "string") {
    const next = restoreText(value, vault, json, tally)
    if (next !== value) write(next)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => restoreValue(item, (next) => void (value[index] = next), json, vault, tally))
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (REPLY_SKIP.has(key)) continue
    restoreValue(item, (next) => void (value[key] = next), json || key === "arguments", vault, tally)
  }
}

export function restoreReply(reply: Json, vault: Vault, tally: Tally) {
  for (const choice of records(reply.choices)) if (isRecord(choice.message)) restoreValue(choice.message, () => undefined, false, vault, tally)
}

const LONGEST_STAND_IN = "SEYALI_".length + 12 + 1 + 4
const PARTIAL_STAND_IN = /^(?:S|SE|SEY|SEYA|SEYAL|SEYALI|SEYALI_[A-Z]{0,12}|SEYALI_[A-Z]{2,12}_\d{0,4})$/

export function pendingTail(text: string) {
  for (let at = text.indexOf("S", Math.max(0, text.length - LONGEST_STAND_IN)); at !== -1; at = text.indexOf("S", at + 1)) {
    const tail = text.slice(at)
    if (PARTIAL_STAND_IN.test(tail)) return tail
  }
  return ""
}

const EVENT_END = /\r?\n\r?\n/
const SEP = "\u0000"

export function restoringStream(vault: Vault, tally: Tally, failure: () => string) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const held = new Map<string, string>()
  let buffer = ""
  let meta: Json = {}
  let failed = false

  const pass = (slot: string, value: string, finishing: boolean, json: boolean) => {
    const text = (held.get(slot) ?? "") + value
    const tail = finishing ? "" : pendingTail(text)
    if (tail) held.set(slot, tail)
    else held.delete(slot)
    return restoreText(text.slice(0, text.length - tail.length), vault, json, tally)
  }

  const releaseChoice = (choice: number, except: ReadonlySet<string>) => {
    const delta: Json = {}
    const calls: Json[] = []
    for (const [slot, text] of [...held]) {
      const [owner, field, index] = slot.split(SEP)
      if (owner !== String(choice) || except.has(slot)) continue
      held.delete(slot)
      if (field === "tool" && index !== undefined) calls.push({ index: Number(index), function: { arguments: restoreText(text, vault, true, tally) } })
      else if (field !== undefined) delta[field] = restoreText(text, vault, false, tally)
    }
    if (calls.length) delta.tool_calls = calls
    if (!Object.keys(delta).length) return ""
    return `data: ${JSON.stringify({ ...meta, choices: [{ index: choice, delta, finish_reason: null }] })}\n\n`
  }

  const releaseAll = () => {
    const choices = new Set([...held.keys()].map((slot) => Number(slot.split(SEP)[0])))
    return [...choices].map((choice) => releaseChoice(choice, NOTHING)).join("")
  }

  const rewrite = (event: string) => {
    const lines = event.split(/\r?\n/)
    const data = lines.filter((line) => line.startsWith("data:"))
    if (data.length !== 1) return event
    const payload = (data[0] ?? "").slice(5).trimStart()
    if (payload === "[DONE]") return releaseAll() + event
    let chunk: unknown
    try {
      chunk = parseJson(payload)
    } catch {
      return event
    }
    if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return event
    meta = { id: chunk.id, object: chunk.object ?? "chat.completion.chunk", created: chunk.created, model: chunk.model }
    let before = ""
    for (const choice of records(chunk.choices)) {
      const index = typeof choice.index === "number" ? choice.index : 0
      const finishing = choice.finish_reason !== undefined && choice.finish_reason !== null
      const seen = new Set<string>()
      const delta = choice.delta
      if (isRecord(delta)) {
        for (const [key, value] of Object.entries(delta)) {
          if (key === "role" || typeof value !== "string") continue
          const slot = `${index}${SEP}${key}`
          seen.add(slot)
          delta[key] = pass(slot, value, finishing, false)
        }
        for (const call of records(delta.tool_calls)) {
          const fn = call.function
          if (!isRecord(fn) || typeof fn.arguments !== "string") continue
          const slot = `${index}${SEP}tool${SEP}${typeof call.index === "number" ? call.index : 0}`
          seen.add(slot)
          fn.arguments = pass(slot, fn.arguments, finishing, true)
        }
      }
      if (finishing) before += releaseChoice(index, seen)
    }
    return before + lines.map((line) => (line.startsWith("data:") ? `data: ${JSON.stringify(chunk)}` : line)).join("\n")
  }

  const fail = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (failed) return
    failed = true
    held.clear()
    buffer = ""
    controller.enqueue(encoder.encode(failure()))
    controller.terminate()
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      if (failed) return
      try {
        buffer += decoder.decode(bytes, { stream: true })
        let out = ""
        for (let match = EVENT_END.exec(buffer); match; match = EVENT_END.exec(buffer)) {
          out += rewrite(buffer.slice(0, match.index)) + match[0]
          buffer = buffer.slice(match.index + match[0].length)
        }
        if (out) controller.enqueue(encoder.encode(out))
      } catch {
        fail(controller)
      }
    },
    flush(controller) {
      if (failed) return
      try {
        buffer += decoder.decode()
        const out = (buffer.trim() ? `${rewrite(buffer)}\n\n` : "") + releaseAll()
        if (out) controller.enqueue(encoder.encode(out))
      } catch {
        fail(controller)
      }
    },
  })
}
