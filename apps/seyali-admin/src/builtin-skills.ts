import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import type { Db } from "./db.ts"
import type { Member } from "./identity.ts"
import { checkModels, createPlugin, currentFiles, frontmatter, getPlugin, LibraryError, objectModels, objectsOf, setModels, SkillFiles, slug, updateObject, type Plugin } from "./library.ts"
import { now } from "./ids.ts"
import { many, one } from "./json.ts"

export const SKILLS_ROOT = fileURLToPath(new URL("../skills/", import.meta.url))
export const BUILTIN_SKILLS = ["security-scan"] as const
export const BuiltinName = z.enum(BUILTIN_SKILLS)
export type BuiltinName = z.infer<typeof BuiltinName>

const TITLES: Record<BuiltinName, string> = { "security-scan": "Security scan" }
const NEEDS_MODELS: Record<BuiltinName, boolean> = { "security-scan": true }

export function needsModels(name: BuiltinName) {
  return NEEDS_MODELS[name]
}

export type BuiltinSkill = { name: BuiltinName; title: string; description: string; markdown: string; files: z.infer<typeof SkillFiles> }

function listFiles(root: string, relative = ""): string[] {
  const found: string[] = []
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "__pycache__") continue
    const next = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...listFiles(root, next))
    else if (entry.isFile() && next !== "SKILL.md") found.push(next)
  }
  return found.sort()
}

export function readBuiltinSkill(name: BuiltinName, root = SKILLS_ROOT): BuiltinSkill {
  const folder = path.join(root, name)
  const markdown = readFileSync(path.join(folder, "SKILL.md"), "utf8")
  const fields = frontmatter(markdown)
  if (fields.get("name") !== name || slug(TITLES[name]) !== name) throw new LibraryError(400, `${name}/SKILL.md must be named ${name} in its frontmatter`)
  const files = SkillFiles.parse(listFiles(folder).map((file) => ({ path: file, content: readFileSync(path.join(folder, file), "utf8") })))
  return { name, title: TITLES[name], description: fields.get("description") ?? "", markdown, files }
}

const BuiltinRow = z.object({ id: z.string() })

export function builtinPlugin(db: Db, name: BuiltinName) {
  const row = one(BuiltinRow, db.prepare("SELECT id FROM plugins WHERE builtin = ?").get(name))
  return row ? getPlugin(db, row.id) : undefined
}

function sameFiles(left: readonly { path: string; content: string }[], right: readonly { path: string; content: string }[]) {
  return left.length === right.length && left.every((file, index) => file.path === right[index]?.path && file.content === right[index]?.content)
}

const VersionText = z.object({ raw_source_text: z.string() })

export type BuiltinResult = { plugin: Plugin; outcome: "added" | "updated" | "unchanged"; models: string[] }

export type BuiltinOptions = { orgWide?: boolean; models?: readonly string[]; offered?: ReadonlySet<string> }

export function installBuiltinSkill(db: Db, member: Member, name: BuiltinName, options: BuiltinOptions = {}): BuiltinResult {
  const existing = builtinPlugin(db, name)
  const current = existing ? skillOf(db, existing.id, name) : undefined
  const wanted = options.models ? checkModels(options.models, options.offered ?? new Set()) : current ? objectModels(current) : []
  if (NEEDS_MODELS[name] && wanted.length === 0) throw new LibraryError(400, `Choose the models ${TITLES[name]} is offered to, such as seyali-cyber`)
  const result = install(db, member, name, options)
  const object = skillOf(db, result.plugin.id, name)
  if (!object) throw new LibraryError(409, `The ${TITLES[name]} plugin has no ${name} skill`)
  const before = objectModels(object)
  const after = options.models ? setModels(db, member, object.id, options.models, options.offered ?? new Set()).models : before
  const outcome = result.outcome === "unchanged" && after.join(",") !== before.join(",") ? "updated" : result.outcome
  return { plugin: mustGet(db, result.plugin.id), outcome, models: after }
}

function skillOf(db: Db, pluginId: string, name: BuiltinName) {
  return objectsOf(db, pluginId).find((item) => item.object_type === "skill" && item.name === name)
}

function install(db: Db, member: Member, name: BuiltinName, options: BuiltinOptions): Omit<BuiltinResult, "models"> {
  const skill = readBuiltinSkill(name)
  const existing = builtinPlugin(db, name)
  if (!existing) {
    const { plugin } = createPlugin(db, member, {
      name: skill.title,
      description: skill.description,
      orgWide: options.orgWide ?? false,
      components: [{ type: "skill", input: { rawSourceText: skill.markdown, metadata: { name: skill.title, description: skill.description }, files: skill.files } }],
    })
    db.prepare("UPDATE plugins SET builtin = ? WHERE id = ?").run(name, plugin.id)
    return { plugin: mustGet(db, plugin.id), outcome: "added" }
  }
  const object = skillOf(db, existing.id, name)
  if (!object) throw new LibraryError(409, `The ${skill.title} plugin has no ${name} skill. Archive it and add the skill again.`)
  const current = one(VersionText, db.prepare("SELECT raw_source_text FROM config_versions WHERE id = ?").get(object.current_version_id))
  const changed = current?.raw_source_text !== skill.markdown || !sameFiles(currentFiles(db, object), skill.files)
  if (changed) updateObject(db, member, object.id, { rawSourceText: skill.markdown, description: skill.description, files: skill.files })
  const reopened = existing.status !== "active"
  const widened = options.orgWide === true && !existing.org_wide
  if (reopened || widened) {
    db.prepare("UPDATE plugins SET status = 'active', org_wide = ?, updated_at = ? WHERE id = ?").run(widened ? 1 : existing.org_wide, now(), existing.id)
  }
  return { plugin: mustGet(db, existing.id), outcome: changed || reopened || widened ? "updated" : "unchanged" }
}

function mustGet(db: Db, id: string) {
  const plugin = getPlugin(db, id)
  if (!plugin) throw new LibraryError(404, "The plugin was not saved")
  return plugin
}

const Installed = z.object({ builtin: z.string(), id: z.string(), status: z.string(), org_wide: z.number() })

export function builtinCatalog(db: Db) {
  const installed = new Map(many(Installed, db.prepare("SELECT builtin, id, status, org_wide FROM plugins WHERE builtin IS NOT NULL").all()).map((row) => [row.builtin, row]))
  return BUILTIN_SKILLS.map((name) => {
    const skill = readBuiltinSkill(name)
    const row = installed.get(name)
    return {
      name,
      title: skill.title,
      description: skill.description,
      files: skill.files.map((file) => file.path),
      pluginId: row?.id ?? null,
      status: row ? row.status : "not added",
      orgWide: row ? row.org_wide === 1 : false,
      needsModels: NEEDS_MODELS[name],
      models: row ? builtinModels(db, row.id, name) : [],
    }
  })
}

export function activeBuiltinModels(db: Db, name: BuiltinName) {
  const plugin = builtinPlugin(db, name)
  return plugin && plugin.status === "active" ? builtinModels(db, plugin.id, name) : []
}

function builtinModels(db: Db, pluginId: string, name: BuiltinName) {
  const object = skillOf(db, pluginId, name)
  return object ? objectModels(object) : []
}
