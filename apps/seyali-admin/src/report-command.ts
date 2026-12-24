import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { activeBuiltinModels } from "./builtin-skills.ts"
import type { Db } from "./db.ts"
import type { Member } from "./identity.ts"
import { frontmatter } from "./library.ts"
import { effectiveModelAccess } from "./policy.ts"
import { readSettings } from "./settings.ts"

export const REPORT_COMMAND = "report"
export const CYBER_MODEL = "seyali-cyber"
export const REPORT_PROMPT = fileURLToPath(new URL("../commands/report.md", import.meta.url))
const ENGINE_PROVIDER = "paraframes"

export type EngineCommand = { description: string; template: string; model: string }

export function readCommandFile(file: string) {
  const text = readFileSync(file, "utf8")
  const description = frontmatter(text).get("description") ?? ""
  const template = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim()
  return { description, template }
}

const REPORT = readCommandFile(REPORT_PROMPT)

export function cyberModel(db: Db, member: Member): string | null {
  const restricted = readSettings(db).vettedAccess.restrictedModels
  const named = [...new Set([...restricted, ...activeBuiltinModels(db, "security-scan")])].filter((model) => !model.includes("*"))
  const ordered = [...named.filter((model) => model === CYBER_MODEL), ...named.filter((model) => model !== CYBER_MODEL)]
  const access = effectiveModelAccess(db, member)
  return ordered.find((model) => access.allowed(model).ok) ?? null
}

export function cyberCapabilities(db: Db, member: Member) {
  return { cyber: cyberModel(db, member) !== null }
}

export function reportCommand(model: string): EngineCommand {
  return { description: REPORT.description, template: REPORT.template, model: `${ENGINE_PROVIDER}/${model}` }
}
