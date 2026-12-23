import { createHash } from "node:crypto"
import { z } from "zod"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { memberGroupIds, permissionsOf, type Member } from "./identity.ts"
import { newId, now } from "./ids.ts"
import { many, one, parseJson } from "./json.ts"

export const COMPONENT_TYPES = ["skill", "agent", "command"] as const
export type ComponentType = (typeof COMPONENT_TYPES)[number]

const FILE_NAMES: Record<ComponentType, (name: string) => string> = {
  skill: (name) => `skills/${name}/SKILL.md`,
  agent: (name) => `agents/${name}.md`,
  command: (name) => `commands/${name}.md`,
}

const SKILL_FILE_LIMIT = 50
const SKILL_FILES_BYTES = 1_000_000

export function safeSkillFilePath(value: string) {
  if (value.length === 0 || value.length > 255 || value === "SKILL.md") return false
  return value.split("/").every((segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment) && segment !== "." && segment !== "..")
}

export const SkillFile = z.object({
  path: z.string().refine(safeSkillFilePath, "A skill file path is folders and a file name of letters, digits, dots, dashes and underscores"),
  content: z.string().max(SKILL_FILES_BYTES),
})
export type SkillFile = z.infer<typeof SkillFile>

export const SkillFiles = z
  .array(SkillFile)
  .max(SKILL_FILE_LIMIT)
  .refine((files) => new Set(files.map((file) => file.path)).size === files.length, "Each skill file path appears once")
  .refine((files) => files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0) <= SKILL_FILES_BYTES, "A skill's files add up to at most 1 MB")

const ComponentInput = z.object({
  type: z.enum(COMPONENT_TYPES),
  input: z.object({
    rawSourceText: z.string().max(200_000).optional(),
    metadata: z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(1_024).optional() }),
    files: SkillFiles.optional(),
  }),
})

export const PluginInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2_000).optional(),
  orgWide: z.boolean().default(false),
  components: z.array(ComponentInput).min(1).max(50),
})

export class LibraryError extends Error {
  readonly status: 400 | 403 | 404 | 409
  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

const PluginRow = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  owner_member_id: z.string(),
  org_wide: z.number(),
  status: z.enum(["active", "archived"]),
  builtin: z.string().nullable().default(null),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Plugin = z.infer<typeof PluginRow>

const ObjectRow = z.object({
  id: z.string(),
  plugin_id: z.string(),
  object_type: z.enum(COMPONENT_TYPES),
  name: z.string(),
  title: z.string(),
  description: z.string(),
  current_version_id: z.string(),
  models: z.string().default("[]"),
  updated_at: z.number(),
})
export type ConfigObject = z.infer<typeof ObjectRow>

const ModelList = z.array(z.string())

export function objectModels(object: ConfigObject): string[] {
  const parsed = ModelList.safeParse(parseJson(object.models))
  return parsed.success ? parsed.data : []
}

export function withModels(text: string, models: readonly string[]) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return text
  const kept = (match[1] ?? "").split(/\r?\n/).filter((line) => !/^models:/.test(line))
  const lines = models.length ? [...kept, `models: [${models.map((model) => JSON.stringify(model)).join(", ")}]`] : kept
  return `---\n${lines.join("\n")}\n---${text.slice(match[0].length)}`
}

const VersionRow = z.object({ id: z.string(), config_object_id: z.string(), raw_source_text: z.string(), created_at: z.number() })
const FileRow = z.object({ path: z.string(), content: z.string() })
const GrantRow = z.object({ id: z.string(), plugin_id: z.string(), member_id: z.string().nullable(), group_id: z.string().nullable(), org_wide: z.number(), created_at: z.number() })

export function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "") || "item"
}

const iso = (ms: number) => new Date(ms).toISOString()

export function frontmatter(text: string) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const fields = new Map<string, string>()
  for (const line of match?.[1]?.split(/\r?\n/) ?? []) {
    const pair = line.match(/^([A-Za-z_-]+):\s*(.*)$/)
    if (pair?.[1] && pair[2] !== undefined) fields.set(pair[1], pair[2].replace(/^["']|["']$/g, ""))
  }
  return fields
}

export function skillMarkdown(name: string, description: string, body: string) {
  if (body.startsWith("---")) return body
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`
}

export function canManageLibrary(db: Db, member: Member) {
  return permissionsOf(db, member).has("library.manage")
}

export function getPlugin(db: Db, id: string) {
  return one(PluginRow, db.prepare("SELECT * FROM plugins WHERE id = ?").get(id))
}

function grantsOf(db: Db, pluginId: string) {
  return many(GrantRow, db.prepare("SELECT * FROM plugin_access WHERE plugin_id = ? ORDER BY created_at").all(pluginId))
}

export function sharedWith(db: Db, member: Member, plugin: Plugin) {
  if (plugin.owner_member_id === member.id || plugin.org_wide) return true
  const groups = new Set(memberGroupIds(db, member.id))
  return grantsOf(db, plugin.id).some((grant) => grant.org_wide || grant.member_id === member.id || (grant.group_id !== null && groups.has(grant.group_id)))
}

export function canSee(db: Db, member: Member, plugin: Plugin) {
  return sharedWith(db, member, plugin) || canManageLibrary(db, member)
}

export function canEdit(db: Db, member: Member, plugin: Plugin) {
  return plugin.owner_member_id === member.id || canManageLibrary(db, member)
}

function mustSee(db: Db, member: Member, id: string) {
  const plugin = getPlugin(db, id)
  if (!plugin || !canSee(db, member, plugin)) throw new LibraryError(404, "No such plugin")
  return plugin
}

function mustEdit(db: Db, member: Member, id: string) {
  const plugin = mustSee(db, member, id)
  if (!canEdit(db, member, plugin)) throw new LibraryError(403, "Only the plugin's owner or a library manager can change it")
  return plugin
}

export function visiblePlugins(db: Db, member: Member, status: "active" | "archived" | "all" = "active") {
  const rows = many(PluginRow, db.prepare("SELECT * FROM plugins ORDER BY updated_at DESC").all())
  return rows.filter((plugin) => (status === "all" || plugin.status === status) && canSee(db, member, plugin))
}

export function objectsOf(db: Db, pluginId: string) {
  return many(ObjectRow, db.prepare("SELECT * FROM config_objects WHERE plugin_id = ? ORDER BY object_type, name").all(pluginId))
}

function latestVersion(db: Db, object: ConfigObject) {
  return one(VersionRow, db.prepare("SELECT * FROM config_versions WHERE id = ?").get(object.current_version_id))
}

function uniqueName(db: Db, pluginId: string, type: ComponentType, wanted: string) {
  const taken = new Set(objectsOf(db, pluginId).filter((object) => object.object_type === type).map((object) => object.name))
  let name = wanted
  for (let index = 2; taken.has(name); index++) name = `${wanted}-${index}`
  return name
}

function addVersion(db: Db, objectId: string, text: string, memberId: string, files: readonly SkillFile[] = []) {
  const id = newId("cfv")
  db.prepare("INSERT INTO config_versions (id, config_object_id, raw_source_text, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(id, objectId, text, memberId, now())
  const insert = db.prepare("INSERT INTO config_version_files (version_id, path, content) VALUES (?, ?, ?)")
  for (const file of files) insert.run(id, file.path, file.content)
  return id
}

export function versionFiles(db: Db, versionId: string): SkillFile[] {
  return many(FileRow, db.prepare("SELECT path, content FROM config_version_files WHERE version_id = ? ORDER BY path").all(versionId))
}

export function currentFiles(db: Db, object: ConfigObject) {
  return versionFiles(db, object.current_version_id)
}

export function insertPlugin(db: Db, input: { id: string; name: string; description: string; ownerId: string }) {
  db.prepare("INSERT INTO plugins (id, name, description, owner_member_id, org_wide, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 'active', ?, ?)").run(
    input.id,
    input.name,
    input.description,
    input.ownerId,
    now(),
    now(),
  )
  const plugin = getPlugin(db, input.id)
  if (!plugin) throw new LibraryError(404, "The plugin was not saved")
  return plugin
}

export function createPlugin(db: Db, member: Member, input: unknown) {
  const parsed = PluginInput.parse(input)
  return transaction(db, () => {
    const id = newId("plg")
    db.prepare("INSERT INTO plugins (id, name, description, owner_member_id, org_wide, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)").run(
      id,
      parsed.name,
      parsed.description ?? "",
      member.id,
      parsed.orgWide ? 1 : 0,
      now(),
      now(),
    )
    const created: ConfigObject[] = []
    for (const component of parsed.components) {
      const name = uniqueName(db, id, component.type, slug(component.input.metadata.name))
      const description = component.input.metadata.description ?? frontmatter(component.input.rawSourceText ?? "").get("description") ?? ""
      const raw = component.input.rawSourceText ?? ""
      const text = component.type === "skill" ? skillMarkdown(name, description || component.input.metadata.name, raw) : raw
      const objectId = newId("cfg")
      db.prepare("INSERT INTO config_objects (id, plugin_id, object_type, name, title, description, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)").run(
        objectId,
        id,
        component.type,
        name,
        component.input.metadata.name,
        description,
        now(),
        now(),
      )
      const files = component.type === "skill" ? (component.input.files ?? []) : []
      const versionId = addVersion(db, objectId, text, member.id, files)
      db.prepare("UPDATE config_objects SET current_version_id = ? WHERE id = ?").run(versionId, objectId)
      const object = one(ObjectRow, db.prepare("SELECT * FROM config_objects WHERE id = ?").get(objectId))
      if (object) created.push(object)
    }
    const plugin = getPlugin(db, id)
    if (!plugin) throw new LibraryError(404, "The plugin was not saved")
    return { plugin, objects: created }
  })
}

export function updateObject(db: Db, member: Member, objectId: string, input: { rawSourceText: string; description?: string; files?: readonly SkillFile[] }) {
  const object = one(ObjectRow, db.prepare("SELECT * FROM config_objects WHERE id = ?").get(objectId))
  if (!object) throw new LibraryError(404, "No such item")
  const plugin = mustEdit(db, member, object.plugin_id)
  const description = input.description ?? frontmatter(input.rawSourceText).get("description") ?? object.description
  const text = object.object_type === "skill" ? skillMarkdown(object.name, description || object.title, input.rawSourceText) : input.rawSourceText
  const files = object.object_type === "skill" ? (input.files ? SkillFiles.parse(input.files) : currentFiles(db, object)) : []
  const versionId = addVersion(db, object.id, text, member.id, files)
  db.prepare("UPDATE config_objects SET current_version_id = ?, description = ?, updated_at = ? WHERE id = ?").run(versionId, description, now(), object.id)
  db.prepare("UPDATE plugins SET updated_at = ? WHERE id = ?").run(now(), plugin.id)
  const updated = one(ObjectRow, db.prepare("SELECT * FROM config_objects WHERE id = ?").get(object.id))
  if (!updated) throw new LibraryError(404, "No such item")
  return { plugin, object: updated }
}

export function setStatus(db: Db, member: Member, id: string, status: "active" | "archived") {
  const plugin = mustEdit(db, member, id)
  db.prepare("UPDATE plugins SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), plugin.id)
  return mustSee(db, member, id)
}

export function addGrant(db: Db, member: Member, pluginId: string, input: unknown) {
  const plugin = mustEdit(db, member, pluginId)
  const grant = z
    .object({ orgMembershipId: z.string().optional(), teamId: z.string().optional(), orgWide: z.boolean().optional() })
    .parse(input)
  if (grant.orgWide) {
    db.prepare("UPDATE plugins SET org_wide = 1, updated_at = ? WHERE id = ?").run(now(), plugin.id)
    return { id: `orgwide_${plugin.id}`, orgMembershipId: null, teamId: null, orgWide: true, role: "viewer" }
  }
  if (!grant.orgMembershipId && !grant.teamId) throw new LibraryError(400, "Share with a person, a group, or everyone")
  const id = newId("pga")
  db.prepare("INSERT INTO plugin_access (id, plugin_id, member_id, group_id, org_wide, created_at) VALUES (?, ?, ?, ?, 0, ?)").run(
    id,
    plugin.id,
    grant.orgMembershipId ?? null,
    grant.teamId ?? null,
    now(),
  )
  return { id, orgMembershipId: grant.orgMembershipId ?? null, teamId: grant.teamId ?? null, orgWide: false, role: "viewer" }
}

export function removeGrant(db: Db, member: Member, pluginId: string, grantId: string) {
  const plugin = mustEdit(db, member, pluginId)
  if (grantId === `orgwide_${plugin.id}`) {
    db.prepare("UPDATE plugins SET org_wide = 0, updated_at = ? WHERE id = ?").run(now(), plugin.id)
    return
  }
  if (db.prepare("DELETE FROM plugin_access WHERE id = ? AND plugin_id = ?").run(grantId, plugin.id).changes === 0) throw new LibraryError(404, "No such share")
}

export function accessJson(db: Db, plugin: Plugin) {
  const grants = grantsOf(db, plugin.id).map((grant) => ({
    id: grant.id,
    orgMembershipId: grant.member_id,
    teamId: grant.group_id,
    orgWide: false,
    role: "viewer",
  }))
  return plugin.org_wide ? [{ id: `orgwide_${plugin.id}`, orgMembershipId: null, teamId: null, orgWide: true, role: "viewer" }, ...grants] : grants
}

function memberCount(db: Db, plugin: Plugin) {
  if (plugin.org_wide) return one(z.object({ n: z.number() }), db.prepare("SELECT count(*) AS n FROM members WHERE status = 'active'").get())?.n ?? 0
  return grantsOf(db, plugin.id).length + 1
}

export function pluginJson(db: Db, plugin: Plugin) {
  const counts: Record<string, number> = {}
  for (const object of objectsOf(db, plugin.id)) counts[object.object_type] = (counts[object.object_type] ?? 0) + 1
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description || null,
    status: plugin.status,
    memberCount: memberCount(db, plugin),
    updatedAt: iso(plugin.updated_at),
    componentCounts: counts,
  }
}

export function objectJson(db: Db, object: ConfigObject) {
  const version = latestVersion(db, object)
  const file = FILE_NAMES[object.object_type](object.name)
  return {
    id: object.id,
    objectType: object.object_type,
    title: object.title,
    description: object.description || null,
    currentFileName: file.split("/").at(-1) ?? file,
    currentFileExtension: "md",
    currentRelativePath: file,
    status: "active",
    updatedAt: iso(object.updated_at),
    latestVersion: version
      ? { id: version.id, rawSourceText: version.raw_source_text, normalizedPayloadJson: null, sourceRevisionRef: null, createdAt: iso(version.created_at) }
      : null,
  }
}

export function membershipsJson(db: Db, plugin: Plugin) {
  return objectsOf(db, plugin.id).map((object) => ({ id: `mbr_${object.id}`, pluginId: plugin.id, configObjectId: object.id, configObject: objectJson(db, object) }))
}

export function libraryItemJson(db: Db, member: Member, plugin: Plugin, ownerName: string) {
  const objects = objectsOf(db, plugin.id)
  const groups = new Set(memberGroupIds(db, member.id))
  const edges: Record<string, unknown>[] = []
  if (plugin.owner_member_id === member.id) edges.push({ kind: "mine" })
  if (plugin.org_wide) edges.push({ kind: "org_wide" })
  for (const grant of grantsOf(db, plugin.id)) {
    if (grant.member_id === member.id) edges.push({ kind: "person", sharedBy: { orgMembershipId: plugin.owner_member_id, name: ownerName }, grantedAt: iso(grant.created_at) })
    if (grant.group_id && groups.has(grant.group_id)) {
      const group = one(z.object({ name: z.string() }), db.prepare("SELECT name FROM groups WHERE id = ?").get(grant.group_id))
      edges.push({ kind: "team", team: { id: grant.group_id, name: group?.name ?? "Group" } })
    }
  }
  return {
    type: "plugin",
    id: plugin.id,
    name: plugin.name,
    description: plugin.description || null,
    componentKinds: [...new Set(objects.map((object) => object.object_type))],
    componentCount: objects.length,
    role: canEdit(db, member, plugin) ? (plugin.owner_member_id === member.id ? "owner" : "manager") : "viewer",
    edges,
  }
}

export interface IndexedSkill {
  name: string
  capability: string
  url: string
  title: string
  description: string
  pluginName: string
  text: string
  files: SkillFile[]
  models: string[]
  objectId: string
  pluginId: string
}

export function skillsFor(db: Db, member: Member): IndexedSkill[] {
  const skills: IndexedSkill[] = []
  for (const plugin of visiblePlugins(db, member)) {
    for (const object of objectsOf(db, plugin.id).filter((item) => item.object_type === "skill")) {
      const version = latestVersion(db, object)
      if (!version) continue
      const models = objectModels(object)
      skills.push({
        name: object.name,
        capability: `plugin:${plugin.id}:${object.name}`,
        url: `skill://${plugin.id}/${object.name}/SKILL.md`,
        title: object.title,
        description: object.description || object.title,
        pluginName: plugin.name,
        text: withModels(version.raw_source_text, models),
        files: versionFiles(db, version.id),
        models,
        objectId: object.id,
        pluginId: plugin.id,
      })
    }
  }
  return skills
}

export const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`

export function skillIndex(db: Db, member: Member) {
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: skillsFor(db, member).map((skill) => ({
      name: skill.name,
      type: "skill-md",
      title: skill.title,
      description: skill.description.slice(0, 1_024),
      pluginName: skill.pluginName,
      url: skill.url,
      capability: skill.capability,
      digest: sha256(skill.text),
      size: Buffer.byteLength(skill.text, "utf8"),
      ...(skill.models.length ? { models: skill.models } : {}),
      ...(skill.files.length
        ? { files: skill.files.map((file) => ({ path: file.path, digest: sha256(file.content), size: Buffer.byteLength(file.content, "utf8") })) }
        : {}),
    })),
  }
}

export const modelFree = (skill: IndexedSkill) => skill.models.length === 0

const ENGINE_PROVIDERS = ["paraframes/", "lpr_seyali/"]

export function normalizeModel(value: string) {
  const trimmed = value.trim()
  const prefix = ENGINE_PROVIDERS.find((candidate) => trimmed.startsWith(candidate))
  return prefix ? trimmed.slice(prefix.length) : trimmed
}

export function checkModels(models: readonly string[], offered: ReadonlySet<string>) {
  const chosen = [...new Set(models.map(normalizeModel).filter(Boolean))]
  const unknown = chosen.filter((model) => !offered.has(model))
  if (unknown.length) throw new LibraryError(400, `Guard does not offer ${unknown.join(", ")}`)
  return chosen
}

export function setModels(db: Db, member: Member, objectId: string, models: readonly string[], offered: ReadonlySet<string>) {
  const object = one(ObjectRow, db.prepare("SELECT * FROM config_objects WHERE id = ?").get(objectId))
  if (!object) throw new LibraryError(404, "No such item")
  if (object.object_type !== "skill") throw new LibraryError(400, "Only skills can be limited to models")
  const plugin = mustEdit(db, member, object.plugin_id)
  const chosen = checkModels(models, offered)
  db.prepare("UPDATE config_objects SET models = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(chosen), now(), object.id)
  db.prepare("UPDATE plugins SET updated_at = ? WHERE id = ?").run(now(), plugin.id)
  return { plugin, models: chosen }
}

export function findSkillFile(db: Db, member: Member, uri: string) {
  if (!uri.startsWith("skill://")) return undefined
  const [pluginId, name, ...rest] = uri.slice("skill://".length).split("/")
  if (!pluginId || !name || rest.length === 0) return undefined
  let path: string
  try {
    path = rest.map((segment) => decodeURIComponent(segment)).join("/")
  } catch {
    return undefined
  }
  const skill = skillsFor(db, member).find((entry) => entry.pluginId === pluginId && entry.name === name)
  return skill?.files.find((file) => file.path === path)
}

export function findSkill(db: Db, member: Member, reference: string) {
  const skills = skillsFor(db, member)
  return skills.find((skill) => skill.capability === reference || skill.url === reference) ?? skills.find((skill) => skill.name === reference)
}
