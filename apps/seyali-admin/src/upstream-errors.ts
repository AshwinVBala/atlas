import { isRecord, parseJson } from "./json.ts"

export const MODELS_UNAVAILABLE = "Some models are temporarily unavailable"

export function plainUpstreamMessage(model: string, status: number) {
  return `${model} couldn't answer this request (error ${status}). If it keeps happening, contact support.`
}

export function plainErrorBody(model: string, status: number) {
  return JSON.stringify({ error: { message: plainUpstreamMessage(model, status), type: status >= 500 ? "server_error" : "invalid_request_error", code: "upstream_error", param: null } })
}

const CONTENT_FIELD = /("?(?:content|prompt|input|text|messages|instructions|system)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[[^\]]*\]|\{[^}]*\})/gi
const LONG_QUOTE = /"(?:[^"\\]|\\.){16,}"|'(?:[^'\\]|\\.){16,}'|`[^`]{16,}`/g
const NAMED_SECRET = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi
const SECRETS = [/\bBearer\s+[^\s"',]+/gi, /\b(?:sk|pk|rk|sey)[-_][A-Za-z0-9_-]{8,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, /[A-Za-z0-9+/_-]{32,}={0,2}/g]
const SHORT_CODE = /^[\w.:/[\] -]{1,80}$/
const DETAIL_CHARS = 300

export function scrubbed(text: string, limit = DETAIL_CHARS) {
  let out = text.replace(NAMED_SECRET, "$1$2[secret]")
  for (const pattern of SECRETS) out = out.replace(pattern, "[secret]")
  out = out.replace(CONTENT_FIELD, '$1"[text removed]"').replace(LONG_QUOTE, '"[text removed]"').replace(/\s+/g, " ").trim()
  return out.length > limit ? `${out.slice(0, limit)} [cut]` : out
}

function short(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  return typeof value === "string" && SHORT_CODE.test(value) ? scrubbed(value, 80) : null
}

function parsed(text: string): unknown {
  try {
    return parseJson(text)
  } catch {
    return undefined
  }
}

export function upstreamDetail(status: number, text: string, zeroDataRetention: boolean) {
  const body = parsed(text)
  const error = isRecord(body) && isRecord(body.error) ? body.error : isRecord(body) ? body : {}
  const message = typeof error.message === "string" ? error.message : body === undefined ? text : ""
  return {
    status,
    type: short(error.type),
    code: short(error.code),
    param: short(error.param),
    bodyBytes: Buffer.byteLength(text),
    message: zeroDataRetention ? null : scrubbed(message) || null,
  }
}

export function failureDetail(failure: unknown, zeroDataRetention: boolean) {
  const message = failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure)
  return { status: 502, message: zeroDataRetention ? null : scrubbed(message) }
}

function statusOf(error: unknown) {
  if (!isRecord(error)) return 502
  for (const value of [error.status, error.code]) {
    const number = typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : NaN
    if (number >= 400 && number <= 599) return number
  }
  return 502
}

const EVENT_END = /\r?\n\r?\n/

export function plainStream(source: ReadableStream<Uint8Array>, model: string, report: (detail: Record<string, unknown>) => void, zeroDataRetention: boolean) {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  const rewrite = (event: string) => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
    if (!data || data === "[DONE]") return event
    const chunk = parsed(data)
    if (!isRecord(chunk) || chunk.error === undefined || chunk.error === null) return event
    const status = statusOf(chunk.error)
    report({ ...upstreamDetail(status, data, zeroDataRetention), during: "stream" })
    return `data: ${plainErrorBody(model, status)}`
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          if (buffer.trim()) controller.enqueue(encoder.encode(`${rewrite(buffer)}\n\n`))
          controller.close()
          return
        }
        buffer += decoder.decode(value, { stream: true })
        let output = ""
        for (let match = EVENT_END.exec(buffer); match; match = EVENT_END.exec(buffer)) {
          output += `${rewrite(buffer.slice(0, match.index))}${match[0]}`
          buffer = buffer.slice(match.index + match[0].length)
        }
        if (output) controller.enqueue(encoder.encode(output))
      } catch (failure) {
        report({ ...failureDetail(failure, zeroDataRetention), during: "stream" })
        buffer = ""
        controller.enqueue(encoder.encode(`data: ${plainErrorBody(model, 502)}\n\ndata: [DONE]\n\n`))
        controller.close()
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}
