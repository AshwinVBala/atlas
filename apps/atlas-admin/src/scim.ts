import { Hono } from "hono"
import type { Context } from "hono"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import {
  addGroupMember,
  authenticate,
  createGroup,
  createMember,
  deleteGroup,
  findMemberByEmail,
  getGroup,
  getMember,
  groupMemberIds,
  IdentityError,
  listGroups,
  listMembers,
  removeGroupMember,
  removeMember,
  renameGroup,
  setGroupMembers,
  updateMember,
  type Group,
  type Member,
} from "./identity.ts"
import { readSettings } from "./settings.ts"

const USER = "urn:ietf:params:scim:schemas:core:2.0:User"
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group"
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error"
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"

type Json = Record<string, unknown>
type Env = { Variables: { actor: Member } }

/**
 * SCIM 2.0 provisioning (RFC 7643/7644) for Okta, Microsoft Entra ID, and Google Workspace: people and groups are
 * created, updated, deactivated, and removed by the identity provider. Deactivating someone suspends them and signs
 * them out everywhere.
 */
export function scimRoutes(db: Db) {
  const app = new Hono<Env>()

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["scim"]) : undefined
    if (!auth) return scimError(c, 401, "Invalid SCIM token")
    c.set("actor", auth.member)
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof IdentityError) return scimError(c, error.status, error.message, error.status === 409 ? "uniqueness" : undefined)
    if (error instanceof SyntaxError) return scimError(c, 400, "The request body is not JSON", "invalidSyntax")
    console.error(error)
    return scimError(c, 500, "Internal error")
  })

  app.get("/ServiceProviderConfig", (c) =>
    c.json({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "An Atlas SCIM token" }],
    }),
  )

  // People
  app.get("/Users", (c) => {
    const filter = parseFilter(c.req.query("filter"))
    const all = listMembers(db).filter((member) => {
      if (!filter) return true
      if (filter.attribute === "username" || filter.attribute === "emails.value") return member.email === filter.value.toLowerCase()
      if (filter.attribute === "externalid") return member.external_id === filter.value
      return false
    })
    return c.json(page(c, all.map(toUser)))
  })
  app.get("/Users/:id", (c) => {
    const member = getMember(db, c.req.param("id"))
    return member ? c.json(toUser(member)) : scimError(c, 404, "No such user")
  })
  app.post("/Users", async (c) => {
    const body = (await c.req.json()) as Json
    const email = userEmail(body)
    if (!email) return scimError(c, 400, "userName must be an email address", "invalidValue")
    if (findMemberByEmail(db, email)) return scimError(c, 409, `${email} already exists`, "uniqueness")
    const member = createMember(
      db,
      { email, name: displayName(body), source: "scim", externalId: typeof body.externalId === "string" ? body.externalId : null },
      readSettings(db).domains,
    )
    if (body.active === false || body.active === "False" || body.active === "false")
      updateMember(db, member.id, { status: "suspended" }, c.get("actor"))
    log(c, db, "scim.user.created", email)
    return c.json(toUser(getMember(db, member.id) as Member), 201)
  })
  app.put("/Users/:id", async (c) => {
    const member = getMember(db, c.req.param("id"))
    if (!member) return scimError(c, 404, "No such user")
    const body = (await c.req.json()) as Json
    const active = parseBoolean(body.active)
    const updated = updateMember(db, member.id, { name: displayName(body) || member.name, ...(active === undefined ? {} : { status: active ? "active" : "suspended" }) }, c.get("actor"))
    log(c, db, "scim.user.replaced", member.email, { active: updated.status === "active" })
    return c.json(toUser(updated))
  })
  app.patch("/Users/:id", async (c) => {
    const member = getMember(db, c.req.param("id"))
    if (!member) return scimError(c, 404, "No such user")
    const operations = patchOperations(await c.req.json())
    const patch: { name?: string; status?: Member["status"] } = {}
    for (const operation of operations) {
      const values = operation.path ? { [operation.path]: operation.value } : (operation.value as Json)
      for (const [path, value] of Object.entries(values ?? {})) {
        const key = path.toLowerCase()
        if (key === "active") {
          const active = parseBoolean(value)
          if (active !== undefined) patch.status = active ? "active" : "suspended"
        }
        if (key === "displayname" && typeof value === "string") patch.name = value
        if (key === "name.formatted" && typeof value === "string") patch.name = value
      }
    }
    const updated = updateMember(db, member.id, patch, c.get("actor"))
    log(c, db, patch.status === "suspended" ? "scim.user.deactivated" : "scim.user.updated", member.email, patch)
    return c.json(toUser(updated))
  })
  app.delete("/Users/:id", (c) => {
    const member = getMember(db, c.req.param("id"))
    if (!member) return scimError(c, 404, "No such user")
    removeMember(db, member.id, c.get("actor"))
    log(c, db, "scim.user.deleted", member.email)
    return c.body(null, 204)
  })

  // Groups
  app.get("/Groups", (c) => {
    const filter = parseFilter(c.req.query("filter"))
    const all = listGroups(db).filter((group) => {
      if (!filter) return true
      if (filter.attribute === "displayname") return group.name.toLowerCase() === filter.value.toLowerCase()
      if (filter.attribute === "externalid") return group.external_id === filter.value
      return false
    })
    const excludeMembers = c.req.query("excludedAttributes")?.includes("members") ?? false
    return c.json(page(c, all.map((group) => toGroup(db, group, excludeMembers))))
  })
  app.get("/Groups/:id", (c) => {
    const group = getGroup(db, c.req.param("id"))
    return group ? c.json(toGroup(db, group)) : scimError(c, 404, "No such group")
  })
  app.post("/Groups", async (c) => {
    const body = (await c.req.json()) as Json
    const group = createGroup(db, { name: String(body.displayName ?? ""), source: "scim", externalId: typeof body.externalId === "string" ? body.externalId : null })
    setGroupMembers(db, group.id, memberValues(body.members))
    log(c, db, "scim.group.created", group.name)
    return c.json(toGroup(db, group), 201)
  })
  app.put("/Groups/:id", async (c) => {
    const group = getGroup(db, c.req.param("id"))
    if (!group) return scimError(c, 404, "No such group")
    const body = (await c.req.json()) as Json
    if (typeof body.displayName === "string") renameGroup(db, group.id, body.displayName)
    setGroupMembers(db, group.id, memberValues(body.members))
    log(c, db, "scim.group.replaced", group.name)
    return c.json(toGroup(db, getGroup(db, group.id) as Group))
  })
  app.patch("/Groups/:id", async (c) => {
    const group = getGroup(db, c.req.param("id"))
    if (!group) return scimError(c, 404, "No such group")
    for (const operation of patchOperations(await c.req.json())) {
      const path = operation.path?.toLowerCase() ?? ""
      if (path === "displayname" || (!path && typeof (operation.value as Json | undefined)?.displayName === "string")) {
        renameGroup(db, group.id, String(path ? operation.value : (operation.value as Json).displayName))
        continue
      }
      // Entra removes one member with `members[value eq "id"]`.
      const single = operation.path?.match(/^members\[value eq "([^"]+)"\]$/i)?.[1]
      const ids = single ? [single] : memberValues(path === "members" ? operation.value : (operation.value as Json | undefined)?.members)
      if (operation.op === "add") for (const id of ids) addGroupMember(db, group.id, id)
      else if (operation.op === "remove") {
        if (path === "members" && !single && operation.value === undefined) setGroupMembers(db, group.id, [])
        else for (const id of ids) removeGroupMember(db, group.id, id)
      } else if (operation.op === "replace" && (path === "members" || ids.length)) setGroupMembers(db, group.id, ids)
    }
    log(c, db, "scim.group.updated", group.name)
    return c.json(toGroup(db, getGroup(db, group.id) as Group))
  })
  app.delete("/Groups/:id", (c) => {
    const group = getGroup(db, c.req.param("id"))
    if (!group) return scimError(c, 404, "No such group")
    deleteGroup(db, group.id)
    log(c, db, "scim.group.deleted", group.name)
    return c.body(null, 204)
  })

  return app
}

function log(c: Context<Env>, db: Db, action: string, target: string, detail: Record<string, unknown> = {}) {
  audit(db, { actor: `scim:${c.get("actor").email}`, action, target, detail })
}

function toUser(member: Member) {
  const [givenName = "", ...rest] = member.name.split(" ")
  return {
    schemas: [USER],
    id: member.id,
    externalId: member.external_id ?? undefined,
    userName: member.email,
    displayName: member.name || member.email,
    name: { formatted: member.name, givenName, familyName: rest.join(" ") },
    emails: [{ value: member.email, primary: true, type: "work" }],
    active: member.status === "active",
    meta: { resourceType: "User", created: new Date(member.created_at).toISOString(), location: `/scim/v2/Users/${member.id}` },
  }
}

function toGroup(db: Db, group: Group, excludeMembers = false) {
  return {
    schemas: [GROUP],
    id: group.id,
    externalId: group.external_id ?? undefined,
    displayName: group.name,
    ...(excludeMembers ? {} : { members: groupMemberIds(db, group.id).map((value) => ({ value, $ref: `/scim/v2/Users/${value}` })) }),
    meta: { resourceType: "Group", created: new Date(group.created_at).toISOString(), location: `/scim/v2/Groups/${group.id}` },
  }
}

function page<T>(c: Context<Env>, all: T[]) {
  const startIndex = Math.max(1, Number(c.req.query("startIndex") ?? 1) || 1)
  const count = Math.min(200, Math.max(0, Number(c.req.query("count") ?? 100) || 0))
  return { schemas: [LIST], totalResults: all.length, startIndex, itemsPerPage: Math.min(count, Math.max(0, all.length - startIndex + 1)), Resources: all.slice(startIndex - 1, startIndex - 1 + count) }
}

/** Only `attribute eq "value"` filters, which is what Okta, Entra, and Google send. */
function parseFilter(filter: string | undefined) {
  if (!filter) return undefined
  const match = filter.match(/^\s*([\w.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i)
  if (!match) return { attribute: "unsupported", value: "" }
  return { attribute: (match[1] as string).toLowerCase(), value: (match[2] as string).replace(/\\(.)/g, "$1") }
}

function userEmail(body: Json) {
  const primary = Array.isArray(body.emails) ? (body.emails as Json[]).find((email) => email.primary) ?? (body.emails as Json[])[0] : undefined
  const candidate = typeof body.userName === "string" && body.userName.includes("@") ? body.userName : primary?.value
  return typeof candidate === "string" ? candidate.trim().toLowerCase() : undefined
}

function displayName(body: Json) {
  if (typeof body.displayName === "string" && body.displayName.trim()) return body.displayName.trim()
  const name = (body.name ?? {}) as Json
  if (typeof name.formatted === "string" && name.formatted.trim()) return name.formatted.trim()
  return [name.givenName, name.familyName].filter((part) => typeof part === "string" && part).join(" ")
}

function parseBoolean(value: unknown) {
  if (value === true || value === "True" || value === "true") return true
  if (value === false || value === "False" || value === "false") return false
  return undefined
}

function memberValues(members: unknown) {
  return Array.isArray(members) ? (members as Json[]).map((member) => String(member.value ?? "")).filter(Boolean) : []
}

function patchOperations(body: unknown) {
  const operations = (body as { Operations?: unknown }).Operations
  if (!Array.isArray(operations)) throw new IdentityError(400, `A SCIM PATCH needs Operations (${PATCH})`)
  return (operations as Json[]).map((operation) => ({
    op: String(operation.op ?? "").toLowerCase(),
    path: typeof operation.path === "string" ? operation.path : undefined,
    value: operation.value,
  }))
}

function scimError(c: Context, status: number, detail: string, scimType?: string) {
  return c.json({ schemas: [ERROR], status: String(status), detail, ...(scimType ? { scimType } : {}) }, status as 400)
}
