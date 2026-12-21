import type { Context } from "hono"
import { Hono } from "hono"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import type { NodeBindings } from "./http.ts"
import { authenticate, type Member } from "./identity.ts"
import { isRecord, record, text, type Json } from "./json.ts"
import { assertInternalHost, ConnectorError, credentialFor, serverIndex, usableConnection } from "./connectors.ts"
import { createPlugin, findSkill, LibraryError, skillIndex, skillsFor, updateObject } from "./library.ts"
import { readSettings } from "./settings.ts"

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"]
const SERVER_INFO = { name: "seyali-library", version: "1.0.0" }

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
]

class RpcError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

function textResult(value: string, isError = false) {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) }
}

function libraryUrl(db: Db) {
  const origin = readSettings(db).sso.publicUrl?.replace(/\/+$/, "")
  return origin ? `${origin}/#library` : null
}

function callTool(db: Db, member: Member, name: string, args: Json) {
  if (name === "list_skills") {
    return textResult(JSON.stringify(skillsFor(db, member).map((skill) => ({ capability: skill.capability, name: skill.name, title: skill.title, description: skill.description }))))
  }
  if (name === "search_capabilities") {
    const query = (text(args.query) ?? "").toLowerCase()
    const found = skillsFor(db, member).filter((skill) => [skill.name, skill.title, skill.description].some((value) => value.toLowerCase().includes(query)))
    return textResult(JSON.stringify(found.map((skill) => ({ capability: skill.capability, name: skill.name, description: skill.description }))))
  }
  if (name === "get_skill" || name === "execute_capability") {
    const skill = findSkill(db, member, text(args.name) ?? "")
    return skill ? textResult(skill.text) : textResult(`No shared skill is named ${text(args.name) ?? "(missing)"}`, true)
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

function readResource(db: Db, member: Member, uri: string) {
  if (uri === "skill://index.json") return [{ uri, mimeType: "application/json", text: JSON.stringify(skillIndex(db, member)) }]
  if (uri === "openwork://connect/mcp-servers/index.json") {
    const origin = readSettings(db).sso.publicUrl?.replace(/\/+$/, "") ?? ""
    return [{ uri, mimeType: "application/json", text: JSON.stringify(serverIndex(db, member, origin)) }]
  }
  const skill = uri.startsWith("skill://") ? findSkill(db, member, uri) : undefined
  if (skill) return [{ uri, mimeType: "text/markdown", text: skill.text }]
  throw new RpcError(-32002, `Resource not found: ${uri}`)
}

function handle(db: Db, member: Member, method: string, params: Json): unknown {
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
      return { contents: readResource(db, member, text(params.uri) ?? "") }
    case "tools/list":
      return { tools: TOOLS }
    case "tools/call":
      try {
        return callTool(db, member, text(params.name) ?? "", record(params.arguments))
      } catch (failure) {
        if (failure instanceof LibraryError || failure instanceof z.ZodError) return textResult(failure.message, true)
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

  app.post("/agent", async (c) => {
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
      return reply(c, message.id, { result: handle(db, c.get("member"), message.method, record(message.params)) })
    } catch (failure) {
      if (failure instanceof RpcError) return reply(c, message.id, { error: { code: failure.code, message: failure.message } })
      throw failure
    }
  })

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
