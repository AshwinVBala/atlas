import { z } from "zod"
import type { Db } from "./db.ts"
import { now } from "./ids.ts"
import { memberGroupIds, type Member } from "./identity.ts"
import { MIN_RETENTION_DAYS, readSettings } from "./settings.ts"

export const Effect = z.enum(["allow", "ask", "deny"])
export type Effect = z.infer<typeof Effect>
const STRICTNESS: Record<Effect, number> = { allow: 0, ask: 1, deny: 2 }
const stricter = (a: Effect, b: Effect) => (STRICTNESS[a] >= STRICTNESS[b] ? a : b)

const patterns = z.array(z.string().trim().min(1).max(500)).max(500)

/** Rules for the agent (Atlas CLI and desktop engine). Group policies add to the organization's; the strictest wins. */
export const AgentPolicySchema = z.object({
  shell: z
    .object({
      default: Effect.default("ask"),
      /** Commands such as `git push *` or `rm -rf *`, each with its own effect. */
      rules: z.array(z.object({ pattern: z.string().trim().min(1).max(500), effect: Effect })).max(500).default([]),
    })
    .default({ default: "ask", rules: [] }),
  files: z
    .object({
      /** Paths the agent may not read or edit. `*` matches across folders: `*.env*`, `*.pem`, `*secrets*`. */
      deny: patterns.default([]),
      /** Folders the agent may work in. Empty means the open workspace only. */
      workspaceFolders: patterns.default([]),
      /** Editing outside the workspace folders. */
      outsideWorkspace: Effect.default("ask"),
    })
    .default({ deny: [], workspaceFolders: [], outsideWorkspace: "ask" }),
  browser: z
    .object({
      /** The desktop app's browser and the agent's web fetching. */
      enabled: z.boolean().default(false),
      allow: patterns.default([]),
      block: patterns.default([]),
    })
    .default({ enabled: false, allow: [], block: [] }),
  mcp: z
    .object({
      /** MCP servers the agent may use, by name. Remote ones must also be on a host the Atlas build allows. */
      allowedServers: patterns.default([]),
    })
    .default({ allowedServers: [] }),
})
export type AgentPolicy = z.infer<typeof AgentPolicySchema>

export const Effort = z.enum(["low", "medium", "high"])
export type Effort = z.infer<typeof Effort>
const EFFORT_ORDER: Record<Effort, number> = { low: 0, medium: 1, high: 2 }

/** Which models a group may use. Groups grant models on top of the organization's; denies win. */
export const ModelPolicySchema = z.object({
  allow: patterns.default([]),
  deny: patterns.default([]),
  /** Models only members with a Premium seat may use, whatever else allows them. Organization level only. */
  premium: patterns.default([]),
  defaultModel: z.string().trim().min(1).nullable().default(null),
  defaultEffort: Effort.nullable().default(null),
  maxEffort: Effort.nullable().default(null),
})
export type ModelPolicy = z.infer<typeof ModelPolicySchema>

/** Per-group transcript retention: shorter than the organization's, or no transcripts at all. */
export const RetentionPolicySchema = z.object({
  zeroDataRetention: z.boolean().default(false),
  transcriptDays: z.number().int().min(MIN_RETENTION_DAYS).max(3650).nullable().default(null),
})
export type RetentionPolicy = z.infer<typeof RetentionPolicySchema>

const SCHEMAS = { agent: AgentPolicySchema, models: ModelPolicySchema, retention: RetentionPolicySchema }
type Kind = keyof typeof SCHEMAS
type Body<K extends Kind> = z.infer<(typeof SCHEMAS)[K]>

export function readPolicy<K extends Kind>(db: Db, kind: K, scope: { type: "org" } | { type: "group"; id: string }): Body<K> | undefined {
  const row = db
    .prepare("SELECT body FROM policies WHERE kind = ? AND scope_type = ? AND scope_id = ?")
    .get(kind, scope.type, scope.type === "group" ? scope.id : "") as { body: string } | undefined
  return row ? (SCHEMAS[kind].parse(JSON.parse(row.body)) as Body<K>) : undefined
}

export function writePolicy<K extends Kind>(db: Db, kind: K, scope: { type: "org" } | { type: "group"; id: string }, body: unknown) {
  const parsed = SCHEMAS[kind].parse(body) as Body<K>
  if (kind === "models" && scope.type === "group" && (parsed as ModelPolicy).premium.length)
    throw new Error("Premium models are set for the whole organization")
  db.prepare(
    `INSERT INTO policies (id, kind, scope_type, scope_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, scope_type, scope_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  ).run(`${kind}:${scope.type}:${scope.type === "group" ? scope.id : ""}`, kind, scope.type, scope.type === "group" ? scope.id : "", JSON.stringify(parsed), now())
  return parsed
}

export function deletePolicy(db: Db, kind: Kind, groupId: string) {
  db.prepare("DELETE FROM policies WHERE kind = ? AND scope_type = 'group' AND scope_id = ?").run(kind, groupId)
}

function groupPolicies<K extends Kind>(db: Db, kind: K, member: Member) {
  return memberGroupIds(db, member.id).flatMap((id) => {
    const body = readPolicy(db, kind, { type: "group", id })
    return body ? [body] : []
  })
}

/** The agent rules one member runs under: the organization's, tightened by each of their groups. */
export function effectiveAgentPolicy(db: Db, member: Member): AgentPolicy {
  const base = readPolicy(db, "agent", { type: "org" }) ?? AgentPolicySchema.parse({})
  return groupPolicies(db, "agent", member).reduce<AgentPolicy>(
    (acc, group) => ({
      shell: {
        default: stricter(acc.shell.default, group.shell.default),
        rules: [...acc.shell.rules, ...group.shell.rules],
      },
      files: {
        deny: union(acc.files.deny, group.files.deny),
        workspaceFolders: acc.files.workspaceFolders.length ? acc.files.workspaceFolders : group.files.workspaceFolders,
        outsideWorkspace: stricter(acc.files.outsideWorkspace, group.files.outsideWorkspace),
      },
      browser: {
        enabled: acc.browser.enabled && group.browser.enabled,
        allow: acc.browser.allow.length ? acc.browser.allow : group.browser.allow,
        block: union(acc.browser.block, group.browser.block),
      },
      mcp: {
        allowedServers: acc.mcp.allowedServers.filter((server) => !group.mcp.allowedServers.length || group.mcp.allowedServers.includes(server)),
      },
    }),
    base,
  )
}

export interface ModelAccess {
  allowed(model: string): { ok: true } | { ok: false; reason: string }
  defaultModel: string | null
  defaultEffort: Effort | null
  maxEffort: Effort | null
}

/** What models one member may use, with the default model and effort that apply to them. */
export function effectiveModelAccess(db: Db, member: Member): ModelAccess {
  const org = readPolicy(db, "models", { type: "org" }) ?? ModelPolicySchema.parse({})
  const groups = groupPolicies(db, "models", member)
  const allow = union(org.allow.length ? org.allow : ["*"], ...groups.map((group) => group.allow))
  const deny = union(org.deny, ...groups.map((group) => group.deny))
  const groupDefault = groups.find((group) => group.defaultModel)?.defaultModel ?? null
  const groupEffort = groups.find((group) => group.defaultEffort)?.defaultEffort ?? null
  const maxEfforts = [org.maxEffort, ...groups.map((group) => group.maxEffort)].filter((value): value is Effort => value !== null)
  return {
    allowed(model) {
      if (deny.some((pattern) => globMatch(pattern, model))) return { ok: false, reason: `${model} is blocked by your organization` }
      if (!allow.some((pattern) => globMatch(pattern, model))) return { ok: false, reason: `${model} is not enabled for you` }
      if (member.seat_tier !== "premium" && org.premium.some((pattern) => globMatch(pattern, model)))
        return { ok: false, reason: `${model} needs a Premium seat` }
      return { ok: true }
    },
    defaultModel: groupDefault ?? org.defaultModel,
    defaultEffort: groupEffort ?? org.defaultEffort,
    maxEffort: maxEfforts.length ? maxEfforts.reduce((a, b) => (EFFORT_ORDER[a] <= EFFORT_ORDER[b] ? a : b)) : null,
  }
}

/** The effort a request runs at: the default when it names none, never above the maximum. */
export function resolveEffort(requested: string | undefined, access: ModelAccess): Effort | undefined {
  const parsed = Effort.safeParse(requested)
  let effort = parsed.success ? parsed.data : (access.defaultEffort ?? undefined)
  if (effort && access.maxEffort && EFFORT_ORDER[effort] > EFFORT_ORDER[access.maxEffort]) effort = access.maxEffort
  return effort
}

/** Whether prompts and replies for this member are stored, and for how long. */
export function effectiveRetention(db: Db, member: Member) {
  const settings = readSettings(db)
  const groups = groupPolicies(db, "retention", member)
  const zero = settings.zeroDataRetention || groups.some((group) => group.zeroDataRetention)
  const days = Math.min(settings.retentionDays.transcripts, ...groups.map((group) => group.transcriptDays ?? Number.MAX_SAFE_INTEGER))
  return { zeroDataRetention: zero, transcriptDays: days }
}

function union(...lists: readonly (readonly string[])[]) {
  return [...new Set(lists.flat())]
}

/** `*` matches any run of characters; everything else is literal. Case-insensitive. */
export function globMatch(pattern: string, value: string) {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}$`, "i").test(value)
}
