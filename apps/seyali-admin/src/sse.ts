export const KEEPALIVE_MS = 25_000

export function sseMessage(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export type StreamControls = { write: (chunk: string) => boolean; close: () => void }

export function eventStream(signal: AbortSignal, options: { start: (controls: StreamControls) => () => void; valid: () => boolean; keepaliveMs?: number }) {
  const encoder = new TextEncoder()
  let closed = false
  let cleanup = () => {}
  const finish = () => {
    if (closed) return false
    closed = true
    cleanup()
    return true
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (!finish()) return
        try {
          controller.close()
        } catch {
          return
        }
      }
      const write = (chunk: string) => {
        if (closed) return false
        try {
          controller.enqueue(encoder.encode(chunk))
          return true
        } catch {
          close()
          return false
        }
      }
      write(": connected\n\n")
      const stop = options.start({ write, close })
      const keepalive = setInterval(() => {
        if (options.valid()) write(": keepalive\n\n")
        else close()
      }, options.keepaliveMs ?? KEEPALIVE_MS)
      keepalive.unref()
      cleanup = () => {
        clearInterval(keepalive)
        signal.removeEventListener("abort", close)
        stop()
      }
      if (closed) cleanup()
      signal.addEventListener("abort", close, { once: true })
    },
    cancel() {
      finish()
    },
  })
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store", "x-accel-buffering": "no" },
  })
}
