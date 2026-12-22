import { randomUUID } from "node:crypto"
import { z } from "zod"
import {
  createMcpAppInputSchema,
  MCP_APP_LAUNCH_TOOL_NAME,
  MCP_APP_STORAGE_MAX_READ_ROWS,
  MCP_APP_STORAGE_MAX_ROW_BYTES,
  MCP_APP_STORAGE_MAX_TEXT_LENGTH,
  mcpAppResourceUri,
  mcpAppServerPath,
  mcpAppStorageReadInputSchema,
  mcpAppStorageSchema,
  mcpAppStorageWriteInputSchema,
  mcpAppToolBindingSchema,
  prepareMcpAppInputSchema,
  readMcpAppInputSchema,
  updateMcpAppInputSchema,
  type McpAppStorage,
  type McpAppStorageCollection,
  type McpAppStorageField,
  type McpAppSummary,
  type McpAppToolBinding,
  type McpAppToolDeclaration,
} from "@openwork/types/mcp-app"
import { compileArtifact, digestOf } from "./artifact-compiler.ts"
import { assertInternalHost, ConnectorError, credentialFor, usableConnection } from "./connectors.ts"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { getMember, listMembers, type Member } from "./identity.ts"
import { newId, now, sortableId } from "./ids.ts"
import { many, one, parseJson, type Json } from "./json.ts"
import { canEdit, canSee, getPlugin, insertPlugin, sharedWith, type Plugin } from "./library.ts"
import { callRemoteTool, listRemoteTools, RemoteMcpError } from "./mcp-client.ts"
import { effectiveRetention } from "./policy.ts"

const DAY = 86_400_000
export const MAX_ROWS_PER_ARTIFACT = 10_000
export const MAX_BYTES_PER_ARTIFACT = 20 * 1024 * 1024
export const STORAGE_META = "openwork/storage"
const APP_HOST_PREFIX = "openwork-app-host-connect-"
const CONNECTOR_CAPABILITY = /^connector:([A-Za-z0-9_-]{1,64})\/([^\s/]{1,128})$/

export class ArtifactError extends Error {
  readonly status: 400 | 403 | 404 | 409
  readonly code: string
  constructor(status: 400 | 403 | 404 | 409, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const ArtifactRow = z.object({
  id: z.string(),
  plugin_id: z.string(),
  owner_member_id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  current_revision_id: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Artifact = z.infer<typeof ArtifactRow>

const RevisionRow = z.object({
  id: z.string(),
  artifact_id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  react_source: z.string(),
  css_source: z.string(),
  text_fallback: z.string(),
  tools: z.string(),
  storage: z.string().nullable(),
  html: z.string(),
  digest: z.string(),
  source_digest: z.string(),
  created_by: z.string(),
  created_at: z.number(),
})
export type Revision = z.infer<typeof RevisionRow>

const StoredRow = z.object({
  id: z.string(),
  collection: z.string(),
  data: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
})
type StoredRow = z.infer<typeof StoredRow>

const Value = z.union([z.string(), z.number(), z.boolean(), z.null()])
type Value = z.infer<typeof Value>
const Values = z.record(z.string(), Value)
const Totals = z.object({ n: z.number(), bytes: z.number().nullable() })
const RevisionCount = z.object({ artifact_id: z.string(), n: z.number() })
const Bindings = z.array(mcpAppToolBindingSchema)

type Fetcher = typeof fetch

export function appHostServerName(appId: string) {
  return `${APP_HOST_PREFIX}${digestOf(appId).slice(7, 19)}`
}

export function getArtifact(db: Db, id: string) {
  return one(ArtifactRow, db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id))
}

export function listArtifacts(db: Db) {
  return many(ArtifactRow, db.prepare("SELECT * FROM artifacts ORDER BY updated_at DESC").all())
}

export function isArtifactPlugin(db: Db, pluginId: string) {
  return db.prepare("SELECT 1 AS found FROM artifacts WHERE plugin_id = ?").get(pluginId) !== undefined
}

export function revisionOf(db: Db, artifactId: string, revisionId: string) {
  return one(RevisionRow, db.prepare("SELECT * FROM artifact_revisions WHERE id = ? AND artifact_id = ?").get(revisionId, artifactId))
}

export function currentRevision(db: Db, artifact: Artifact) {
  const revision = revisionOf(db, artifact.id, artifact.current_revision_id)
  if (!revision) throw new ArtifactError(404, "mcp_app_not_found", "This artifact has no saved revision")
  return revision
}

export function revisionCounts(db: Db) {
  return new Map(many(RevisionCount, db.prepare("SELECT artifact_id, count(*) AS n FROM artifact_revisions GROUP BY artifact_id").all()).map((row) => [row.artifact_id, row.n]))
}

export function pluginOf(db: Db, artifact: Artifact): Plugin {
  const plugin = getPlugin(db, artifact.plugin_id)
  if (!plugin) throw new ArtifactError(404, "mcp_app_not_found", "No such artifact")
  return plugin
}

export function canOpen(db: Db, member: Member, artifact: Artifact) {
  return canSee(db, member, pluginOf(db, artifact))
}

export function canDelete(db: Db, member: Member, artifact: Artifact) {
  return canEdit(db, member, pluginOf(db, artifact))
}

export function mustOpen(db: Db, member: Member, id: string) {
  const artifact = getArtifact(db, id)
  if (!artifact || !canOpen(db, member, artifact)) throw new ArtifactError(404, "mcp_app_not_found", "No such artifact, or it is not shared with you")
  return artifact
}

export function artifactsFor(db: Db, member: Member) {
  return listArtifacts(db).filter((artifact) => {
    const plugin = getPlugin(db, artifact.plugin_id)
    return plugin !== undefined && plugin.status === "active" && sharedWith(db, member, plugin)
  })
}

export function bindingsOf(revision: Revision): McpAppToolBinding[] {
  return Bindings.parse(parseJson(revision.tools))
}

export function storageOf(revision: Revision): McpAppStorage | undefined {
  return revision.storage === null ? undefined : mcpAppStorageSchema.parse(parseJson(revision.storage))
}

export function summaryOf(artifact: Artifact, revision: Revision): McpAppSummary {
  return {
    appId: artifact.id,
    pluginId: artifact.plugin_id,
    revisionId: revision.id,
    title: revision.title,
    description: revision.description,
    textFallback: revision.text_fallback,
    toolName: MCP_APP_LAUNCH_TOOL_NAME,
    resourceUri: mcpAppResourceUri(artifact.id, revision.id),
    serverPath: mcpAppServerPath(artifact.id),
    tools: bindingsOf(revision).map((tool) => ({
      name: tool.name,
      description: tool.description,
      capability: tool.capability,
      mode: tool.mode,
      readOnly: tool.readOnly,
      ...(tool.loadOnOpen ? { loadOnOpen: true } : {}),
    })),
  }
}

export function launchOf(artifact: Artifact, revision: Revision) {
  return { connectionId: artifact.id, toolName: MCP_APP_LAUNCH_TOOL_NAME, resourceUri: mcpAppResourceUri(artifact.id, revision.id), arguments: { input: {} } }
}

function connectorFailure(failure: unknown, tool: string) {
  if (failure instanceof ConnectorError) return new ArtifactError(400, "connector_unavailable", `Tool ${tool}: ${failure.message}`)
  if (failure instanceof RemoteMcpError) return new ArtifactError(400, "connector_unavailable", `Tool ${tool}: the connector ${failure.message}`)
  return failure
}

async function resolveTool(db: Db, member: Member, declaration: McpAppToolDeclaration, fetcher: Fetcher): Promise<McpAppToolBinding> {
  const match = CONNECTOR_CAPABILITY.exec(declaration.capability)
  if (!match?.[1] || !match[2])
    throw new ArtifactError(
      400,
      "unsupported_tool",
      `Tool ${declaration.name}: "${declaration.capability}" cannot be used. Seyali artifacts can call connector tools only, written as connector:<connector id>/<tool name>; workflows and APIs are not available.`,
    )
  if (declaration.mode === "live") throw new ArtifactError(400, "unsupported_tool", `Tool ${declaration.name}: live mode runs saved workflows, which Seyali does not have. Leave mode out.`)
  const toolName = match[2]
  try {
    const connection = usableConnection(db, member, match[1])
    assertInternalHost(db, connection.url)
    const secret = credentialFor(db, connection, member)
    if (secret === undefined) throw new ArtifactError(400, "connector_needs_key", `Tool ${declaration.name}: ${connection.name} needs your key first. Add it in Seyali Agent's connectors.`)
    const tools = await listRemoteTools({ url: connection.url, secret, fetcher })
    const tool = tools.find((candidate) => candidate.name === toolName)
    if (!tool)
      throw new ArtifactError(
        400,
        "unsupported_tool",
        `Tool ${declaration.name}: ${connection.name} has no tool named ${toolName}. It has: ${tools.slice(0, 30).map((candidate) => candidate.name).join(", ") || "no tools"}.`,
      )
    if (declaration.loadOnOpen && !tool.readOnly)
      throw new ArtifactError(400, "unsupported_tool", `Tool ${declaration.name}: ${toolName} can change data, so it cannot load when the artifact opens.`)
    return mcpAppToolBindingSchema.parse({
      name: declaration.name,
      description: declaration.description,
      capability: declaration.capability,
      kind: "mcp",
      mode: "input",
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      ...(declaration.loadOnOpen ? { loadOnOpen: true } : {}),
      schemaDigest: digestOf(JSON.stringify(tool.inputSchema)),
    })
  } catch (failure) {
    throw connectorFailure(failure, declaration.name)
  }
}

async function resolveTools(db: Db, member: Member, declarations: readonly McpAppToolDeclaration[] | undefined, fetcher: Fetcher) {
  const bindings: McpAppToolBinding[] = []
  for (const declaration of declarations ?? []) bindings.push(await resolveTool(db, member, declaration, fetcher))
  return bindings
}

function refusePublic(input: { public?: boolean | undefined; site?: boolean | undefined; publicName?: string | undefined }) {
  if (input.public || input.site || input.publicName)
    throw new ArtifactError(400, "public_sharing_unavailable", "Seyali does not publish artifacts outside your organization. Leave public, site and publicName out; share the artifact with people or groups instead.")
}

const fieldDefault = (field: McpAppStorageField) => (field.type === "boolean" ? "false" : field.options?.[0] ?? "")

function starter(title: string, storage: McpAppStorage | undefined, tools: readonly McpAppToolBinding[]) {
  const collection = storage?.collections[0]
  const lines = [`import { useEffect, useState } from "react"`, ""]
  lines.push(
    "type Row = { id: string; values: Record<string, string | number | boolean | null>; mine: boolean }",
    "type Storage = {",
    "  available: boolean",
    "  read(collection: string, options?: { where?: Record<string, unknown>; orderBy?: string; order?: \"asc\" | \"desc\"; limit?: number; offset?: number }): Promise<{ rows: Row[]; total: number }>",
    "  insert(collection: string, values: Record<string, unknown>): Promise<{ id: string; row?: Row }>",
    "  update(collection: string, id: string, values: Record<string, unknown>): Promise<{ id: string; row?: Row }>",
    "  remove(collection: string, id: string): Promise<{ id: string }>",
    "}",
    "type Props = { callTool(name: string, args?: Record<string, unknown>): Promise<unknown>; storage: Storage }",
    "",
  )
  if (collection) {
    lines.push(
      `const COLLECTION = ${JSON.stringify(collection.name)}`,
      `const FIELDS = ${JSON.stringify(collection.fields.map((field) => ({ name: field.name, type: field.type, options: field.options ?? null })))}`,
      `const EMPTY: Record<string, string> = ${JSON.stringify(Object.fromEntries(collection.fields.map((field) => [field.name, fieldDefault(field)])))}`,
      "",
      "function typed(type: string, value: string) {",
      "  if (type === \"number\") return value === \"\" ? null : Number(value)",
      "  if (type === \"boolean\") return value === \"true\"",
      "  return value === \"\" ? null : value",
      "}",
      "",
    )
  }
  lines.push("export default function App({ callTool, storage }: Props) {")
  if (collection) {
    lines.push(
      "  const [rows, setRows] = useState<Row[]>([])",
      "  const [draft, setDraft] = useState<Record<string, string>>(EMPTY)",
      "  const [busy, setBusy] = useState(false)",
      "  const [error, setError] = useState(\"\")",
      "  const load = () => storage.read(COLLECTION, { orderBy: \"createdAt\", order: \"desc\", limit: 100 }).then((data) => setRows(data.rows), (cause: Error) => setError(cause.message))",
      "  useEffect(() => { void load() }, [storage])",
      "  const add = async () => {",
      "    setBusy(true)",
      "    setError(\"\")",
      "    try {",
      "      await storage.insert(COLLECTION, Object.fromEntries(FIELDS.map((field) => [field.name, typed(field.type, draft[field.name] ?? \"\")])))",
      "      setDraft(EMPTY)",
      "      await load()",
      "    } catch (cause) {",
      "      setError(cause instanceof Error ? cause.message : String(cause))",
      "    } finally {",
      "      setBusy(false)",
      "    }",
      "  }",
    )
  }
  if (tools.length) lines.push("  const [output, setOutput] = useState(\"\")")
  lines.push("  return (", "    <main className=\"app\">", `      <h1>${title.replace(/[{}<>]/g, "")}</h1>`)
  if (collection) {
    lines.push(
      "      {!storage.available ? <p role=\"status\">Saved data is unavailable right now.</p> : null}",
      "      {error ? <p role=\"alert\">{error}</p> : null}",
      "      <table>",
      "        <thead><tr>{FIELDS.map((field) => <th key={field.name}>{field.name}</th>)}</tr></thead>",
      "        <tbody>{rows.map((row) => <tr key={row.id}>{FIELDS.map((field) => <td key={field.name}>{String(row.values[field.name] ?? \"\")}</td>)}</tr>)}</tbody>",
      "      </table>",
      "      {storage.available ? (",
      "        <form onSubmit={(event) => { event.preventDefault(); void add() }}>",
      "          {FIELDS.map((field) => (",
      "            <label key={field.name}>",
      "              {field.name}",
      "              {field.options ? (",
      "                <select value={draft[field.name]} onChange={(event) => setDraft({ ...draft, [field.name]: event.target.value })}>",
      "                  {field.options.map((option) => <option key={option}>{option}</option>)}",
      "                </select>",
      "              ) : (",
      "                <input value={draft[field.name]} onChange={(event) => setDraft({ ...draft, [field.name]: event.target.value })} />",
      "              )}",
      "            </label>",
      "          ))}",
      "          <button type=\"submit\" disabled={busy}>Add</button>",
      "        </form>",
      "      ) : null}",
    )
  }
  for (const tool of tools)
    lines.push(`      <button onClick={() => callTool(${JSON.stringify(tool.name)}, {}).then((value) => setOutput(JSON.stringify(value, null, 2)), (cause: Error) => setOutput(cause.message))}>Run ${tool.name}</button>`)
  if (tools.length) lines.push("      {output ? <pre>{output}</pre> : null}")
  if (!collection && !tools.length) lines.push("      <p>Replace this with the artifact.</p>")
  lines.push("    </main>", "  )", "}", "")
  return {
    reactSource: lines.join("\n"),
    cssSource: ".app { display: grid; gap: 12px; }\ntable { border-collapse: collapse; }\nth, td { border-bottom: 1px solid color-mix(in srgb, currentColor 15%, transparent); padding: 4px 8px; text-align: left; }\nform { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; }\nlabel { display: grid; gap: 2px; }\n",
  }
}

export async function prepareArtifact(db: Db, member: Member, input: unknown, fetcher: Fetcher) {
  const parsed = prepareMcpAppInputSchema.parse(input)
  const tools = await resolveTools(db, member, parsed.tools, fetcher)
  return {
    preparationId: randomUUID(),
    title: parsed.title,
    tools,
    starter: starter(parsed.title, parsed.storage, tools),
    nextSteps: [
      "Edit the starter. reactSource is one TSX module that export defaults a React component; it may import only react, react-dom and @modelcontextprotocol/ext-apps.",
      "The component receives callTool(name, args) for the declared tools and storage (read, insert, update, remove) for the declared collections.",
      "The artifact runs offline in a sandbox: no network requests, no external scripts, fonts or images except data: URLs.",
      "Call create_app with the same title, tools and storage plus reactSource, cssSource and a textFallback that says what the artifact shows.",
      "Fix any compile error create_app returns and call it again.",
    ],
  }
}

async function buildRevision(db: Db, member: Member, artifactId: string, input: { title: string; description?: string | undefined; reactSource: string; cssSource?: string | undefined; textFallback: string }, tools: readonly McpAppToolBinding[], storage: McpAppStorage | undefined) {
  const compiled = await compileArtifact({ title: input.title, reactSource: input.reactSource, cssSource: input.cssSource ?? "" })
  return () => {
    const id = sortableId("cov")
    db.prepare(
      "INSERT INTO artifact_revisions (id, artifact_id, title, description, react_source, css_source, text_fallback, tools, storage, html, digest, source_digest, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      artifactId,
      input.title,
      input.description ?? null,
      input.reactSource,
      input.cssSource ?? "",
      input.textFallback,
      JSON.stringify(tools),
      storage ? JSON.stringify(storage) : null,
      compiled.html,
      compiled.resourceDigest,
      compiled.sourceDigest,
      member.id,
      now(),
    )
    return id
  }
}

export async function createArtifact(db: Db, member: Member, input: unknown, fetcher: Fetcher) {
  const parsed = createMcpAppInputSchema.parse(input)
  refusePublic(parsed)
  const tools = await resolveTools(db, member, parsed.tools, fetcher)
  const artifactId = sortableId("cob")
  const insertRevision = await buildRevision(db, member, artifactId, parsed, tools, parsed.storage)
  return transaction(db, () => {
    const plugin = insertPlugin(db, { id: sortableId("plg"), name: parsed.title, description: parsed.description ?? "", ownerId: member.id })
    db.prepare("INSERT INTO artifacts (id, plugin_id, owner_member_id, title, description, current_revision_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', ?, ?)").run(
      artifactId,
      plugin.id,
      member.id,
      parsed.title,
      parsed.description ?? null,
      now(),
      now(),
    )
    const revisionId = insertRevision()
    db.prepare("UPDATE artifacts SET current_revision_id = ? WHERE id = ?").run(revisionId, artifactId)
    const artifact = getArtifact(db, artifactId)
    if (!artifact) throw new ArtifactError(404, "mcp_app_not_found", "The artifact was not saved")
    return { artifact, revision: currentRevision(db, artifact) }
  })
}

export async function updateArtifact(db: Db, member: Member, input: unknown, fetcher: Fetcher) {
  const parsed = updateMcpAppInputSchema.parse(input)
  refusePublic(parsed)
  const existing = mustOpen(db, member, parsed.appId)
  if (!canDelete(db, member, existing)) throw new ArtifactError(403, "forbidden", "Only the artifact's owner or a library manager can change it")
  if (existing.current_revision_id !== parsed.expectedRevisionId)
    throw new ArtifactError(409, "revision_conflict", `The artifact changed since you read it: its current revision is ${existing.current_revision_id}, not ${parsed.expectedRevisionId}. Call read_app, merge your changes, and update again.`)
  const previous = currentRevision(db, existing)
  const tools = parsed.tools === undefined ? bindingsOf(previous) : await resolveTools(db, member, parsed.tools, fetcher)
  const storage = parsed.storage === undefined ? storageOf(previous) : parsed.storage ?? undefined
  const insertRevision = await buildRevision(db, member, existing.id, parsed, tools, storage)
  return transaction(db, () => {
    const current = getArtifact(db, existing.id)
    if (!current || current.current_revision_id !== parsed.expectedRevisionId)
      throw new ArtifactError(409, "revision_conflict", "The artifact changed while this update was being built. Call read_app and update again.")
    const revisionId = insertRevision()
    db.prepare("UPDATE artifacts SET current_revision_id = ?, title = ?, description = ?, updated_at = ? WHERE id = ?").run(revisionId, parsed.title, parsed.description ?? null, now(), current.id)
    db.prepare("UPDATE plugins SET name = ?, description = ?, updated_at = ? WHERE id = ?").run(parsed.title, parsed.description ?? "", now(), current.plugin_id)
    const artifact = getArtifact(db, current.id)
    if (!artifact) throw new ArtifactError(404, "mcp_app_not_found", "The artifact was not saved")
    return { artifact, revision: currentRevision(db, artifact) }
  })
}

export function readArtifact(db: Db, member: Member, input: unknown) {
  const { appId } = readMcpAppInputSchema.parse(input)
  const artifact = mustOpen(db, member, appId)
  const revision = currentRevision(db, artifact)
  const storage = storageOf(revision)
  return { app: summaryOf(artifact, revision), reactSource: revision.react_source, cssSource: revision.css_source, ...(storage ? { storage } : {}) }
}

export function deleteArtifact(db: Db, member: Member, id: string) {
  const artifact = getArtifact(db, id)
  if (!artifact || !canOpen(db, member, artifact)) throw new ArtifactError(404, "mcp_app_not_found", "No such artifact")
  if (!canDelete(db, member, artifact)) throw new ArtifactError(403, "forbidden", "Only the artifact's owner or a library manager can delete it")
  transaction(db, () => {
    db.prepare("DELETE FROM artifacts WHERE id = ?").run(artifact.id)
    db.prepare("DELETE FROM plugins WHERE id = ?").run(artifact.plugin_id)
  })
  return artifact
}

function ownerOf(db: Db, artifact: Artifact) {
  const owner = getMember(db, artifact.owner_member_id)
  if (!owner) throw new ArtifactError(404, "mcp_app_not_found", "This artifact's owner is no longer a member")
  return owner
}

export function storageStatus(db: Db, artifact: Artifact, revision: Revision) {
  const storage = storageOf(revision)
  return { available: storage !== undefined && !effectiveRetention(db, ownerOf(db, artifact)).zeroDataRetention, collections: storage?.collections.map((collection) => collection.name) ?? [] }
}

function collectionOf(revision: Revision, name: string) {
  const storage = storageOf(revision)
  if (!storage) throw new ArtifactError(400, "storage_not_declared", "This artifact does not save data. Update it with a storage declaration first.")
  const collection = storage.collections.find((candidate) => candidate.name === name)
  if (!collection) throw new ArtifactError(400, "unknown_collection", `This artifact has no collection named ${name}. It has: ${storage.collections.map((candidate) => candidate.name).join(", ")}.`)
  return collection
}

function assertAvailable(db: Db, artifact: Artifact) {
  if (effectiveRetention(db, ownerOf(db, artifact)).zeroDataRetention)
    throw new ArtifactError(403, "storage_unavailable", "Saved data is off for this artifact because zero data retention applies to its owner. Nothing was read or saved.")
}

function checkValue(field: McpAppStorageField, value: Value) {
  if (value === null) return
  const fail = (expected: string) => new ArtifactError(400, "invalid_value", `${field.name} must be ${expected}`)
  if (field.type === "text") {
    if (typeof value !== "string") throw fail("text")
    if (value.length > MCP_APP_STORAGE_MAX_TEXT_LENGTH) throw fail(`at most ${MCP_APP_STORAGE_MAX_TEXT_LENGTH} characters`)
    if (field.options && !field.options.includes(value)) throw fail(`one of ${field.options.join(", ")}`)
  }
  if (field.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) throw fail("a number")
  if (field.type === "boolean" && typeof value !== "boolean") throw fail("true or false")
  if (field.type === "date" && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value) || Number.isNaN(Date.parse(value))))
    throw fail("a date such as 2026-04-30 or 2026-04-30T09:00:00Z")
}

function checkValues(collection: McpAppStorageCollection, values: Record<string, Value>) {
  const fields = new Map(collection.fields.map((field) => [field.name, field]))
  for (const [name, value] of Object.entries(values)) {
    const field = fields.get(name)
    if (!field) throw new ArtifactError(400, "invalid_value", `${collection.name} has no field named ${name}. Its fields are ${collection.fields.map((item) => item.name).join(", ")}.`)
    checkValue(field, value)
  }
  for (const field of collection.fields)
    if (field.required && (values[field.name] === undefined || values[field.name] === null || values[field.name] === ""))
      throw new ArtifactError(400, "invalid_value", `${field.name} is required`)
}

function visibleValues(collection: McpAppStorageCollection, row: StoredRow) {
  const stored = Values.parse(parseJson(row.data))
  return Object.fromEntries(collection.fields.flatMap((field) => (stored[field.name] === undefined ? [] : [[field.name, stored[field.name] ?? null]])))
}

function rowJson(collection: McpAppStorageCollection, row: StoredRow, member: Member, emails: Map<string, string>) {
  return {
    id: row.id,
    values: visibleValues(collection, row),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    createdBy: emails.get(row.created_by) ?? "a former member",
    updatedBy: emails.get(row.updated_by) ?? "a former member",
    mine: row.created_by === member.id,
  }
}

function rowsOf(db: Db, artifact: Artifact, collection: McpAppStorageCollection, member: Member) {
  const rows = many(StoredRow, db.prepare("SELECT id, collection, data, created_by, updated_by, created_at, updated_at FROM artifact_rows WHERE artifact_id = ? AND collection = ? ORDER BY created_at, id").all(artifact.id, collection.name))
  return collection.scope === "personal" ? rows.filter((row) => row.created_by === member.id) : rows
}

const memberEmails = (db: Db) => new Map(listMembers(db).map((person) => [person.id, person.email]))

function sortKey(collection: McpAppStorageCollection, row: StoredRow, orderBy: string): Value {
  if (orderBy === "createdAt") return row.created_at
  if (orderBy === "updatedAt") return row.updated_at
  return visibleValues(collection, row)[orderBy] ?? null
}

function compare(left: Value, right: Value) {
  if (left === right) return 0
  if (left === null) return 1
  if (right === null) return -1
  return left < right ? -1 : 1
}

export function readStorage(db: Db, member: Member, artifact: Artifact, input: unknown) {
  const parsed = mcpAppStorageReadInputSchema.parse(input)
  assertAvailable(db, artifact)
  const collection = collectionOf(currentRevision(db, artifact), parsed.collection)
  const orderBy = parsed.orderBy ?? "createdAt"
  if (orderBy !== "createdAt" && orderBy !== "updatedAt" && !collection.fields.some((field) => field.name === orderBy))
    throw new ArtifactError(400, "invalid_value", `orderBy must be createdAt, updatedAt or a field of ${collection.name}`)
  const where = Object.entries(parsed.where ?? {})
  for (const [name] of where)
    if (name !== "id" && !collection.fields.some((field) => field.name === name)) throw new ArtifactError(400, "invalid_value", `${collection.name} has no field named ${name}`)
  const matching = rowsOf(db, artifact, collection, member).filter((row) => {
    const values = visibleValues(collection, row)
    return where.every(([name, value]) => (name === "id" ? row.id === value : (values[name] ?? null) === value))
  })
  const direction = parsed.order === "desc" ? -1 : 1
  matching.sort((left, right) => direction * compare(sortKey(collection, left, orderBy), sortKey(collection, right, orderBy)))
  const limit = parsed.limit ?? 50
  const offset = parsed.offset ?? 0
  const emails = memberEmails(db)
  return {
    collection: collection.name,
    rows: matching.slice(offset, offset + Math.min(limit, MCP_APP_STORAGE_MAX_READ_ROWS)).map((row) => rowJson(collection, row, member, emails)),
    total: matching.length,
    limit,
    offset,
  }
}

export function writeStorage(db: Db, member: Member, artifact: Artifact, input: unknown) {
  const parsed = mcpAppStorageWriteInputSchema.parse(input)
  assertAvailable(db, artifact)
  const collection = collectionOf(currentRevision(db, artifact), parsed.collection)
  const retention = effectiveRetention(db, ownerOf(db, artifact))
  const emails = memberEmails(db)
  return transaction(db, () => {
    const at = now()
    if (parsed.action === "insert") {
      const values = parsed.values ?? {}
      checkValues(collection, values)
      const data = JSON.stringify(values)
      const bytes = Buffer.byteLength(data, "utf8")
      if (bytes > MCP_APP_STORAGE_MAX_ROW_BYTES) throw new ArtifactError(400, "row_too_large", `A row holds at most ${MCP_APP_STORAGE_MAX_ROW_BYTES / 1024} KB`)
      const totals = one(Totals, db.prepare("SELECT count(*) AS n, sum(bytes) AS bytes FROM artifact_rows WHERE artifact_id = ?").get(artifact.id))
      if ((totals?.n ?? 0) + 1 > MAX_ROWS_PER_ARTIFACT || (totals?.bytes ?? 0) + bytes > MAX_BYTES_PER_ARTIFACT)
        throw new ArtifactError(409, "storage_full", `This artifact's saved data is full (${MAX_ROWS_PER_ARTIFACT} rows or ${MAX_BYTES_PER_ARTIFACT / 1024 / 1024} MiB). Remove rows first.`)
      const id = newId("row")
      db.prepare(
        "INSERT INTO artifact_rows (id, artifact_id, collection, data, bytes, created_by, updated_by, created_at, updated_at, delete_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, artifact.id, collection.name, data, bytes, member.id, member.id, at, at, at + retention.transcriptDays * DAY)
      const row = one(StoredRow, db.prepare("SELECT id, collection, data, created_by, updated_by, created_at, updated_at FROM artifact_rows WHERE id = ?").get(id))
      if (!row) throw new ArtifactError(404, "row_not_found", "The row was not saved")
      return { collection: collection.name, action: parsed.action, id, row: rowJson(collection, row, member, emails) }
    }
    if (!parsed.id) throw new ArtifactError(400, "invalid_value", `Pass the id of the row to ${parsed.action}`)
    const row = rowsOf(db, artifact, collection, member).find((candidate) => candidate.id === parsed.id)
    if (!row) throw new ArtifactError(404, "row_not_found", `No row ${parsed.id} in ${collection.name}`)
    if ((collection.edit === "creator" || collection.scope === "personal") && row.created_by !== member.id)
      throw new ArtifactError(403, "forbidden", "Only the person who added this row can change or remove it")
    if (parsed.action === "delete") {
      db.prepare("DELETE FROM artifact_rows WHERE id = ?").run(row.id)
      return { collection: collection.name, action: parsed.action, id: row.id }
    }
    const merged: Record<string, Value> = { ...Values.parse(parseJson(row.data)), ...(parsed.values ?? {}) }
    checkValues(collection, Object.fromEntries(Object.entries(merged).filter(([name]) => collection.fields.some((field) => field.name === name))))
    const data = JSON.stringify(merged)
    const bytes = Buffer.byteLength(data, "utf8")
    if (bytes > MCP_APP_STORAGE_MAX_ROW_BYTES) throw new ArtifactError(400, "row_too_large", `A row holds at most ${MCP_APP_STORAGE_MAX_ROW_BYTES / 1024} KB`)
    db.prepare("UPDATE artifact_rows SET data = ?, bytes = ?, updated_by = ?, updated_at = ?, delete_after = ? WHERE id = ?").run(data, bytes, member.id, at, at + retention.transcriptDays * DAY, row.id)
    const updated = one(StoredRow, db.prepare("SELECT id, collection, data, created_by, updated_by, created_at, updated_at FROM artifact_rows WHERE id = ?").get(row.id))
    if (!updated) throw new ArtifactError(404, "row_not_found", "The row was removed")
    return { collection: collection.name, action: parsed.action, id: row.id, row: rowJson(collection, updated, member, emails) }
  })
}

export async function callBoundTool(db: Db, viewer: Member, binding: McpAppToolBinding, args: Json, fetcher: Fetcher) {
  const match = CONNECTOR_CAPABILITY.exec(binding.capability)
  if (binding.kind !== "mcp" || !match?.[1] || !match[2]) throw new ArtifactError(400, "unsupported_tool", `${binding.name} cannot run in Seyali`)
  try {
    const connection = usableConnection(db, viewer, match[1])
    assertInternalHost(db, connection.url)
    const secret = credentialFor(db, connection, viewer)
    if (secret === undefined) throw new ArtifactError(403, "connector_needs_key", `${connection.name} needs your key. Add it in Seyali Agent's connectors, then try again.`)
    return await callRemoteTool({ url: connection.url, secret, fetcher }, match[2], args)
  } catch (failure) {
    if (failure instanceof ConnectorError) throw new ArtifactError(403, "connector_unavailable", `${binding.name} uses a connector you cannot use: ${failure.message}`)
    if (failure instanceof RemoteMcpError) throw new ArtifactError(400, "connector_unavailable", `${binding.name}: the connector ${failure.message}`)
    throw failure
  }
}

export function artifactListJson(db: Db, member: Member) {
  return artifactsFor(db, member).map((artifact) => {
    const revision = currentRevision(db, artifact)
    const serverName = appHostServerName(artifact.id)
    return {
      connectionId: artifact.id,
      serverName,
      toolName: MCP_APP_LAUNCH_TOOL_NAME,
      projectedToolName: `${serverName}_${MCP_APP_LAUNCH_TOOL_NAME}`,
      resourceUri: mcpAppResourceUri(artifact.id, revision.id),
      title: revision.title,
      description: revision.description,
      pluginId: artifact.plugin_id,
      pluginName: pluginOf(db, artifact).name,
      requiresApproval: false,
      isOwner: artifact.owner_member_id === member.id,
      canDelete: canDelete(db, member, artifact),
    }
  })
}

export function savedRowCount(db: Db, artifactId: string) {
  return one(Totals, db.prepare("SELECT count(*) AS n, sum(bytes) AS bytes FROM artifact_rows WHERE artifact_id = ?").get(artifactId))?.n ?? 0
}
