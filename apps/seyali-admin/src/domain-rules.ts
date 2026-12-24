import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { addGroupMember, createMember, emailDomain, getGroup, IdentityError, listGroups, type Member, type SeatTier } from "./identity.ts"
import { DomainRuleSchema, readSettings, updateSettings, type DomainRule } from "./settings.ts"

export const DomainRuleInput = z.object({
  groups: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
  seat: z.enum(["standard", "premium"]).default("standard"),
})

export type JoinedBy = { via: "sso" | "invite"; actor: string; ip?: string }

export function domainRules(db: Db) {
  return readSettings(db).domainRules
}

export function ruleFor(db: Db, email: string) {
  const domain = emailDomain(email)
  return domainRules(db).find((rule) => rule.domain === domain)
}

export function describeDomainRules(db: Db) {
  const names = new Map(listGroups(db).map((group) => [group.id, group.name]))
  return domainRules(db).map((rule) => ({ domain: rule.domain, seat: rule.seat, groups: rule.groupIds.map((id) => ({ id, name: names.get(id) ?? null })) }))
}

function groupIdFor(db: Db, reference: string) {
  const wanted = reference.trim().toLowerCase()
  const group = listGroups(db).find((item) => item.id === reference.trim() || item.name.toLowerCase() === wanted)
  if (!group) throw new IdentityError(404, `No group ${reference}. Create it under Groups first.`)
  return group.id
}

export function saveDomainRule(db: Db, domain: string, input: unknown): DomainRule {
  const parsed = DomainRuleInput.parse(input)
  const rule = DomainRuleSchema.parse({ domain, groupIds: [...new Set(parsed.groups.map((group) => groupIdFor(db, group)))], seat: parsed.seat })
  const next = [...domainRules(db).filter((item) => item.domain !== rule.domain), rule].sort((a, b) => a.domain.localeCompare(b.domain))
  updateSettings(db, { domainRules: next })
  return rule
}

export function removeDomainRule(db: Db, domain: string) {
  const wanted = domain.trim().toLowerCase()
  const current = domainRules(db)
  const next = current.filter((rule) => rule.domain !== wanted)
  if (next.length === current.length) return false
  updateSettings(db, { domainRules: next })
  return true
}

export function createMemberByRule(
  db: Db,
  input: { email: string; name?: string; role?: Member["role"]; seatTier?: SeatTier; source?: Member["source"] },
  domains: readonly string[],
  joined: JoinedBy,
) {
  const rule = ruleFor(db, input.email)
  const member = createMember(db, { ...input, seatTier: input.seatTier ?? rule?.seat }, domains)
  if (!rule) return member
  const placed: string[] = []
  for (const id of rule.groupIds) {
    const group = getGroup(db, id)
    if (!group) {
      audit(db, { actor: joined.actor, action: "domain_rule.group_missing", target: member.email, detail: { domain: rule.domain, groupId: id, via: joined.via }, ip: joined.ip })
      continue
    }
    addGroupMember(db, group.id, member.id)
    placed.push(group.name)
  }
  audit(db, { actor: joined.actor, action: "member.placed_by_domain_rule", target: member.email, detail: { domain: rule.domain, groups: placed, seat: member.seat_tier, via: joined.via }, ip: joined.ip })
  return member
}
