import { parseArgs } from "node:util"
import { ZodError } from "zod"
import type { Db } from "./db.ts"
import { describeDomainRules, removeDomainRule, saveDomainRule } from "./domain-rules.ts"
import { audit } from "./events.ts"
import { IdentityError } from "./identity.ts"

export const DOMAINS_USAGE = `  seyali-admin domains rule add <domain> --group <name> [--group <name>]... --seat standard|premium
                                                       place people from that exact email domain in groups and a seat when they first join
  seyali-admin domains rule list                       show the domain rules
  seyali-admin domains rule remove <domain>            stop placing people from that domain`

const say = (line: string) => process.stdout.write(`${line}\n`)
const fail = (line: string) => {
  process.stderr.write(`${line}\n`)
  return 1
}

function listRules(db: Db) {
  const rules = describeDomainRules(db)
  if (!rules.length) say("No domain rules. New people join with no groups and a standard seat.")
  for (const rule of rules) say(`${rule.domain}: ${rule.groups.map((group) => group.name ?? "a deleted group").join(", ") || "no groups"}, ${rule.seat} seat`)
  return 0
}

export function domainsCommand(db: Db, argv: string[]) {
  const [noun, verb, ...rest] = argv
  if (noun !== "rule") return fail(`Use one of:\n${DOMAINS_USAGE}`)
  try {
    if (verb === "list") return listRules(db)
    if (verb === "add") {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { group: { type: "string", multiple: true }, seat: { type: "string" } } })
      const [domain] = positionals
      if (!domain || positionals.length !== 1 || (values.seat !== "standard" && values.seat !== "premium"))
        return fail("Use seyali-admin domains rule add <domain> --group <name> [--group <name>]... --seat standard|premium")
      const rule = saveDomainRule(db, domain, { groups: values.group ?? [], seat: values.seat })
      audit(db, { actor: "system", action: "domain_rule.saved", target: rule.domain, detail: { groupIds: rule.groupIds, seat: rule.seat, via: "cli" } })
      return listRules(db)
    }
    if (verb === "remove") {
      const [domain] = rest
      if (!domain || rest.length !== 1) return fail("Use seyali-admin domains rule remove <domain>")
      if (!removeDomainRule(db, domain)) return fail(`No rule for ${domain}`)
      audit(db, { actor: "system", action: "domain_rule.removed", target: domain.trim().toLowerCase(), detail: { via: "cli" } })
      return listRules(db)
    }
  } catch (error) {
    if (error instanceof IdentityError) return fail(error.message)
    if (error instanceof ZodError) return fail(error.issues.map((issue) => issue.message).join("; "))
    throw error
  }
  return fail(`Use one of:\n${DOMAINS_USAGE}`)
}
