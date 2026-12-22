import { z } from "zod"
import {
  MCP_APP_LAUNCH_TOOL_NAME,
  MCP_APP_PARALLEL_RESOLVE_CAPABILITY,
  MCP_APP_STORAGE_READ_TOOL_NAME,
  MCP_APP_STORAGE_WRITE_TOOL_NAME,
  mcpAppResourceUri,
  mcpAppStorageReadInputSchema,
  mcpAppStorageWriteInputSchema,
  parseMcpAppResourceUri,
} from "@openwork/types/mcp-app"
import {
  ArtifactError,
  bindingsOf,
  callBoundTool,
  currentRevision,
  mustOpen,
  readStorage,
  revisionOf,
  STORAGE_META,
  storageOf,
  storageStatus,
  writeStorage,
} from "./artifacts.ts"
import type { Db } from "./db.ts"
import type { Member } from "./identity.ts"
import { record, text, type Json } from "./json.ts"

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"]

export class RpcError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

export function jsonSchema(schema: z.ZodType) {
  return Object.fromEntries(Object.entries(z.toJSONSchema(schema, { io: "input" })).filter(([key]) => key !== "$schema"))
}

export function toolError(message: string) {
  return { content: [{ type: "text", text: message }], isError: true }
}

export function structured(value: Record<string, unknown>, summary?: string) {
  return { content: [{ type: "text", text: summary ?? JSON.stringify(value) }], structuredContent: value }
}

export const EMPTY_CSP = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }

const OpenInput = z.object({ input: z.record(z.string(), z.unknown()).optional() }).strict()

function appTools(db: Db, member: Member, artifactId: string) {
  const artifact = mustOpen(db, member, artifactId)
  const revision = currentRevision(db, artifact)
  const resourceUri = mcpAppResourceUri(artifact.id, revision.id)
  const tools: Record<string, unknown>[] = [
    {
      name: MCP_APP_LAUNCH_TOOL_NAME,
      title: revision.title,
      description: revision.description ?? `Open ${revision.title}`,
      inputSchema: jsonSchema(OpenInput),
      annotations: { title: revision.title, readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri, visibility: ["model", "app"] }, "ui/resourceUri": resourceUri },
    },
  ]
  if (storageOf(revision)) {
    tools.push(
      {
        name: MCP_APP_STORAGE_READ_TOOL_NAME,
        description: "List saved rows in one of this artifact's collections.",
        inputSchema: jsonSchema(mcpAppStorageReadInputSchema),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { visibility: ["app"] } },
      },
      {
        name: MCP_APP_STORAGE_WRITE_TOOL_NAME,
        description: "Add, change or remove one saved row in one of this artifact's collections.",
        inputSchema: jsonSchema(mcpAppStorageWriteInputSchema),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ["app"] } },
      },
    )
  }
  for (const binding of bindingsOf(revision))
    tools.push({
      name: binding.name,
      description: binding.description,
      inputSchema: binding.inputSchema,
      annotations: binding.readOnly ? { readOnlyHint: true, destructiveHint: false, openWorldHint: true } : { readOnlyHint: false, openWorldHint: true },
      _meta: { ui: { visibility: ["app"] } },
    })
  return { artifact, revision, tools }
}

async function callAppTool(db: Db, member: Member, artifactId: string, name: string, args: Json, fetcher: typeof fetch) {
  const artifact = mustOpen(db, member, artifactId)
  const revision = currentRevision(db, artifact)
  if (name === MCP_APP_LAUNCH_TOOL_NAME) {
    const input = record(OpenInput.parse(args).input)
    const storage = storageOf(revision)
    return {
      content: [{ type: "text", text: revision.text_fallback }],
      structuredContent: { appId: artifact.id, revisionId: revision.id, title: revision.title, input },
      ...(storage ? { _meta: { [STORAGE_META]: storageStatus(db, artifact, revision) } } : {}),
    }
  }
  if (name === MCP_APP_STORAGE_READ_TOOL_NAME && storageOf(revision)) return structured(readStorage(db, member, artifact, args))
  if (name === MCP_APP_STORAGE_WRITE_TOOL_NAME && storageOf(revision)) return structured(writeStorage(db, member, artifact, args))
  const binding = bindingsOf(revision).find((candidate) => candidate.name === name)
  if (!binding) throw new RpcError(-32602, `Unknown tool ${name}`)
  return callBoundTool(db, member, binding, args, fetcher)
}

function readAppResource(db: Db, member: Member, artifactId: string, uri: string) {
  const parsed = parseMcpAppResourceUri(uri)
  const artifact = mustOpen(db, member, artifactId)
  const revision = parsed && parsed.appId === artifact.id ? revisionOf(db, artifact.id, parsed.revisionId) : undefined
  if (!revision) throw new RpcError(-32002, `Resource not found: ${uri}`)
  return [{ uri, mimeType: MCP_APP_MIME_TYPE, text: revision.html, _meta: { ui: { csp: EMPTY_CSP, prefersBorder: true } } }]
}

export async function handleAppServer(db: Db, member: Member, artifactId: string, method: string, params: Json, fetcher: typeof fetch): Promise<unknown> {
  switch (method) {
    case "initialize": {
      mustOpen(db, member, artifactId)
      const requested = text(params.protocolVersion) ?? ""
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: {},
          resources: {},
          experimental: { [MCP_APP_PARALLEL_RESOLVE_CAPABILITY]: {} },
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME_TYPE] } },
        },
        serverInfo: { name: "seyali-artifact", version: "1.0.0" },
      }
    }
    case "ping":
      return {}
    case "tools/list":
      return { tools: appTools(db, member, artifactId).tools }
    case "tools/call":
      try {
        return await callAppTool(db, member, artifactId, text(params.name) ?? "", record(params.arguments), fetcher)
      } catch (failure) {
        if (failure instanceof ArtifactError && failure.code === "mcp_app_not_found") throw new RpcError(-32002, failure.message)
        if (failure instanceof ArtifactError) return toolError(failure.message)
        if (failure instanceof z.ZodError) return toolError(z.prettifyError(failure))
        throw failure
      }
    case "resources/list": {
      const { artifact, revision } = appTools(db, member, artifactId)
      return { resources: [{ uri: mcpAppResourceUri(artifact.id, revision.id), name: revision.title, mimeType: MCP_APP_MIME_TYPE }] }
    }
    case "resources/templates/list":
      return { resourceTemplates: [] }
    case "resources/read":
      return { contents: readAppResource(db, member, artifactId, text(params.uri) ?? "") }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`)
  }
}
