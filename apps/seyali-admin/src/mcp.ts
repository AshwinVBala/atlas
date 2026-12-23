import type { Context } from "hono"
import { Hono } from "hono"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import type { NodeBindings } from "./http.ts"
import { authenticate, type Member } from "./identity.ts"
import { isRecord, record, text, type Json } from "./json.ts"
import { assertInternalHost, canUse, ConnectorError, credentialFor, listConnections, serverIndex, usableConnection } from "./connectors.ts"
import { createPlugin, findSkill, findSkillFile, LibraryError, modelFree, skillIndex, skillsFor, updateObject } from "./library.ts"
import { readSettings } from "./settings.ts"
import { CompileError } from "./artifact-compiler.ts"
import {
  createMcpAppInputSchema,
  mcpAppIdSchema,
  mcpAppStorageReadInputSchema,
  mcpAppStorageWriteInputSchema,
  prepareMcpAppInputSchema,
  readMcpAppInputSchema,
  updateMcpAppInputSchema,
} from "@openwork/types/mcp-app"
import {
  ArtifactError,
  artifactsFor,
  createArtifact,
  currentRevision,
  launchOf,
  mustOpen,
  prepareArtifact,
  readArtifact,
  readStorage,
  summaryOf,
  updateArtifact,
  writeStorage,
  type Artifact,
  type Revision,
} from "./artifacts.ts"
import { handleAppServer, jsonSchema, RpcError, structured } from "./artifact-server.ts"
import { publicUrl } from "./den.ts"

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"]
const SERVER_INFO = { name: "seyali-library", version: "1.0.0" }
const AUTHORING = { public: true, site: true, publicName: true, pluginId: true } as const
const AppData = z.object({ appId: mcpAppIdSchema })

type McpEnv = { Bindings: NodeBindings; Variables: { member: Member } }

const TOOLS = [
  {
    name: "list_skills",
    description: "List the skills your organization shares with you, with each skill's capability name.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_capabilities",
    description: "Find shared skills whose name, title or description matches a query.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "get_skill",
    description: "Read the full SKILL.md of a shared skill. Pass its capability, for example plugin:<plugin>:<skill>.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  },
  {
    name: "execute_capability",
    description: "Use a shared capability. For a skill, this returns its SKILL.md to follow.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, input: { type: "object" } }, required: ["name"], additionalProperties: false },
  },
  {
    name: "create_skill",
    description: "Save a new skill to your library. Only you can use it until you share it.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, description: { type: "string" }, content: { type: "string", description: "The SKILL.md body" } },
      required: ["name", "description", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "update_skill",
    description: "Replace the SKILL.md of a skill you own. Pass its capability.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, content: { type: "string" }, description: { type: "string" } },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "prepare_app",
    description:
      "Start an artifact: an interactive view built with React that opens in the chat and on the person's dashboard. Pass a title and, if it needs them, connector tools (capability connector:<connector id>/<tool name>; search_capabilities lists connectors) and storage collections for saved rows. Returns a starter reactSource and cssSource to edit, then call create_app.",
    inputSchema: jsonSchema(prepareMcpAppInputSchema),
  },
  {
    name: "create_app",
    description:
      "Build and save an artifact. reactSource is one TSX module that export defaults a React component; it may import only react, react-dom and @modelcontextprotocol/ext-apps, and it runs offline in a sandbox. The component receives callTool(name, args) and storage (read, insert, update, remove). Only its owner sees it until they share it. Compile errors come back so you can fix them.",
    inputSchema: jsonSchema(createMcpAppInputSchema.omit(AUTHORING)),
  },
  {
    name: "update_app",
    description:
      "Replace an artifact's code with a new revision. Pass the full reactSource and the revision id read_app returned as expectedRevisionId. Omit tools or storage to keep them; storage null removes the declaration but keeps saved rows.",
    inputSchema: jsonSchema(updateMcpAppInputSchema.omit({ public: true, site: true, publicName: true })),
  },
  {
    name: "read_app",
    description: "Read an artifact's current revision, its source code and its storage declaration.",
    inputSchema: jsonSchema(readMcpAppInputSchema),
  },
  {
    name: "read_app_data",
    description: "List saved rows of an artifact's collection without opening it.",
    inputSchema: jsonSchema(mcpAppStorageReadInputSchema.extend(AppData.shape)),
  },
  {
    name: "write_app_data",
    description: "Add, change or remove one saved row of an artifact's collection.",
    inputSchema: jsonSchema(mcpAppStorageWriteInputSchema.extend(AppData.shape)),
  },
]

function textResult(value: string, isError = false) {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) }
}

function libraryUrl(db: Db) {
  const origin = readSettings(db).sso.publicUrl?.replace(/\/+$/, "")
  return origin ? `${origin}/#library` : null
}

function connectorsFor(db: Db, member: Member) {
  return listConnections(db)
    .filter((connection) => canUse(db, member, connection) && credentialFor(db, connection, member) !== undefined)
    .map((connection) => ({ capability: `connector:${connection.id}`, name: connection.name, description: connection.description, kind: "connector" }))
}

function appResult(artifact: Artifact, revision: Revision, verb: string) {
  const app = summaryOf(artifact, revision)
  const launch = launchOf(artifact, revision)
  return {
    content: [{ type: "text", text: `${verb} "${app.title}" (app ${app.appId}, revision ${app.revisionId}). It opens in the chat; only its owner sees it until it is shared.` }],
    structuredContent: { app, launch },
    _meta: { "openwork/mcpApp": launch },
  }
}

function withoutApp(args: Json) {
  return Object.fromEntries(Object.entries(args).filter(([key]) => key !== "appId"))
}

async function callTool(db: Db, member: Member, name: string, args: Json, fetcher: typeof fetch) {
  if (name === "prepare_app") return structured(await prepareArtifact(db, member, args, fetcher))
  if (name === "create_app") {
    const { artifact, revision } = await createArtifact(db, member, args, fetcher)
    audit(db, { actor: member.email, action: "artifact.created", target: revision.title, detail: { appId: artifact.id, revisionId: revision.id } })
    return appResult(artifact, revision, "Built")
  }
  if (name === "update_app") {
    const { artifact, revision } = await updateArtifact(db, member, args, fetcher)
    audit(db, { actor: member.email, action: "artifact.updated", target: revision.title, detail: { appId: artifact.id, revisionId: revision.id } })
    return appResult(artifact, revision, "Updated")
  }
  if (name === "read_app") return structured(readArtifact(db, member, args))
  if (name === "read_app_data") return structured(readStorage(db, member, mustOpen(db, member, AppData.parse({ appId: args.appId }).appId), withoutApp(args)))
  if (name === "write_app_data") {
    const artifact = mustOpen(db, member, AppData.parse({ appId: args.appId }).appId)
    const written = writeStorage(db, member, artifact, withoutApp(args))
    return structured(written)
  }
  return callLibraryTool(db, member, name, args)
}

function callLibraryTool(db: Db, member: Member, name: string, args: Json) {
  if (name === "list_skills") {
    return textResult(JSON.stringify(skillsFor(db, member).filter(modelFree).map((skill) => ({ capability: skill.capability, name: skill.name, title: skill.title, description: skill.description }))))
  }
  if (name === "search_capabilities") {
    const query = (text(args.query) ?? "").toLowerCase()
    const found = skillsFor(db, member).filter((skill) => modelFree(skill) && [skill.name, skill.title, skill.description].some((value) => value.toLowerCase().includes(query)))
    const connectors = connectorsFor(db, member).filter((connector) => [connector.name, connector.description].some((value) => value.toLowerCase().includes(query)))
    return textResult(JSON.stringify([...found.map((skill) => ({ capability: skill.capability, name: skill.name, description: skill.description })), ...connectors]))
  }
  if (name === "get_skill" || name === "execute_capability") {
    const skill = findSkill(db, member, text(args.name) ?? "")
    return skill && modelFree(skill) ? textResult(skill.text) : textResult(`No shared skill is named ${text(args.name) ?? "(missing)"}`, true)
  }
  if (name === "create_skill") {
    const skillName = text(args.name)
    const description = text(args.description)
    const content = text(args.content)
    if (!skillName || !description || !content) return textResult("name, description and content are required", true)
    const { plugin, objects } = createPlugin(db, member, {
      name: skillName,
      description,
      components: [{ type: "skill", input: { rawSourceText: content, metadata: { name: skillName, description } } }],
    })
    const [object] = objects
    audit(db, { actor: member.email, action: "library.skill_created", target: plugin.name, detail: { pluginId: plugin.id, via: "agent" } })
    return textResult(JSON.stringify({ schemaVersion: "1", mode: "created", name: skillName, pluginId: plugin.id, skillId: object?.id ?? "", description, libraryUrl: libraryUrl(db) }))
  }
  if (name === "update_skill") {
    const skill = findSkill(db, member, text(args.name) ?? "")
    const content = text(args.content)
    if (!skill || !content) return textResult("Name a skill you own and pass its new content", true)
    const { plugin, object } = updateObject(db, member, skill.objectId, { rawSourceText: content, ...(text(args.description) ? { description: text(args.description) } : {}) })
    audit(db, { actor: member.email, action: "library.skill_updated", target: plugin.name, detail: { pluginId: plugin.id, via: "agent" } })
    return textResult(JSON.stringify({ schemaVersion: "1", mode: "updated", name: object.title, pluginId: plugin.id, skillId: object.id, description: object.description || object.title, libraryUrl: libraryUrl(db) }))
  }
  throw new RpcError(-32602, `Unknown tool ${name}`)
}

function serverCatalog(db: Db, member: Member, origin: string) {
  const index = serverIndex(db, member, origin)
  const apps = artifactsFor(db, member).map((artifact) => {
    const revision = currentRevision(db, artifact)
    return { connectionId: artifact.id, name: revision.title, description: revision.description?.slice(0, 1_024) ?? null, url: `${origin}/mcp/agent/connections/${artifact.id}` }
  })
  return { ...index, servers: [...index.servers, ...apps].slice(0, 100) }
}

const FILE_TYPES: Record<string, string> = { py: "text/x-python", sh: "text/x-shellscript", md: "text/markdown", yml: "application/yaml", yaml: "application/yaml", json: "application/json" }

function skillFileType(path: string) {
  return FILE_TYPES[path.split(".").at(-1) ?? ""] ?? "text/plain"
}

function readResource(db: Db, member: Member, uri: string, origin: string) {
  if (uri === "skill://index.json") return [{ uri, mimeType: "application/json", text: JSON.stringify(skillIndex(db, member)) }]
  if (uri === "openwork://connect/mcp-servers/index.json") return [{ uri, mimeType: "application/json", text: JSON.stringify(serverCatalog(db, member, origin)) }]
  const skill = uri.startsWith("skill://") ? findSkill(db, member, uri) : undefined
  if (skill) return [{ uri, mimeType: "text/markdown", text: skill.text }]
  const file = findSkillFile(db, member, uri)
  if (file) return [{ uri, mimeType: skillFileType(file.path), text: file.content }]
  throw new RpcError(-32002, `Resource not found: ${uri}`)
}

async function handle(db: Db, member: Member, method: string, params: Json, origin: string, fetcher: typeof fetch): Promise<unknown> {
  switch (method) {
    case "initialize": {
      const requested = text(params.protocolVersion) ?? ""
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { resources: {}, tools: {} },
        serverInfo: SERVER_INFO,
      }
    }
    case "ping":
      return {}
    case "resources/list":
      return {
        resources: [
          { uri: "skill://index.json", name: "Shared skills", mimeType: "application/json" },
          ...skillsFor(db, member).map((skill) => ({ uri: skill.url, name: skill.capability, description: skill.description, mimeType: "text/markdown" })),
        ],
      }
    case "resources/templates/list":
      return { resourceTemplates: [] }
    case "resources/read":
      return { contents: readResource(db, member, text(params.uri) ?? "", origin) }
    case "tools/list":
      return { tools: TOOLS }
    case "tools/call":
      try {
        return await callTool(db, member, text(params.name) ?? "", record(params.arguments), fetcher)
      } catch (failure) {
        if (failure instanceof LibraryError || failure instanceof ArtifactError || failure instanceof CompileError) return textResult(failure.message, true)
        if (failure instanceof z.ZodError) return textResult(z.prettifyError(failure), true)
        throw failure
      }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`)
  }
}

function reply(c: Context<McpEnv>, id: unknown, body: { result: unknown } | { error: { code: number; message: string } }) {
  return c.json({ jsonrpc: "2.0", id: id ?? null, ...body })
}

const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]
const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"]

export function mcpRoutes(db: Db, fetcher: typeof fetch = fetch) {
  const app = new Hono<McpEnv>()

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal"]) : undefined
    if (!auth) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to Seyali again" } }, 401)
    c.set("member", auth.member)
    await next()
  })

  const rpc = async (c: Context<McpEnv>, work: (method: string, params: Json) => Promise<unknown>) => {
    let message: unknown
    try {
      message = await c.req.json()
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400)
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }, 400)
    if (message.id === undefined) return c.body(null, 202)
    try {
      return reply(c, message.id, { result: await work(message.method, record(message.params)) })
    } catch (failure) {
      if (failure instanceof RpcError) return reply(c, message.id, { error: { code: failure.code, message: failure.message } })
      if (failure instanceof ArtifactError && failure.status === 404) return c.json({ jsonrpc: "2.0", id: message.id ?? null, error: { code: -32002, message: failure.message } }, 404)
      throw failure
    }
  }
  const origin = (c: Context<McpEnv>) => publicUrl(readSettings(db)) ?? new URL(c.req.url).origin

  app.post("/agent", (c) => rpc(c, (method, params) => handle(db, c.get("member"), method, params, origin(c), fetcher)))
  app.post("/agent/connections/:id", (c) => rpc(c, (method, params) => handleAppServer(db, c.get("member"), c.req.param("id"), method, params, fetcher)))
  app.on(["GET", "DELETE"], "/agent/connections/:id", (c) => c.body(null, 405))

  app.on(["GET", "DELETE"], "/agent", (c) => c.body(null, 405))

  app.on(["GET", "POST", "DELETE"], "/connections/:id", async (c) => {
    const member = c.get("member")
    let connection
    try {
      connection = usableConnection(db, member, c.req.param("id"))
      assertInternalHost(db, connection.url)
    } catch (failure) {
      if (failure instanceof ConnectorError) return c.json({ error: "connector_unavailable", message: failure.message }, failure.status)
      throw failure
    }
    const secret = credentialFor(db, connection, member)
    if (secret === undefined) return c.json({ error: "connector_needs_key", message: `${connection.name} needs a key. Add it in Seyali Agent's connectors.` }, 403)
    const headers = new Headers()
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = c.req.header(name)
      if (value) headers.set(name, value)
    }
    if (secret) headers.set("authorization", `Bearer ${secret}`)
    let upstream: Response
    try {
      upstream = await fetcher(connection.url, {
        method: c.req.method,
        headers,
        body: c.req.method === "POST" ? await c.req.arrayBuffer() : undefined,
        redirect: "error",
      })
    } catch {
      return c.json({ error: "connector_unreachable", message: `${connection.name} could not be reached` }, 502)
    }
    const out = new Headers()
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name)
      if (value) out.set(name, value)
    }
    return new Response(upstream.body, { status: upstream.status, headers: out })
  })
  return app
}
