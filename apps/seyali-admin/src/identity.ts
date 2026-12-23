import { z } from "zod"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { hashSecret, KEY_PREFIX, newId, newSecret, now, type KeyKind } from "./ids.ts"
import { many, one } from "./json.ts"
import { CountRow, GroupIdRow, GroupRow, KeyRow, MemberIdRow, MemberRow, PermissionsRow, RoleAssignmentRow, RoleRow } from "./rows.ts"
import { isCustomerOrg, tenantOf } from "./tenant.ts"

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
  "library.manage",
  "connectors.manage",
  "automations.read",
  "owners.manage",
  "cyber.review",
  "platform.manage",
] as const

export type Permission = (typeof PERMISSIONS)[number]
const PermissionList = z.array(z.enum(PERMISSIONS))
const isPermission = (value: string): value is Permission => PERMISSIONS.some((permission) => permission === value)
export const OWNER_GRANTED: readonly Permission[] = ["cyber.review", "platform.manage"]
const ownerGranted = (permissions: readonly string[]) => permissions.some((permission) => OWNER_GRANTED.some((granted) => granted === permission))
const REVIEWER_CHANGE = "Only an owner can change who reviews vetted access"
const STAFF_CHANGE = "Only an owner can change who is platform staff"
const STAFF_ONLY = "cyber.review and platform.manage belong to ParaFrames staff, so a customer organization cannot grant them"
const ownerGrantedChange = (permissions: readonly string[]) => (permissions.includes("cyber.review") ? REVIEWER_CHANGE : STAFF_CHANGE)
const namedPeopleOnly = (permissions: readonly string[], action: string) =>
  `${permissions.includes("cyber.review") ? "cyber.review" : "platform.manage"} goes to named people, not groups. ${action}`
export type Role = "owner" | "admin" | "member"
export type SeatTier = "standard" | "premium"

export type Member = z.infer<typeof MemberRow>
export type Group = z.infer<typeof GroupRow>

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
  return many(MemberRow, db.prepare("SELECT * FROM members ORDER BY email").all())
}

export function getMember(db: Db, id: string) {
  return one(MemberRow, db.prepare("SELECT * FROM members WHERE id = ?").get(id))
}

export function findMemberByEmail(db: Db, email: string) {
  return one(MemberRow, db.prepare("SELECT * FROM members WHERE email = ?").get(email.trim()))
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
  tenantOf(db)?.memberAdded(member)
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
  if (patch.status === "suspended" && member.status !== "suspended") signOutEverywhere(db, id)
  const updated = getMember(db, id)
  if (!updated) throw new IdentityError(404, "No such member")
  return updated
}

export function removeMember(db: Db, id: string, actor: Member) {
  const member = getMember(db, id)
  if (!member) throw new IdentityError(404, "No such member")
  if (member.role === "owner" && actor.role !== "owner") throw new IdentityError(403, "Only an owner can remove an owner")
  if (member.role === "owner" && countOwners(db) === 1) throw new IdentityError(409, "The organization needs at least one owner")
  db.prepare("DELETE FROM members WHERE id = ?").run(id)
  tenantOf(db)?.memberRemoved(member)
  return member
}

function countOwners(db: Db) {
  return CountRow.parse(db.prepare("SELECT count(*) AS n FROM members WHERE role = 'owner'").get()).n
}

export function signOutEverywhere(db: Db, memberId: string) {
  const at = now()
  transaction(db, () => {
    db.prepare("UPDATE members SET signed_out_at = ? WHERE id = ?").run(at, memberId)
    db.prepare("UPDATE keys SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL AND kind IN ('personal', 'session')").run(
      at,
      memberId,
    )
    db.prepare("DELETE FROM push_devices WHERE member_id = ?").run(memberId)
  })
  return at
}

export function revokeEveryKey(db: Db, memberId: string) {
  const at = signOutEverywhere(db, memberId)
  db.prepare("UPDATE keys SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").run(at, memberId)
  return at
}

export function listGroups(db: Db) {
  return many(GroupRow, db.prepare("SELECT * FROM groups ORDER BY name").all())
}

export function getGroup(db: Db, id: string) {
  return one(GroupRow, db.prepare("SELECT * FROM groups WHERE id = ?").get(id))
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
  return many(MemberIdRow, db.prepare("SELECT member_id FROM group_members WHERE group_id = ?").all(groupId)).map(
    (row) => row.member_id,
  )
}

export function memberGroupIds(db: Db, memberId: string) {
  return (
    many(GroupIdRow, db.prepare("SELECT group_id FROM group_members WHERE member_id = ? ORDER BY group_id").all(memberId))
  ).map((row) => row.group_id)
}

export interface CustomRole {
  id: string
  name: string
  permissions: Permission[]
}

export function listRoles(db: Db): CustomRole[] {
  return many(RoleRow, db.prepare("SELECT id, name, permissions FROM roles ORDER BY name").all()).map((row) => ({
    id: row.id,
    name: row.name,
    permissions: PermissionList.parse(JSON.parse(row.permissions)),
  }))
}

function rolePermissions(db: Db, roleId: string): Permission[] {
  const row = one(PermissionsRow, db.prepare("SELECT permissions FROM roles WHERE id = ?").get(roleId))
  return row ? PermissionList.parse(JSON.parse(row.permissions)) : []
}

function hasGroupAssignment(db: Db, roleId: string) {
  return db.prepare("SELECT 1 FROM role_assignments WHERE role_id = ? AND subject_type = 'group'").get(roleId) !== undefined
}

function mustChangeReviewers(db: Db, roleId: string, actor: Member) {
  const permissions = rolePermissions(db, roleId)
  if (ownerGranted(permissions) && actor.role !== "owner") throw new IdentityError(403, ownerGrantedChange(permissions))
}

export function saveRole(db: Db, input: { id?: string; name: string; permissions: readonly string[] }, actor: Member) {
  const unknown = input.permissions.filter((permission) => !isPermission(permission))
  if (unknown.length) throw new IdentityError(400, `Unknown permissions: ${unknown.join(", ")}`)
  if (input.permissions.includes("owners.manage")) throw new IdentityError(400, "Only owners can manage owners")
  if (ownerGranted(input.permissions) && isCustomerOrg(db)) throw new IdentityError(400, STAFF_ONLY)
  if (ownerGranted(input.permissions) && actor.role !== "owner") throw new IdentityError(403, ownerGrantedChange(input.permissions))
  if (input.id) mustChangeReviewers(db, input.id, actor)
  if (input.id && ownerGranted(input.permissions) && hasGroupAssignment(db, input.id))
    throw new IdentityError(400, namedPeopleOnly(input.permissions, "Remove this role's group assignments first."))
  const permissions = JSON.stringify([...new Set(input.permissions)].sort())
  if (input.id) {
    db.prepare("UPDATE roles SET name = ?, permissions = ? WHERE id = ?").run(input.name.trim(), permissions, input.id)
    return input.id
  }
  const id = newId("role")
  db.prepare("INSERT INTO roles (id, name, permissions, created_at) VALUES (?, ?, ?, ?)").run(id, input.name.trim(), permissions, now())
  return id
}

export function deleteRole(db: Db, id: string, actor: Member) {
  mustChangeReviewers(db, id, actor)
  db.prepare("DELETE FROM roles WHERE id = ?").run(id)
}

export function assignRole(db: Db, roleId: string, subjectType: "member" | "group", subjectId: string, actor: Member) {
  if (!db.prepare("SELECT 1 FROM roles WHERE id = ?").get(roleId)) throw new IdentityError(404, "No such role")
  if (subjectType === "member" ? !getMember(db, subjectId) : !getGroup(db, subjectId)) throw new IdentityError(404, subjectType === "member" ? "No such member" : "No such group")
  mustChangeReviewers(db, roleId, actor)
  const permissions = rolePermissions(db, roleId)
  if (subjectType === "group" && ownerGranted(permissions)) throw new IdentityError(400, namedPeopleOnly(permissions, "Assign this role to a member."))
  db.prepare("INSERT OR IGNORE INTO role_assignments (role_id, subject_type, subject_id) VALUES (?, ?, ?)").run(
    roleId,
    subjectType,
    subjectId,
  )
}

export function unassignRole(db: Db, roleId: string, subjectType: "member" | "group", subjectId: string, actor: Member) {
  mustChangeReviewers(db, roleId, actor)
  db.prepare("DELETE FROM role_assignments WHERE role_id = ? AND subject_type = ? AND subject_id = ?").run(roleId, subjectType, subjectId)
}

export function roleAssignments(db: Db) {
  return many(RoleAssignmentRow, db.prepare("SELECT role_id, subject_type, subject_id FROM role_assignments").all())
}

export function permissionsOf(db: Db, member: Member): ReadonlySet<Permission> {
  if (member.status !== "active") return new Set()
  const implicit =
    member.role === "owner"
      ? PERMISSIONS.filter((permission) => !OWNER_GRANTED.includes(permission))
      : member.role === "admin"
        ? PERMISSIONS.filter((permission) => permission !== "owners.manage" && !OWNER_GRANTED.includes(permission))
        : []
  const rows = db
    .prepare(
      `SELECT r.permissions FROM roles r JOIN role_assignments a ON a.role_id = r.id
       WHERE (a.subject_type = 'member' AND a.subject_id = ?)
          OR (a.subject_type = 'group' AND a.subject_id IN (SELECT group_id FROM group_members WHERE member_id = ?))`,
    )
    .all(member.id, member.id)
  const granted = many(PermissionsRow, rows).flatMap((row) => PermissionList.parse(JSON.parse(row.permissions)))
  const customer = isCustomerOrg(db)
  return new Set([...implicit, ...granted.filter((permission) => !customer || !OWNER_GRANTED.includes(permission))])
}

export type KeyRecord = z.infer<typeof KeyRow>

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
  tenantOf(db)?.credentialIssued(hashSecret(secret), record.expires_at)
  return { record, secret }
}

export function listKeys(db: Db, memberId?: string) {
  const sql = "SELECT id, member_id, kind, name, prefix, created_at, expires_at, revoked_at, last_used_at FROM keys"
  return many(
    KeyRow,
    memberId ? db.prepare(`${sql} WHERE member_id = ? ORDER BY created_at DESC`).all(memberId) : db.prepare(`${sql} ORDER BY created_at DESC`).all(),
  )
}

export function revokeKey(db: Db, id: string) {
  db.prepare("UPDATE keys SET revoked_at = coalesce(revoked_at, ?) WHERE id = ?").run(now(), id)
  db.prepare("DELETE FROM push_devices WHERE key_id = ?").run(id)
}

export type Authenticated = { member: Member; key: KeyRecord }

export function authenticate(db: Db, secret: string, kinds: readonly KeyKind[]): Authenticated | undefined {
  const key = one(
    KeyRow,
    db.prepare("SELECT id, member_id, kind, name, prefix, created_at, expires_at, revoked_at, last_used_at FROM keys WHERE hash = ?").get(hashSecret(secret)),
  )
  if (!key || !kinds.includes(key.kind) || key.revoked_at !== null) return undefined
  const at = now()
  if (key.expires_at !== null && key.expires_at <= at) return undefined
  const member = getMember(db, key.member_id)
  if (!member || member.status !== "active" || key.created_at < member.signed_out_at) return undefined
  if (key.last_used_at === null || at - key.last_used_at > 60_000)
    db.prepare("UPDATE keys SET last_used_at = ? WHERE id = ?").run(at, key.id)
  return { member, key }
}
