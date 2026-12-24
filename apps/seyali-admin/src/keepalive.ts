import { setTimeout as sleep } from "node:timers/promises"

export const KEEPALIVE_EVERY_MS = 15_000
export const COMMIT_AFTER_MS = KEEPALIVE_EVERY_MS
export const SSE_KEEPALIVE = ": keepalive\n\n"

const encoder = new TextEncoder()

export type KeepaliveTiming = { everyMs: number; commitAfterMs: number }

function endsEvent(tail: string) {
  return tail.endsWith("\n\n") || tail.endsWith("\r\n\r\n")
}

export function withGapKeepalive(source: ReadableStream<Uint8Array>, everyMs: number): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  let tail = "\n\n"
  let timer: NodeJS.Timeout | undefined
  let done = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const beat = () => {
        if (done) return
        if (endsEvent(tail)) controller.enqueue(encoder.encode(SSE_KEEPALIVE))
        timer = setTimeout(beat, everyMs)
      }
      const arm = () => {
        clearTimeout(timer)
        timer = setTimeout(beat, everyMs)
      }
      arm()
      void (async () => {
        try {
          for (;;) {
            const { done: ended, value } = await reader.read()
            if (ended) break
            controller.enqueue(value)
            tail = `${tail}${decoder.decode(value, { stream: true })}`.slice(-4)
            arm()
          }
          done = true
          clearTimeout(timer)
          controller.close()
        } catch (error) {
          done = true
          clearTimeout(timer)
          controller.error(error)
        }
      })()
    },
    cancel(reason) {
      done = true
      clearTimeout(timer)
      return reader.cancel(reason)
    },
  })
}

export function isEventStream(response: Response) {
  return response.headers.get("content-type")?.includes("text/event-stream") ?? false
}

export function sseError(status: number, text: string) {
  let error: unknown = { message: text.slice(0, 2_000) || `The model endpoint answered ${status}`, type: "seyali_guard", code: "upstream_error", status }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) error = parsed.error
  } catch {
    error = { message: text.slice(0, 2_000) || `The model endpoint answered ${status}`, type: "seyali_guard", code: "upstream_error", status }
  }
  return `data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`
}

export async function keepResponseAlive(pending: Promise<Response>, stream: boolean, headers: Headers, timing: KeepaliveTiming): Promise<Response> {
  const early = await Promise.race([pending, sleep(timing.commitAfterMs, null)])
  if (early) return stream && early.ok && early.body && isEventStream(early) ? new Response(withGapKeepalive(early.body, timing.everyMs), early) : early
  let beat: NodeJS.Timeout | undefined
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        if (!cancelled) controller.enqueue(encoder.encode(text))
      }
      send(stream ? SSE_KEEPALIVE : " ")
      beat = setInterval(() => send(stream ? SSE_KEEPALIVE : " "), timing.everyMs)
      let response: Response
      try {
        response = await pending
      } finally {
        clearInterval(beat)
      }
      if (cancelled) return void response.body?.cancel().catch(() => undefined)
      if (stream && response.ok && response.body && isEventStream(response)) {
        const reader = withGapKeepalive(response.body, timing.everyMs).getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done || cancelled) break
          controller.enqueue(value)
        }
      } else if (stream) send(sseError(response.status, await response.text()))
      else controller.enqueue(new Uint8Array(await response.arrayBuffer()))
      if (!cancelled) controller.close()
    },
    cancel() {
      cancelled = true
      clearInterval(beat)
    },
  })
  const committed = new Headers(headers)
  committed.set("content-type", stream ? "text/event-stream" : "application/json")
  committed.set("cache-control", "no-cache")
  return new Response(body, { status: 200, headers: committed })
}
