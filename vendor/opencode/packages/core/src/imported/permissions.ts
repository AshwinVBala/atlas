export * as ImportedPermissions from "./permissions.js"

import path from "node:path"
import type { ImportedSetup } from "@opencode/schema/imported-setup"
import type { Permission } from "@opencode/schema/permission"
import { isRecord } from "@opencode/util/record"
import { parse } from "jsonc-parser"
import { ImportedFiles } from "./files.js"

export interface Roots {
  readonly root: string
  readonly home?: string
  readonly project: boolean
  readonly global: boolean
  readonly claude: boolean
}

export interface Found {
  readonly tool: ImportedSetup.Tool
  readonly path: string
  readonly rule: string
  readonly rules: Permission.Ruleset
  readonly reason?: string
}

/**
 * Deny rules from Claude Code settings and patterns from `.cursorignore` and `.codeiumignore`, as engine deny rules.
 * Only denies are read: an `allow` or `ask` rule, or a `!pattern` that re-includes a file, could loosen what the
 * organization or the engine's approvals require, so those are never imported.
 */
export function discover(roots: Roots): Found[] {
  const found: Found[] = []
  const settings: Array<{ file: string; base: string }> = []
  if (roots.claude && roots.project) {
    settings.push({ file: path.join(roots.root, ".claude", "settings.json"), base: roots.root })
    settings.push({ file: path.join(roots.root, ".claude", "settings.local.json"), base: roots.root })
  }
  if (roots.claude && roots.global && roots.home)
    settings.push({ file: path.join(roots.home, ".claude", "settings.json"), base: roots.home })
  for (const { file, base } of settings) {
    const text = ImportedFiles.readText(file)
    if (text === undefined) continue
    const parsed: unknown = parse(text, [], { allowTrailingComma: true })
    const permissions = isRecord(parsed) ? parsed.permissions : undefined
    const deny = isRecord(permissions) && Array.isArray(permissions.deny) ? permissions.deny : []
    for (const rule of deny) {
      if (typeof rule !== "string" || !rule.trim()) continue
      found.push({ tool: "claude-code", path: file, rule, ...claudeRule(rule.trim(), { root: roots.root, base, home: roots.home }) })
    }
  }
  if (roots.project) {
    for (const [name, tool] of [
      [".cursorignore", "cursor"],
      [".codeiumignore", "windsurf"],
    ] as const) {
      const file = path.join(roots.root, name)
      const text = ImportedFiles.readText(file)
      if (text === undefined) continue
      for (const line of text.split(/\r?\n/)) {
        const pattern = line.trim()
        if (!pattern || pattern.startsWith("#")) continue
        found.push({ tool, path: file, rule: pattern, ...ignoreRule(pattern) })
      }
    }
  }
  return found
}

const FILE_TOOLS: Record<string, readonly ("read" | "edit")[]> = {
  Read: ["read"],
  Edit: ["edit"],
  Write: ["edit"],
  MultiEdit: ["edit"],
  NotebookEdit: ["edit"],
}

/**
 * One Claude Code deny rule, `Tool` or `Tool(specifier)`. File rules follow Claude Code's path forms: `//abs` is
 * absolute, `~/` is the home folder, `/path` is relative to the folder that holds the settings, and anything else
 * is relative to the project. `Bash(npm run test:*)` denies the command with any arguments.
 */
export function claudeRule(
  rule: string,
  places: { readonly root: string; readonly base: string; readonly home?: string },
): { rules: Permission.Ruleset; reason?: string } {
  const match = rule.match(/^([A-Za-z_][\w]*)(?:\((.*)\))?$/)
  if (!match) return { rules: [], reason: "Not a rule Seyali can read." }
  const [, tool, specifier] = match
  const deny = (action: string, resource: string) => ({ action, resource, effect: "deny" as const })
  if (FILE_TOOLS[tool]) {
    const actions = FILE_TOOLS[tool]
    if (specifier === undefined || specifier === "" || specifier === "**") return { rules: actions.map((action) => deny(action, "*")) }
    const patterns = filePatterns(specifier, places)
    if (!patterns.length) return { rules: [], reason: "Uses the home folder, which is not known here." }
    return { rules: actions.flatMap((action) => patterns.map((pattern) => deny(action, pattern))) }
  }
  if (tool === "Bash") {
    if (specifier === undefined || specifier === "" || specifier === "*") return { rules: [deny("shell", "*")] }
    const command = specifier.replace(/:\*$/, " *").trim()
    return { rules: [deny("shell", command)] }
  }
  if (tool === "WebFetch") {
    if (specifier === undefined) return { rules: [deny("webfetch", "*")] }
    const domain = specifier.match(/^domain:(.+)$/)?.[1]
    return domain ? { rules: [deny("webfetch", `*://${domain}*`), deny("webfetch", `*.${domain}*`)] } : { rules: [deny("webfetch", "*")] }
  }
  if (tool === "WebSearch") return { rules: [deny("websearch", "*")] }
  const mcp = tool.match(/^mcp__([^_]+(?:_[^_]+)*?)(?:__(.+))?$/)
  if (mcp) return { rules: [deny(`${mcp[1]}_${mcp[2] ?? "*"}`, "*")] }
  return { rules: [], reason: `Seyali has no tool that matches ${tool}.` }
}

function filePatterns(specifier: string, places: { readonly root: string; readonly base: string; readonly home?: string }) {
  const spec = specifier.replace(/\\/g, "/")
  const absolute = spec.startsWith("//")
    ? spec.slice(1)
    : spec.startsWith("~/")
      ? places.home
        ? path.posix.join(places.home.replace(/\\/g, "/"), spec.slice(2))
        : undefined
      : spec.startsWith("/")
        ? path.posix.join(places.base.replace(/\\/g, "/"), spec)
        : undefined
  if (absolute === undefined && (spec.startsWith("~/") || spec.startsWith("//"))) return []
  const root = places.root.replace(/\\/g, "/")
  if (absolute !== undefined) {
    const relative = path.posix.relative(root, absolute)
    const inside = relative !== "" && !relative.startsWith("..") && !path.posix.isAbsolute(relative)
    return inside ? [absolute, relative] : [absolute]
  }
  return projectPatterns(spec.replace(/^\.\//, ""), !spec.includes("/"))
}

/** The engine names a file inside the session's folder by its relative path, and any other file by its full path. */
function projectPatterns(pattern: string, anyDepth: boolean) {
  const clean = pattern.replace(/\/+$/, "").replace(/\*\*/g, "*")
  if (!clean) return []
  const exact = anyDepth ? [clean, `*/${clean}`] : [clean]
  return [...exact, ...exact.map((item) => `${item}/*`)]
}

/**
 * A `.gitignore`-style line from `.cursorignore` or `.codeiumignore`. A pattern without a slash in the middle
 * matches at any depth; one starting with `/` or holding a slash matches from the project root.
 */
export function ignoreRule(pattern: string): { rules: Permission.Ruleset; reason?: string } {
  if (pattern.startsWith("!")) return { rules: [], reason: "Re-includes files, which would loosen access, so it is not imported." }
  const body = pattern.replace(/\\(?=[#!])/, "")
  const anchored = body.startsWith("/") || body.replace(/\/+$/, "").includes("/")
  const patterns = projectPatterns(body.replace(/^\//, ""), !anchored)
  return {
    rules: (["read", "edit"] as const).flatMap((action) => patterns.map((resource) => ({ action, resource, effect: "deny" as const }))),
  }
}
