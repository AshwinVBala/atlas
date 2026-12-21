import type { Db } from "./db.ts"
import type { Member } from "./identity.ts"
import { effectiveAgentPolicy, effectiveModelAccess, type AgentPolicy, type Effect } from "./policy.ts"
import { readSettings } from "./settings.ts"

/** A statement in the Atlas engine's policy language (`vendor/opencode/packages/schema/src/config/policy.ts`). */
export interface Statement {
  action: "tool.use" | "experimental.tool.auto" | "mcp.use"
  resource: string
  effect: "allow" | "deny"
}

/**
 * Turns one member's agent policy into engine statements. Within a document the last matching statement wins, so
 * defaults come first and specific rules after them. `deny` blocks; `ask` is expressed as an
 * `experimental.tool.auto` deny, which makes the agent ask every time and never remember the answer.
 */
export function engineStatements(policy: AgentPolicy): Statement[] {
  const statements: Statement[] = []
  const add = (resource: string, effect: Effect) => {
    if (effect === "deny") statements.push({ action: "tool.use", resource, effect: "deny" })
    else statements.push({ action: "tool.use", resource, effect: "allow" })
    statements.push({ action: "experimental.tool.auto", resource, effect: effect === "ask" ? "deny" : "allow" })
  }

  add("shell:*", policy.shell.default)
  for (const rule of policy.shell.rules) add(`shell:${rule.pattern}`, rule.effect)

  add("external_directory:*", policy.files.outsideWorkspace)
  for (const folder of policy.files.workspaceFolders) {
    const base = folder.replace(/\/+$/, "")
    add(`external_directory:${base}`, "allow")
    add(`external_directory:${base}/*`, "allow")
  }
  for (const pattern of policy.files.deny)
    for (const action of ["read", "edit"]) statements.push({ action: "tool.use", resource: `${action}:${pattern}`, effect: "deny" })

  if (!policy.browser.enabled) statements.push({ action: "tool.use", resource: "webfetch:*", effect: "deny" })
  else {
    if (policy.browser.allow.length) {
      statements.push({ action: "tool.use", resource: "webfetch:*", effect: "deny" })
      for (const site of policy.browser.allow) statements.push({ action: "tool.use", resource: `webfetch:${site}`, effect: "allow" })
    } else statements.push({ action: "tool.use", resource: "webfetch:*", effect: "allow" })
    for (const site of policy.browser.block) statements.push({ action: "tool.use", resource: `webfetch:${site}`, effect: "deny" })
  }

  statements.push({ action: "mcp.use", resource: "*", effect: "deny" })
  for (const server of policy.mcp.allowedServers) statements.push({ action: "mcp.use", resource: server, effect: "allow" })
  return statements
}

/** What `GET /atlas/v1/policy` returns to the Atlas CLI and desktop engine for the signed-in member. */
export function memberEnginePolicy(db: Db, member: Member) {
  const settings = readSettings(db)
  const agent = effectiveAgentPolicy(db, member)
  const models = effectiveModelAccess(db, member)
  return {
    version: 1,
    member: { id: member.id, email: member.email, seatTier: member.seat_tier },
    policies: engineStatements(agent),
    defaultModel: models.defaultModel,
    agent,
    collaboration: settings.collaboration,
    blockPersonalAccounts: settings.blockPersonalAccounts,
  }
}
