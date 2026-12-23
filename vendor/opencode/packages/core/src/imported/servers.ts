export * as ImportedServers from "./servers.js"

import type { ImportedSetup } from "@opencode/schema/imported-setup"
import { ManagedPolicy } from "../managed-policy.js"
import { Paraframes } from "../paraframes.js"
import { ImportedConsent } from "./consent.js"
import { ImportedInstructions } from "./instructions.js"
import { ImportedMcp } from "./mcp.js"

export interface Row {
  readonly row: ImportedSetup.Server
  readonly found: ImportedMcp.Found
  /** The name the engine runs it under. */
  readonly engine: string
}

export interface Context {
  readonly statements: ReturnType<typeof ManagedPolicy.statements>
  /** The organization's connector domains from its console; empty when it sets none. */
  readonly domains: readonly string[]
  /** Servers Seyali's own config already defines; they win over imported ones. */
  readonly configured: ReadonlySet<string>
  readonly decisions: ReadonlyMap<string, ImportedConsent.Decision>
}

/**
 * One row per server found, in precedence order. The same server found in two agents' configs is one row naming
 * both. A server is `on` only when the person turned it on for this project, it has not changed since, it can run
 * here, and the organization's policy allows it; the policy check always wins over the person's choice.
 */
export function rows(found: readonly ImportedMcp.Found[], context: Context): Row[] {
  const result: Row[] = []
  const first = new Map<string, number>()
  for (const item of found) {
    const engine = ImportedMcp.engineName(item.name)
    const index = first.get(engine)
    const earlier = index === undefined ? undefined : result[index]
    if (earlier && index !== undefined && earlier.found.fingerprint === item.fingerprint) {
      if (!earlier.row.tools.includes(item.tool))
        result[index] = { ...earlier, row: { ...earlier.row, tools: [...earlier.row.tools, item.tool] } }
      continue
    }
    const id = ImportedMcp.id(item)
    const decision = ImportedConsent.current(context.decisions, id, item.fingerprint)
    const base = {
      id,
      name: item.name,
      tools: [item.tool],
      scope: item.scope,
      path: item.path,
      transport: item.transport,
      summary: item.summary,
      variables: [...item.variables],
      decided: decision !== undefined,
    }
    const status = (): Pick<ImportedSetup.Server, "status" | "reason"> => {
      if (earlier)
        return {
          status: "unavailable",
          reason: `Another server named ${item.name}, from ${ImportedInstructions.label(earlier.found.tool)}, is used.`,
        }
      if (item.problem) return { status: "unavailable", reason: item.problem }
      if (context.configured.has(engine)) return { status: "unavailable", reason: `Seyali already has a server named ${engine}.` }
      const blocked = policyReason(item, engine, context)
      if (blocked) return { status: "blocked", reason: blocked }
      if (decision?.enabled) return { status: "on" }
      if (!decision && context.decisions.has(id))
        return { status: "off", reason: "It changed since you decided, so it stays off until you turn it on again." }
      return { status: "off" }
    }
    if (index === undefined) first.set(engine, result.length)
    result.push({ row: { ...base, ...status() }, found: item, engine })
  }
  return result
}

/** Why the organization's policy blocks a server: `mcp.use`, then the hosts and connector domains for remote ones. */
export function policyReason(found: ImportedMcp.Found, engine: string, context: Pick<Context, "statements" | "domains">) {
  if (ManagedPolicy.decision(context.statements, "mcp.use", engine) === "deny") return "Your organization does not allow this tool."
  if (found.runnable?.type !== "remote" || !URL.canParse(found.runnable.url)) return undefined
  if (Paraframes.connectorAllowed(found.runnable.url, context.domains)) return undefined
  const host = new URL(found.runnable.url).hostname
  if (!Paraframes.hostAllowed(found.runnable.url, { loopback: true }))
    return `Your organization only allows tools on its approved servers, and this one is on ${host}.`
  return `Your organization only allows tools from ${context.domains.join(", ")}.`
}
