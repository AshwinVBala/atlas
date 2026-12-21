import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { hashSecret, KEY_PREFIX, newId, newSecret, now, type KeyKind } from "./ids.ts"

/**
 * Admin permissions. Owners hold every permission and are the only ones who can manage owners, keys for the
 * upstream, and organization deletion. Admins hold every permission except `owners.manage`. Members hold none
 * unless a custom role grants some, directly or through a group.
 */
export const PERMISSIONS = [
  "members.read",
  "members.manage",
  "members.signout",
  "groups.manage",
  "roles.manage",
  "security.manage",
  "policies.manage",
  "models.manage",
  "spend.manage",
  "analytics.read",
  "audit.read",
  "compliance.read",
  "compliance.export",
  "retention.manage",
  "settings.manage",
  "owners.manage",
] as const

export type Permission = (typeof PERMISSIONS)[number]
export type Role = "owner" | "admin" | "member"
export type SeatTier = "standard" | "premium"

export interface Member {
  id: string
  email: string
  name: string
  role: Role
  seat_tier: SeatTier
  status: "active" | "suspended"
  source: "manual" | "scim" | "sso"
  external_id: string | null
  signed_out_at: number
  created_at: number
}

export interface Group {
  id: string
  name: string
  source: "manual" | "scim"
  external_id: string | null
  created_at: number
}

export class IdentityError extends Error {
  readonly status: 400 | 403 | 404 | 409
  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

export function emailDomain(email: string) {
  return email.trim().toLowerCase().split("@")[1] ?? ""
}

export function listMembers(db: Db) {
  return db.prepare("SELECT * FROM members ORDER BY email").all() as unknown as Member[]
}

export function getMember(db: Db, id: string) {
  return db.prepare("SELECT * FROM members WHERE id = ?").get(id) as Member | undefined
}

export function findMemberByEmail(db: Db, email: string) {
  return db.prepare("SELECT * FROM members WHERE email = ?").get(email.trim()) as Member | undefined
}

export function createMember(
  db: Db,
  input: { email: string; name?: string; role?: Role; seatTier?: SeatTier; source?: Member["source"]; externalId?: string | null },
  domains: readonly string[],
) {
  const email = input.email.trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new IdentityError(400, "Not an email address")
  if (domains.length && !domains.includes(emailDomain(email)))
    throw new IdentityError(403, `Only ${domains.map((domain) => `@${domain}`).join(", ")} addresses can join`)
  if (findMemberByEmail(db, email)) throw new IdentityError(409, `${email} is already a member`)
  const member: Member = {
    id: newId("mem"),
    email,
    name: input.name?.trim() ?? "",
    role: input.role ?? "member",
    seat_tier: input.seatTier ?? "standard",
    status: "active",
    source: input.source ?? "manual",
    external_id: input.externalId ?? null,
    signed_out_at: 0,
    created_at: now(),
  }
  db.prepare(
    "INSERT INTO members (id, email, name, role, seat_tier, status, source, external_id, signed_out_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(member.id, member.email, member.name, member.role, member.seat_tier, member.status, member.source, member.external_id, 0, member.created_at)
  return member
}

export function updateMember(
  db: Db,
  id: string,
  patch: { name?: string; role?: Role; seatTier?: SeatTier; status?: Member["status"] },
  actor: Member,
) {
  const member = getMember(db, id)
  if (!member) throw new IdentityError(404, "No such member")
  const touchesOwner = member.role === "owner" || patch.role === "owner"
  if (touchesOwner && actor.role !== "owner") throw new IdentityError(403, "Only an owner can change an owner")
  if (member.role === "owner" && patch.role && patch.role !== "owner" && countOwners(db) === 1)
    throw new IdentityError(409, "The organization needs at least one owner")
  const next = {
    name: patch.name ?? member.name,
    role: patch.role ?? member.role,
    seat_tier: patch.seatTier ?? member.seat_tier,
    status: patch.status ?? member.status,
  }
  db.prepare("UPDATE members SET name = ?, role = ?, seat_tier = ?, status = ? WHERE id = ?").run(
    next.name,
    next.role,
    next.seat_tier,
    next.status,
    id,
  )
  // Suspending someone signs them out everywhere at once.
  if (patch.status === "suspended" && member.status !== "suspended") signOutEverywhere(db, id)
  return getMember(db, id) as Member
}

export function removeMember(db: Db, id: string, actor: Member) {
  const member = getMember(db, id)
  if (!member) throw new IdentityError(404, "No such member")
  if (member.role === "owner" && actor.role !== "owner") throw new IdentityError(403, "Only an owner can remove an owner")
  if (member.role === "owner" && countOwners(db) === 1) throw new IdentityError(409, "The organization needs at least one owner")
  db.prepare("DELETE FROM members WHERE id = ?").run(id)
  return member
}

function countOwners(db: Db) {
  return (db.prepare("SELECT count(*) AS n FROM members WHERE role = 'owner'").get() as { n: number }).n
}

/**
 * Signs a member out of the console, the desktop app, and the CLI at once without removing them: every key and
 * console session issued so far stops working on its next request. They can sign in again and get new ones.
 */
export function signOutEverywhere(db: Db, memberId: string) {
  const at = now()
  transaction(db, () => {
    db.prepare("UPDATE members SET signed_out_at = ? WHERE id = ?").run(at, memberId)
    db.prepare("UPDATE keys SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL AND kind IN ('personal', 'session')").run(
      at,
      memberId,
    )
  })
  return at
}

export function listGroups(db: Db) {
  return db.prepare("SELECT * FROM groups ORDER BY name").all() as unknown as Group[]
}

export function getGroup(db: Db, id: string) {
  return db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as Group | undefined
}

export function createGroup(db: Db, input: { name: string; source?: Group["source"]; externalId?: string | null }) {
  const name = input.name.trim()
  if (!name) throw new IdentityError(400, "A group needs a name")
  if (db.prepare("SELECT 1 FROM groups WHERE name = ?").get(name)) throw new IdentityError(409, `A group named ${name} exists`)
  const group: Group = { id: newId("grp"), name, source: input.source ?? "manual", external_id: input.externalId ?? null, created_at: now() }
  db.prepare("INSERT INTO groups (id, name, source, external_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
    group.id,
    group.name,
    group.source,
    group.external_id,
    group.created_at,
  )
  return group
}

export function renameGroup(db: Db, id: string, name: string) {
  if (!getGroup(db, id)) throw new IdentityError(404, "No such group")
  db.prepare("UPDATE groups SET name = ? WHERE id = ?").run(name.trim(), id)
}

export function deleteGroup(db: Db, id: string) {
  transaction(db, () => {
    db.prepare("DELETE FROM role_assignments WHERE subject_type = 'group' AND subject_id = ?").run(id)
    db.prepare("DELETE FROM policies WHERE scope_type = 'group' AND scope_id = ?").run(id)
    db.prepare("DELETE FROM budgets WHERE scope_type = 'group' AND scope_id = ?").run(id)
    db.prepare("DELETE FROM groups WHERE id = ?").run(id)
  })
}

export function setGroupMembers(db: Db, groupId: string, memberIds: readonly string[]) {
  if (!getGroup(db, groupId)) throw new IdentityError(404, "No such group")
  transaction(db, () => {
    db.prepare("DELETE FROM group_members WHERE group_id = ?").run(groupId)
    const insert = db.prepare("INSERT OR IGNORE INTO group_members (group_id, member_id) SELECT ?, id FROM members WHERE id = ?")
    for (const memberId of new Set(memberIds)) insert.run(groupId, memberId)
  })
}

export function addGroupMember(db: Db, groupId: string, memberId: string) {
  db.prepare("INSERT OR IGNORE INTO group_members (group_id, member_id) VALUES (?, ?)").run(groupId, memberId)
}

export function removeGroupMember(db: Db, groupId: string, memberId: string) {
  db.prepare("DELETE FROM group_members WHERE group_id = ? AND member_id = ?").run(groupId, memberId)
}

export function groupMemberIds(db: Db, groupId: string) {
  return (db.prepare("SELECT member_id FROM group_members WHERE group_id = ?").all(groupId) as { member_id: string }[]).map(
    (row) => row.member_id,
  )
}

export function memberGroupIds(db: Db, memberId: string) {
  return (
    db.prepare("SELECT group_id FROM group_members WHERE member_id = ? ORDER BY group_id").all(memberId) as { group_id: string }[]
  ).map((row) => row.group_id)
}

export interface CustomRole {
  id: string
  name: string
  permissions: Permission[]
}

export function listRoles(db: Db): CustomRole[] {
  return (db.prepare("SELECT id, name, permissions FROM roles ORDER BY name").all() as { id: string; name: string; permissions: string }[]).map(
    (row) => ({ id: row.id, name: row.name, permissions: JSON.parse(row.permissions) as Permission[] }),
  )
}

export function saveRole(db: Db, input: { id?: string; name: string; permissions: readonly string[] }) {
  const unknown = input.permissions.filter((permission) => !(PERMISSIONS as readonly string[]).includes(permission))
  if (unknown.length) throw new IdentityError(400, `Unknown permissions: ${unknown.join(", ")}`)
  if (input.permissions.includes("owners.manage")) throw new IdentityError(400, "Only owners can manage owners")
  const permissions = JSON.stringify([...new Set(input.permissions)].sort())
  if (input.id) {
    db.prepare("UPDATE roles SET name = ?, permissions = ? WHERE id = ?").run(input.name.trim(), permissions, input.id)
    return input.id
  }
  const id = newId("role")
  db.prepare("INSERT INTO roles (id, name, permissions, created_at) VALUES (?, ?, ?, ?)").run(id, input.name.trim(), permissions, now())
  return id
}

export function deleteRole(db: Db, id: string) {
  db.prepare("DELETE FROM roles WHERE id = ?").run(id)
}

export function assignRole(db: Db, roleId: string, subjectType: "member" | "group", subjectId: string) {
  db.prepare("INSERT OR IGNORE INTO role_assignments (role_id, subject_type, subject_id) VALUES (?, ?, ?)").run(
    roleId,
    subjectType,
    subjectId,
  )
}

export function unassignRole(db: Db, roleId: string, subjectType: "member" | "group", subjectId: string) {
  db.prepare("DELETE FROM role_assignments WHERE role_id = ? AND subject_type = ? AND subject_id = ?").run(roleId, subjectType, subjectId)
}

export function roleAssignments(db: Db) {
  return db.prepare("SELECT role_id, subject_type, subject_id FROM role_assignments").all() as {
    role_id: string
    subject_type: "member" | "group"
    subject_id: string
  }[]
}

export function permissionsOf(db: Db, member: Member): ReadonlySet<Permission> {
  if (member.status !== "active") return new Set()
  if (member.role === "owner") return new Set(PERMISSIONS)
  if (member.role === "admin") return new Set(PERMISSIONS.filter((permission) => permission !== "owners.manage"))
  const rows = db
    .prepare(
      `SELECT r.permissions FROM roles r JOIN role_assignments a ON a.role_id = r.id
       WHERE (a.subject_type = 'member' AND a.subject_id = ?)
          OR (a.subject_type = 'group' AND a.subject_id IN (SELECT group_id FROM group_members WHERE member_id = ?))`,
    )
    .all(member.id, member.id) as { permissions: string }[]
  return new Set(rows.flatMap((row) => JSON.parse(row.permissions) as Permission[]))
}

export interface KeyRecord {
  id: string
  member_id: string
  kind: KeyKind
  name: string
  prefix: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  last_used_at: number | null
}

export function issueKey(db: Db, input: { memberId: string; kind: KeyKind; name: string; lifetimeMs?: number | null }) {
  const secret = newSecret(input.kind)
  const record: KeyRecord = {
    id: newId("key"),
    member_id: input.memberId,
    kind: input.kind,
    name: input.name.trim() || input.kind,
    prefix: secret.slice(0, KEY_PREFIX[input.kind].length + 6),
    created_at: now(),
    expires_at: input.lifetimeMs ? now() + input.lifetimeMs : null,
    revoked_at: null,
    last_used_at: null,
  }
  db.prepare(
    "INSERT INTO keys (id, member_id, kind, name, prefix, hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(record.id, record.member_id, record.kind, record.name, record.prefix, hashSecret(secret), record.created_at, record.expires_at)
  return { record, secret }
}

export function listKeys(db: Db, memberId?: string) {
  const sql = "SELECT id, member_id, kind, name, prefix, created_at, expires_at, revoked_at, last_used_at FROM keys"
  return (memberId
    ? db.prepare(`${sql} WHERE member_id = ? ORDER BY created_at DESC`).all(memberId)
    : db.prepare(`${sql} ORDER BY created_at DESC`).all()) as unknown as KeyRecord[]
}

export function revokeKey(db: Db, id: string) {
  db.prepare("UPDATE keys SET revoked_at = coalesce(revoked_at, ?) WHERE id = ?").run(now(), id)
}

export type Authenticated = { member: Member; key: KeyRecord }

/** The member a secret belongs to, if the secret is live: not revoked, not expired, member active, not signed out since. */
export function authenticate(db: Db, secret: string, kinds: readonly KeyKind[]): Authenticated | undefined {
  const key = db
    .prepare("SELECT id, member_id, kind, name, prefix, created_at, expires_at, revoked_at, last_used_at FROM keys WHERE hash = ?")
    .get(hashSecret(secret)) as KeyRecord | undefined
  if (!key || !kinds.includes(key.kind) || key.revoked_at !== null) return undefined
  const at = now()
  if (key.expires_at !== null && key.expires_at <= at) return undefined
  const member = getMember(db, key.member_id)
  if (!member || member.status !== "active" || key.created_at < member.signed_out_at) return undefined
  if (key.last_used_at === null || at - key.last_used_at > 60_000)
    db.prepare("UPDATE keys SET last_used_at = ? WHERE id = ?").run(at, key.id)
  return { member, key }
}
