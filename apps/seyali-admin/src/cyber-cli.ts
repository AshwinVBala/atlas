import { pendingCount } from "./cyber-access.ts"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { assignRole, findMemberByEmail, IdentityError, listGroups, listMembers, listRoles, roleAssignments, saveRole, unassignRole, type Member } from "./identity.ts"
import { readSettings, updateSettings } from "./settings.ts"

export const CYBER_USAGE = `  seyali-admin cyber status                            show restricted models, cyber reviewers and applications waiting
  seyali-admin cyber reviewer add|remove <email>       give or take away the Cyber reviewer role
  seyali-admin cyber restrict|unrestrict <model>       make a model vetted-access only, or open it again
  seyali-admin cyber internal add|remove <model> <group>  let a group use a restricted model without applying`

const REVIEWER_ROLE = "Cyber reviewer"

const say = (line: string) => process.stdout.write(`${line}\n`)
const fail = (line: string) => {
  process.stderr.write(`${line}\n`)
  return 1
}

function reviewerRole(db: Db, owner: Member) {
  const existing = listRoles(db).find((role) => role.permissions.includes("cyber.review"))
  if (existing) return existing.id
  return saveRole(db, { name: REVIEWER_ROLE, permissions: ["cyber.review"] }, owner)
}

function reviewers(db: Db) {
  const roles = new Set(listRoles(db).filter((role) => role.permissions.includes("cyber.review")).map((role) => role.id))
  const ids = new Set(roleAssignments(db).filter((assignment) => roles.has(assignment.role_id) && assignment.subject_type === "member").map((assignment) => assignment.subject_id))
  return listMembers(db).filter((member) => ids.has(member.id))
}

export function cyberCommand(db: Db, argv: string[]) {
  const [action, ...rest] = argv
  const owner = listMembers(db).find((member) => member.role === "owner" && member.status === "active")
  if (!owner) return fail("This organization has no owner yet. Run seyali-admin bootstrap first.")
  try {
    if (action === "status") {
      const settings = readSettings(db)
      say(`Restricted models: ${settings.vettedAccess.restrictedModels.join(", ") || "none"}`)
      const groupNames = new Map(listGroups(db).map((group) => [group.id, group.name]))
      for (const entry of settings.vettedAccess.internalGroups)
        say(`Internal groups for ${entry.model}: ${entry.groupIds.map((id) => groupNames.get(id) ?? "a deleted group").join(", ") || "none"}`)
      say(`Cyber reviewers: ${reviewers(db).map((member) => member.email).join(", ") || "none"}`)
      say(`Applications waiting for review: ${pendingCount(db)}`)
      say(`Access lasts ${settings.vettedAccess.grantDays} days and can be renewed in the last ${settings.vettedAccess.renewWithinDays}`)
      return 0
    }
    if (action === "reviewer") {
      const [verb, email] = rest
      const member = email ? findMemberByEmail(db, email) : undefined
      if ((verb !== "add" && verb !== "remove") || !email) return fail("Use seyali-admin cyber reviewer add|remove <email>")
      if (!member) return fail(`No member ${email}. Add them in Members first, or have them sign in once.`)
      const roleId = reviewerRole(db, owner)
      if (verb === "add") assignRole(db, roleId, "member", member.id, owner)
      else for (const role of listRoles(db).filter((item) => item.permissions.includes("cyber.review"))) unassignRole(db, role.id, "member", member.id, owner)
      audit(db, { actor: "system", action: verb === "add" ? "role.assigned" : "role.unassigned", target: roleId, detail: { subjectType: "member", subjectId: member.id, email: member.email, via: "cli" } })
      say(`${member.email} ${verb === "add" ? "is now a cyber reviewer" : "is no longer a cyber reviewer"}`)
      return 0
    }
    if (action === "restrict" || action === "unrestrict") {
      const model = rest[0]?.trim()
      if (!model) return fail(`Use seyali-admin cyber ${action} <model>`)
      const current = readSettings(db).vettedAccess.restrictedModels
      const next = action === "restrict" ? [...new Set([...current, model])] : current.filter((item) => item !== model)
      updateSettings(db, { vettedAccess: { restrictedModels: next } })
      audit(db, { actor: "system", action: "settings.updated", detail: { keys: ["vettedAccess"], restrictedModels: next, via: "cli" } })
      say(`Restricted models: ${next.join(", ") || "none"}`)
      return 0
    }
    if (action === "internal") {
      const [verb, model, ...nameParts] = rest
      const name = nameParts.join(" ").trim()
      if ((verb !== "add" && verb !== "remove") || !model || !name) return fail("Use seyali-admin cyber internal add|remove <model> <group>")
      const group = listGroups(db).find((item) => item.name.toLowerCase() === name.toLowerCase() || item.id === name)
      if (!group) return fail(`No group ${name}. Create it under Groups first.`)
      const current = readSettings(db).vettedAccess.internalGroups
      const existing = current.find((entry) => entry.model === model)?.groupIds ?? []
      const groupIds = verb === "add" ? [...new Set([...existing, group.id])] : existing.filter((id) => id !== group.id)
      const next = [...current.filter((entry) => entry.model !== model), ...(groupIds.length ? [{ model, groupIds }] : [])]
      updateSettings(db, { vettedAccess: { internalGroups: next } })
      audit(db, { actor: "system", action: "settings.updated", detail: { keys: ["vettedAccess"], internalGroups: next, via: "cli" } })
      say(`${group.name} ${verb === "add" ? "can now use" : "no longer gets internal access to"} ${model}${verb === "add" ? " without applying" : ""}`)
      return 0
    }
  } catch (error) {
    if (error instanceof IdentityError) return fail(error.message)
    throw error
  }
  return fail(`Use one of:\n${CYBER_USAGE}`)
}
