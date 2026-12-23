import { z } from "zod"
import type { Db } from "./db.ts"
import { memberGroupIds, permissionsOf, type Member } from "./identity.ts"
import { newId, now } from "./ids.ts"
import { many, one, parseJson } from "./json.ts"
import { readSettings } from "./settings.ts"
import { outboundAllowed } from "./tenant.ts"

export class ConnectorError extends Error {
  readonly status: 400 | 403 | 404
  constructor(status: 400 | 403 | 404, message: string) {
    super(message)
    this.status = status
  }
}

const Access = z.object({
  orgWide: z.boolean().default(false),
  memberIds: z.array(z.string()).max(1_000).default([]),
  teamIds: z.array(z.string()).max(1_000).default([]),
})

export const ConnectionInput = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(""),
  url: z.string().trim().url(),
  authType: z.enum(["none", "apikey"]).default("none"),
  credentialMode: z.enum(["shared", "per_member"]).default("shared"),
  apiKey: z.string().min(1).max(4_096).optional(),
  access: Access.default({ orgWide: true, memberIds: [], teamIds: [] }),
})

const ConnectionRow = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  url: z.string(),
  auth_type: z.enum(["none", "apikey"]),
  credential_mode: z.enum(["shared", "per_member"]),
  shared_secret: z.string().nullable(),
  access: z.string(),
  enabled: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Connection = z.infer<typeof ConnectionRow>

const CredentialRow = z.object({ secret: z.string(), updated_at: z.number() })

export function canManageConnectors(db: Db, member: Member) {
  return permissionsOf(db, member).has("connectors.manage")
}

export function assertInternalHost(db: Db, url: string) {
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ConnectorError(400, "A connector must be an http or https address")
  if (parsed.username || parsed.password) throw new ConnectorError(400, "Put credentials in the connector's key, not its address")
  const domains = readSettings(db).collaboration.connectorDomains
  if (!domains.length) throw new ConnectorError(400, "List your internal connector domains under Data & compliance › Connectors first")
  const host = parsed.hostname.toLowerCase()
  if (!domains.some((domain) => host === domain || host.endsWith(`.${domain}`)))
    throw new ConnectorError(400, `${host} is not in your connector domains (${domains.join(", ")})`)
}

function accessOf(connection: Connection) {
  return Access.parse(parseJson(connection.access))
}

export function getConnection(db: Db, id: string) {
  return one(ConnectionRow, db.prepare("SELECT * FROM mcp_connections WHERE id = ?").get(id))
}

export function listConnections(db: Db) {
  return many(ConnectionRow, db.prepare("SELECT * FROM mcp_connections ORDER BY name").all())
}

export function canUse(db: Db, member: Member, connection: Connection) {
  if (!connection.enabled) return false
  const access = accessOf(connection)
  if (access.orgWide || access.memberIds.includes(member.id)) return true
  const groups = new Set(memberGroupIds(db, member.id))
  return access.teamIds.some((id) => groups.has(id))
}

export function memberSecret(db: Db, connection: Connection, member: Member) {
  return one(CredentialRow, db.prepare("SELECT secret, updated_at FROM mcp_member_credentials WHERE connection_id = ? AND member_id = ?").get(connection.id, member.id))
}

export function credentialFor(db: Db, connection: Connection, member: Member): string | null | undefined {
  if (connection.auth_type === "none") return null
  if (connection.credential_mode === "shared") return connection.shared_secret ?? undefined
  return memberSecret(db, connection, member)?.secret
}

export function createConnection(db: Db, member: Member, input: unknown) {
  if (!canManageConnectors(db, member)) throw new ConnectorError(403, "You need the connectors.manage permission")
  if (!outboundAllowed(db)) throw new ConnectorError(403, "Connectors are part of the Enterprise plan")
  const parsed = ConnectionInput.parse(input)
  assertInternalHost(db, parsed.url)
  const id = newId("emc")
  db.prepare(
    "INSERT INTO mcp_connections (id, name, description, url, auth_type, credential_mode, shared_secret, access, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
  ).run(
    id,
    parsed.name,
    parsed.description,
    parsed.url,
    parsed.authType,
    parsed.credentialMode,
    parsed.authType === "apikey" && parsed.credentialMode === "shared" ? parsed.apiKey ?? null : null,
    JSON.stringify(parsed.access),
    now(),
    now(),
  )
  const created = getConnection(db, id)
  if (!created) throw new ConnectorError(404, "The connector was not saved")
  return created
}

function mustManage(db: Db, member: Member, id: string) {
  if (!canManageConnectors(db, member)) throw new ConnectorError(403, "You need the connectors.manage permission")
  const connection = getConnection(db, id)
  if (!connection) throw new ConnectorError(404, "No such connector")
  return connection
}

export function setSharedSecret(db: Db, member: Member, id: string, apiKey: string) {
  const connection = mustManage(db, member, id)
  db.prepare("UPDATE mcp_connections SET shared_secret = ?, updated_at = ? WHERE id = ?").run(apiKey, now(), connection.id)
}

export function setEnabled(db: Db, member: Member, id: string, enabled: boolean) {
  const connection = mustManage(db, member, id)
  db.prepare("UPDATE mcp_connections SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, now(), connection.id)
}

export function deleteConnection(db: Db, member: Member, id: string) {
  const connection = mustManage(db, member, id)
  db.prepare("DELETE FROM mcp_connections WHERE id = ?").run(connection.id)
  return connection
}

export function usableConnection(db: Db, member: Member, id: string) {
  const connection = getConnection(db, id)
  if (!connection || !canUse(db, member, connection)) throw new ConnectorError(404, "No such connector")
  return connection
}

export function setMemberSecret(db: Db, member: Member, id: string, apiKey: string) {
  const connection = usableConnection(db, member, id)
  if (connection.credential_mode !== "per_member") throw new ConnectorError(400, "This connector uses one shared key")
  db.prepare(
    "INSERT INTO mcp_member_credentials (connection_id, member_id, secret, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(connection_id, member_id) DO UPDATE SET secret = excluded.secret, updated_at = excluded.updated_at",
  ).run(connection.id, member.id, apiKey, now())
}

export function clearMemberSecret(db: Db, member: Member, id: string) {
  const connection = usableConnection(db, member, id)
  db.prepare("DELETE FROM mcp_member_credentials WHERE connection_id = ? AND member_id = ?").run(connection.id, member.id)
}

export function connectionJson(db: Db, connection: Connection, member: Member) {
  const credential = credentialFor(db, connection, member)
  const ready = credential !== undefined
  const mine = connection.credential_mode === "per_member" ? memberSecret(db, connection, member) : undefined
  return {
    id: connection.id,
    name: connection.name,
    url: connection.url,
    authType: connection.auth_type,
    credentialMode: connection.credential_mode,
    exposeDirectly: true,
    connected: ready,
    connectedAt: ready ? new Date(mine?.updated_at ?? connection.updated_at).toISOString() : null,
    connectedForMe: ready,
    setupRequired: !ready,
    credentialHealth: ready ? "ready" : "reconnect_required",
    reconnectActionOwner: ready ? null : connection.credential_mode === "per_member" ? "member" : "organization_admin",
  }
}

export function adminConnectionJson(connection: Connection) {
  return {
    id: connection.id,
    name: connection.name,
    description: connection.description,
    url: connection.url,
    authType: connection.auth_type,
    credentialMode: connection.credential_mode,
    sharedKey: connection.shared_secret ? "set" : null,
    access: accessOf(connection),
    enabled: connection.enabled === 1,
    updatedAt: new Date(connection.updated_at).toISOString(),
  }
}

export function serverIndex(db: Db, member: Member, origin: string) {
  return {
    schemaVersion: "openwork.connect/mcp-servers/1",
    servers: listConnections(db)
      .filter((connection) => canUse(db, member, connection) && credentialFor(db, connection, member) !== undefined)
      .slice(0, 100)
      .map((connection) => ({
        connectionId: connection.id,
        name: connection.name,
        description: connection.description,
        url: `${origin}/mcp/connections/${connection.id}`,
        exposeDirectly: true,
      })),
  }
}
