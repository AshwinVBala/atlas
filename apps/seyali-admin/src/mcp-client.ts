import { z } from "zod"
import { isRecord, parseJson, records, text, type Json } from "./json.ts"

const PROTOCOL_VERSION = "2025-06-18"
const TIMEOUT_MS = 30_000
const MAX_RESPONSE_BYTES = 1024 * 1024

export class RemoteMcpError extends Error {}

const Envelope = z.object({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})

export interface RemoteTool {
  name: string
  description: string
  inputSchema: Json
  readOnly: boolean
}

interface Endpoint {
  url: string
  secret: string | null
  fetcher: typeof fetch
}

async function send(endpoint: Endpoint, session: string | undefined, body: Json, id: number | undefined) {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL_VERSION })
  if (endpoint.secret) headers.set("authorization", `Bearer ${endpoint.secret}`)
  if (session) headers.set("mcp-session-id", session)
  let response: Response
  try {
    response = await endpoint.fetcher(endpoint.url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new RemoteMcpError("could not be reached")
  }
  const nextSession = response.headers.get("mcp-session-id") ?? session
  if (id === undefined) {
    await response.body?.cancel()
    return { session: nextSession, result: undefined }
  }
  if (!response.ok) throw new RemoteMcpError(`answered HTTP ${response.status}`)
  const raw = await response.text()
  if (Buffer.byteLength(raw, "utf8") > MAX_RESPONSE_BYTES) throw new RemoteMcpError("answered with more than 1 MiB")
  const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream")
  const candidates = streamed
    ? raw
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
    : [raw]
  for (const candidate of candidates) {
    let value: unknown
    try {
      value = parseJson(candidate)
    } catch {
      continue
    }
    const envelope = Envelope.safeParse(value)
    if (!envelope.success || envelope.data.id !== id) continue
    if (envelope.data.error) throw new RemoteMcpError(envelope.data.error.message)
    return { session: nextSession, result: envelope.data.result }
  }
  throw new RemoteMcpError("sent no answer")
}

async function request(endpoint: Endpoint, method: string, params: Json) {
  const initialized = await send(
    endpoint,
    undefined,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "seyali-admin", version: "1.0.0" } } },
    1,
  )
  await send(endpoint, initialized.session, { jsonrpc: "2.0", method: "notifications/initialized" }, undefined)
  return (await send(endpoint, initialized.session, { jsonrpc: "2.0", id: 2, method, params }, 2)).result
}

export async function listRemoteTools(endpoint: Endpoint): Promise<RemoteTool[]> {
  const tools: RemoteTool[] = []
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const result = await request(endpoint, "tools/list", cursor ? { cursor } : {})
    const body = isRecord(result) ? result : {}
    for (const tool of records(body.tools)) {
      const name = text(tool.name)
      if (!name) continue
      const annotations = isRecord(tool.annotations) ? tool.annotations : {}
      tools.push({
        name,
        description: text(tool.description) ?? "",
        inputSchema: isRecord(tool.inputSchema) && tool.inputSchema.type === "object" ? tool.inputSchema : { type: "object" },
        readOnly: annotations.readOnlyHint === true && annotations.destructiveHint !== true,
      })
    }
    cursor = text(body.nextCursor)
    if (!cursor) break
  }
  return tools
}

export async function callRemoteTool(endpoint: Endpoint, name: string, args: Json) {
  const result = await request(endpoint, "tools/call", { name, arguments: args })
  if (!isRecord(result) || !Array.isArray(result.content)) throw new RemoteMcpError("returned a tool result Seyali cannot read")
  return result
}
