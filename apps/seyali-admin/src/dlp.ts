import { createHmac } from "node:crypto"
import { z } from "zod"
import type { Settings } from "./settings.ts"
import { record, records } from "./json.ts"

export interface Inspection {
  requestId: string
  member: { id: string; email: string }
  model: string
  prompts: { role: string; text: string }[]
  files: { name: string | null; mediaType: string | null; data: string | null; url: string | null }[]
  toolCalls: { name: string; arguments: string }[]
  toolResults: { toolCallId: string | null; content: string }[]
}

const Verdict = z.object({
  action: z.enum(["allow", "block", "redact"]),
  reason: z.string().max(2_000).optional(),
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
})
export type Verdict = z.infer<typeof Verdict>

type Message = Record<string, unknown>

export function inspectionOf(body: { model?: unknown; messages?: unknown }, meta: Omit<Inspection, "model" | "prompts" | "files" | "toolCalls" | "toolResults">, inspect: Settings["dlp"]["inspect"]): Inspection {
  const messages = records(body.messages)
  const inspection: Inspection = { ...meta, model: String(body.model ?? ""), prompts: [], files: [], toolCalls: [], toolResults: [] }
  for (const message of messages) {
    const role = String(message.role ?? "")
    if (role === "tool") {
      if (inspect.toolCalls)
        inspection.toolResults.push({ toolCallId: typeof message.tool_call_id === "string" ? message.tool_call_id : null, content: textOf(message.content) })
      continue
    }
    if (inspect.prompts) {
      const text = textOf(message.content)
      if (text) inspection.prompts.push({ role, text })
    }
    if (inspect.files) inspection.files.push(...filesOf(message.content))
    if (inspect.toolCalls && Array.isArray(message.tool_calls))
      for (const call of records(message.tool_calls)) {
        const fn = record(call.function)
        inspection.toolCalls.push({ name: String(fn.name ?? ""), arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}) })
      }
  }
  return inspection
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return records(content)
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
}

function filesOf(content: unknown): Inspection["files"] {
  if (!Array.isArray(content)) return []
  return records(content).flatMap((part): Inspection["files"] => {
    if (part.type === "image_url") {
      const url = String(record(part.image_url).url ?? "")
      const inline = url.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/s)
      return [{ name: null, mediaType: inline?.[1] ?? null, data: inline ? (inline[2] ?? "") : null, url: inline ? null : url }]
    }
    if (part.type === "file") {
      const file = record(part.file)
      const data = typeof file.file_data === "string" ? file.file_data : null
      const inline = data?.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/s)
      return [{ name: typeof file.filename === "string" ? file.filename : null, mediaType: inline?.[1] ?? null, data: inline ? (inline[2] ?? "") : data, url: null }]
    }
    if (part.type === "input_audio") {
      const audio = record(part.input_audio)
      return [{ name: null, mediaType: `audio/${String(audio.format ?? "")}`, data: typeof audio.data === "string" ? audio.data : null, url: null }]
    }
    return []
  })
}

export type DlpOutcome = { action: "allow" } | { action: "block"; reason: string } | { action: "redact"; messages: Message[]; reason: string }

export async function consultDlp(settings: Settings["dlp"], inspection: Inspection, fetcher: typeof fetch = fetch): Promise<DlpOutcome> {
  if (!settings.url) return { action: "allow" }
  const body = JSON.stringify(inspection)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (settings.secret) headers["x-seyali-signature"] = `sha256=${createHmac("sha256", settings.secret).update(body).digest("hex")}`
  try {
    const response = await fetcher(settings.url, { method: "POST", headers, body, signal: AbortSignal.timeout(settings.timeoutMs) })
    if (!response.ok) throw new Error(`DLP service answered ${response.status}`)
    const verdict = Verdict.parse(await response.json())
    if (verdict.action === "block") return { action: "block", reason: verdict.reason ?? "Blocked by your organization's data protection policy" }
    if (verdict.action === "redact") {
      if (!verdict.messages) throw new Error("A redact verdict must include messages")
      return { action: "redact", messages: verdict.messages, reason: verdict.reason ?? "Redacted by data protection policy" }
    }
    return { action: "allow" }
  } catch (error) {
    if (!settings.failClosed) return { action: "allow" }
    return { action: "block", reason: `Data protection check unavailable: ${error instanceof Error ? error.message : String(error)}` }
  }
}
