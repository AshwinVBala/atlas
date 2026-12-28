import { parentPort } from "node:worker_threads"
import { isRecord } from "./json.ts"
import { detect, parseDetectRequest } from "./privacy-detect.ts"

parentPort?.on("message", (message: unknown) => {
  const id = isRecord(message) && typeof message.id === "number" ? message.id : undefined
  if (id === undefined) return
  const request = parseDetectRequest(message)
  if (!request) {
    parentPort?.postMessage({ id, failed: true })
    return
  }
  try {
    parentPort?.postMessage({ id, spans: detect(request) })
  } catch {
    parentPort?.postMessage({ id, failed: true })
  }
})
