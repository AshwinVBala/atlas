import { parseArgs } from "node:util"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { assignRole, findMemberByEmail, IdentityError, listMembers, listRoles, roleAssignments, saveRole, unassignRole, type Member } from "./identity.ts"
import { accountRoutes, firebaseConfigFromEnv, internalDomainsFromEnv } from "./account-api.ts"
import { appleClientIdsFromEnv, appleRoutes } from "./apple.ts"
import { PlanName, PLANS } from "./plans.ts"
import type { PlatformAppOptions } from "./platform-app.ts"
import { DEFAULT_CONSOLE_PORT, openPlatform, PlatformError, type Platform } from "./platform.ts"

export const PLATFORM_USAGE = `  seyali-admin platform staff list|add|remove [email] show, give or take away the platform.manage permission (staff area)`
export const ORGS_USAGE = `  seyali-admin orgs list                               list customer organizations
  seyali-admin orgs create --name N --owner email [--plan P] [--personal]  create a customer organization
  seyali-admin orgs suspend <id> --reason text         refuse every request for an organization
  seyali-admin orgs resume|delete|restore <id>         resume, delete (purged after 30 days) or restore one
  seyali-admin orgs plan <id> <${PLANS.join("|")}>      move an organization to another plan`

const STAFF_ROLE = "Platform staff"

const say = (line: string) => process.stdout.write(`${line}\n`)
const fail = (line: string) => {
  process.stderr.write(`${line}\n`)
  return 1
}

export function hostFromEnv(name: "SEYALI_PUBLIC_HOST" | "SEYALI_INTERNAL_HOST") {
  return process.env[name]?.trim().toLowerCase().replace(/\.$/, "") || null
}

export function platformFromEnv(db: Db, dbPath: string): Platform | null {
  const publicHost = hostFromEnv("SEYALI_PUBLIC_HOST")
  if (!publicHost) return null
  const internalHost = hostFromEnv("SEYALI_INTERNAL_HOST")
  if (!internalHost) throw new PlatformError(400, "Set SEYALI_INTERNAL_HOST as well as SEYALI_PUBLIC_HOST")
  if (internalHost === publicHost) throw new PlatformError(400, "SEYALI_INTERNAL_HOST and SEYALI_PUBLIC_HOST must differ")
  const platformPath = process.env.SEYALI_PLATFORM_DB?.trim()
  const orgsDir = process.env.SEYALI_ORGS_DIR?.trim()
  const consolePort = Number(process.env.PORT ?? DEFAULT_CONSOLE_PORT)
  return openPlatform({ internalDb: db, internalPath: dbPath, publicHost, internalHost, consolePort, ...(platformPath ? { platformPath } : {}), ...(orgsDir ? { orgsDir } : {}) })
}

export function appleFromEnv(): PlatformAppOptions["apple"] {
  const clientIds = appleClientIdsFromEnv(process.env)
  return (platform) => appleRoutes(platform, { clientIds })
}

export function accountFromEnv(): PlatformAppOptions["account"] {
  const firebase = firebaseConfigFromEnv(process.env)
  const internalDomains = internalDomainsFromEnv(process.env)
  return (platform, runtimeFor) => accountRoutes(platform, runtimeFor, { firebase, internalDomains })
}

function owner(db: Db) {
  return listMembers(db).find((member) => member.role === "owner" && member.status === "active")
}

function staffRole(db: Db, actor: Member) {
  return listRoles(db).find((role) => role.permissions.includes("platform.manage"))?.id ?? saveRole(db, { name: STAFF_ROLE, permissions: ["platform.manage"] }, actor)
}

export function staffMembers(db: Db) {
  const roles = new Set(listRoles(db).filter((role) => role.permissions.includes("platform.manage")).map((role) => role.id))
  const ids = new Set(roleAssignments(db).filter((assignment) => roles.has(assignment.role_id) && assignment.subject_type === "member").map((assignment) => assignment.subject_id))
  return listMembers(db).filter((member) => ids.has(member.id))
}

export function platformCommand(db: Db, _dbPath: string, argv: string[]) {
  const [area, action, email] = argv
  if (area !== "staff") return fail(PLATFORM_USAGE)
  const actor = owner(db)
  if (!actor) return fail("This organization has no owner yet. Run seyali-admin bootstrap first.")
  try {
    if (action === "list") {
      const staff = staffMembers(db)
      say(staff.length ? staff.map((member) => member.email).join("\n") : "No platform staff yet")
      return 0
    }
    if ((action !== "add" && action !== "remove") || !email) return fail(PLATFORM_USAGE)
    const member = findMemberByEmail(db, email)
    if (!member) return fail(`No member ${email} in the internal organization. Add them in the console first.`)
    const role = staffRole(db, actor)
    if (action === "add") assignRole(db, role, "member", member.id, actor)
    else unassignRole(db, role, "member", member.id, actor)
    audit(db, { actor: "system", action: action === "add" ? "platform.staff_added" : "platform.staff_removed", target: member.email, detail: { via: "cli" } })
    say(`${member.email} ${action === "add" ? "can now use" : "can no longer use"} the staff area`)
    return 0
  } catch (error) {
    return fail(error instanceof IdentityError ? error.message : String(error))
  }
}

export function orgsCommand(db: Db, dbPath: string, argv: string[], open: (db: Db, dbPath: string) => Platform | null = platformFromEnv) {
  let platform: Platform | null = null
  try {
    platform = open(db, dbPath)
    if (!platform) return fail("Set SEYALI_PUBLIC_HOST and SEYALI_INTERNAL_HOST first: without them the console serves one organization")
    return orgsAction(platform, argv)
  } catch (error) {
    return fail(error instanceof PlatformError || error instanceof IdentityError ? error.message : String(error))
  } finally {
    platform?.close()
  }
}

function orgsAction(platform: Platform, argv: string[]) {
  const [action, ...rest] = argv
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { reason: { type: "string" }, name: { type: "string" }, owner: { type: "string" }, plan: { type: "string" }, personal: { type: "boolean" } },
  })
  const id = positionals[0] ?? ""
  if (action === "list") {
    for (const org of platform.list())
      say([org.id, org.kind, org.plan, org.status, org.purged_at === null ? `${platform.memberCount(org.id)} members` : "purged", org.name].join("\t"))
    return 0
  }
  if (action === "create") {
    if (!values.name || !values.owner) return fail("Pass --name and --owner")
    const plan = values.plan === undefined ? undefined : PlanName.parse(values.plan)
    const { org } = platform.createOrganization({ name: values.name, kind: values.personal ? "personal" : "customer", ...(plan ? { plan } : {}), owner: { email: values.owner }, actor: "cli" })
    say(`${org.id} created for ${values.owner} on ${org.plan}`)
    return 0
  }
  if (!id) return fail(ORGS_USAGE)
  if (action === "suspend") {
    if (!values.reason) return fail("Pass --reason: the organization's people see it")
    platform.setStatus(id, "suspended", values.reason, "cli")
  } else if (action === "resume") platform.setStatus(id, "active", null, "cli")
  else if (action === "delete") platform.softDelete(id, "cli")
  else if (action === "restore") platform.restore(id, "cli")
  else if (action === "plan") platform.setPlan(id, PlanName.parse(positionals[1]), "cli")
  else return fail(ORGS_USAGE)
  const org = platform.row(id)
  say(`${id}: ${org?.status ?? "unknown"}, ${org?.plan ?? ""}${org?.purge_after ? `, purged after ${new Date(org.purge_after).toISOString()}` : ""}`)
  return 0
}
