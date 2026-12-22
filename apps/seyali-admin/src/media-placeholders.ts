import { isRecord, record, text } from "./json.ts"

const INLINE = /^data:([^;,]*)(?:;[^,]*)?,(.*)$/s

function decodedBytes(base64: string) {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

export function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function inline(value: string | undefined) {
  const match = value?.match(INLINE)
  if (!match) return undefined
  return { mime: match[1] || "application/octet-stream", bytes: decodedBytes(match[2] ?? "") }
}

function placeholder(kind: string, value: string | undefined, fallbackMime?: string) {
  const data = inline(value)
  if (data) return { type: "text", text: `[${kind}: ${data.mime}, ${formatBytes(data.bytes)}]` }
  if (value && /^https?:/i.test(value)) return { type: "text", text: `[${kind}: linked]` }
  if (value) return { type: "text", text: `[${kind}: ${fallbackMime ?? "inline"}, ${formatBytes(decodedBytes(value))}]` }
  return { type: "text", text: `[${kind}]` }
}

function withoutMediaPart(part: unknown): unknown {
  if (!isRecord(part)) return part
  if (part.type === "image_url") {
    const image = part.image_url
    return placeholder("image", typeof image === "string" ? image : text(record(image).url))
  }
  if (part.type === "input_image") return placeholder("image", text(part.image_url))
  if (part.type === "file") {
    const file = record(part.file)
    return placeholder("file", text(file.file_data), text(file.filename))
  }
  if (part.type === "input_audio") {
    const audio = record(part.input_audio)
    return placeholder("audio", text(audio.data), `audio/${text(audio.format) ?? "unknown"}`)
  }
  return part
}

export function withoutMedia(request: unknown): unknown {
  if (!isRecord(request) || !Array.isArray(request.messages)) return request
  return {
    ...request,
    messages: request.messages.map((message) => {
      if (!isRecord(message) || !Array.isArray(message.content)) return message
      return { ...message, content: message.content.map(withoutMediaPart) }
    }),
  }
}
