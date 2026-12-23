export * as ImportedConsent from "./consent.js"

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isRecord } from "@opencode/util/record"

export interface Decision {
  readonly enabled: boolean
  /** The server's fingerprint when the person decided. A changed server asks again. */
  readonly fingerprint: string
}

/**
 * What the person decided about each imported MCP server, per project, in the engine's state folder. It holds
 * server IDs and fingerprints only: no commands, addresses, variables or secrets.
 */
export function file(state: string, root: string) {
  return path.join(state, "imported-setup", `${createHash("sha256").update(root).digest("hex").slice(0, 24)}.json`)
}

export function read(target: string): ReadonlyMap<string, Decision> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"))
    if (!isRecord(parsed) || !isRecord(parsed.servers)) return new Map()
    return new Map(
      Object.entries(parsed.servers).flatMap(([id, value]) =>
        isRecord(value) && typeof value.enabled === "boolean" && typeof value.fingerprint === "string"
          ? [[id, { enabled: value.enabled, fingerprint: value.fingerprint }] as const]
          : [],
      ),
    )
  } catch {
    return new Map()
  }
}

export function write(target: string, decisions: ReadonlyMap<string, Decision>) {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const temporary = `${target}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, servers: Object.fromEntries(decisions) }, null, 2), { mode: 0o600 })
  renameSync(temporary, target)
}

/** The decision that still applies to a server with `fingerprint`, if any. */
export function current(decisions: ReadonlyMap<string, Decision>, id: string, fingerprint: string) {
  const decision = decisions.get(id)
  return decision && decision.fingerprint === fingerprint ? decision : undefined
}
