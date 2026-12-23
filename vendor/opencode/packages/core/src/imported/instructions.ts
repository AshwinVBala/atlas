export * as ImportedInstructions from "./instructions.js"

import { createHash } from "node:crypto"
import path from "node:path"
import type { ImportedSetup } from "@opencode/schema/imported-setup"
import { Glob } from "@opencode/util/glob"
import { Token } from "../util/token.js"
import { ImportedFiles } from "./files.js"
import { ImportedFrontmatter } from "./frontmatter.js"

export interface Roots {
  /** The session's folder, resolved. */
  readonly start: string
  /** The project root, resolved. Root-level files such as `.cursorrules` and `.github/` are read here. */
  readonly root: string
  /** The farthest folder the upward walk reads, inclusive: the home folder when it holds `start`, else `root`. */
  readonly stop: string
  readonly home?: string
  readonly codexHome?: string
  readonly project: boolean
  readonly global: boolean
  readonly claude: boolean
}

export interface Entry {
  readonly path: string
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly kind: "always" | "glob" | "on-request"
  readonly content: string
  readonly description?: string
  readonly globs?: readonly string[]
  /** The folder `globs` are relative to. */
  readonly base: string
  readonly importedBy?: string
}

export interface Skipped {
  readonly path: string
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly kind: Entry["kind"]
  readonly status: "duplicate" | "skipped"
  readonly reason: string
  readonly importedBy?: string
}

export interface Found {
  readonly entries: readonly Entry[]
  readonly skipped: readonly Skipped[]
}

/** Claude Code follows `@path` imports this many hops deep. */
const MAX_IMPORT_DEPTH = 5

interface Candidate {
  readonly path: string
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly parse: (content: string) => Omit<Entry, "path" | "tool" | "scope" | "content"> & { readonly content: string }
  readonly imports?: boolean
}

/**
 * Instruction files other coding agents read, in render order: user files, then project files from the farthest
 * folder to the nearest. `loaded` are the files the engine's own discovery already reads (AGENTS.md, and CLAUDE.md
 * where no AGENTS.md exists); a file reached twice, by path or by identical text, loads once.
 */
export function discover(roots: Roots, loaded: ReadonlyArray<{ readonly path: string; readonly content: string }>): Found {
  const seenPaths = new Set<string>()
  const seenText = new Set<string>()
  for (const file of loaded) {
    const real = ImportedFiles.real(file.path)
    if (real) seenPaths.add(real)
    seenText.add(digest(file.content))
  }
  const entries: Entry[] = []
  const skipped: Skipped[] = []

  const accept = (candidate: Candidate, depth: number, importedBy?: string) => {
    const real = ImportedFiles.real(candidate.path)
    if (!real) return
    const kind = candidate.parse("").kind
    const base = { path: candidate.path, tool: candidate.tool, scope: candidate.scope, kind, ...(importedBy ? { importedBy } : {}) }
    if (seenPaths.has(real)) {
      skipped.push({ ...base, status: "duplicate", reason: "Already loaded from another file." })
      return
    }
    seenPaths.add(real)
    const text = ImportedFiles.readText(real)
    if (text === undefined) {
      skipped.push({ ...base, status: "skipped", reason: "Too large or not a text file." })
      return
    }
    const parsed = candidate.parse(text)
    if (!parsed.content.trim()) {
      if (candidate.imports) follow(candidate, text, depth)
      return
    }
    const hash = digest(parsed.content)
    if (seenText.has(hash)) {
      skipped.push({ ...base, kind: parsed.kind, status: "duplicate", reason: "Same text as a file already loaded." })
      return
    }
    seenText.add(hash)
    entries.push({ ...parsed, path: candidate.path, tool: candidate.tool, scope: candidate.scope, ...(importedBy ? { importedBy } : {}) })
    if (candidate.imports) follow(candidate, text, depth)
  }

  // `@path` imports load after the file that names them, as their own entries.
  const follow = (from: Candidate, text: string, depth: number) => {
    if (depth >= MAX_IMPORT_DEPTH) return
    for (const reference of references(text)) {
      const target = resolveReference(reference, path.dirname(from.path), roots.home)
      if (!target || !ImportedFiles.isFile(target)) continue
      const allowed = importAllowed(from.scope, target, roots)
      if (!allowed) {
        skipped.push({
          path: target,
          tool: from.tool,
          scope: from.scope,
          kind: "always",
          status: "skipped",
          reason: "Imported from outside the project. Seyali follows a project file's imports only inside the project and ~/.claude.",
          importedBy: from.path,
        })
        continue
      }
      accept({ ...from, path: target, parse: always }, depth + 1, from.path)
    }
  }

  for (const file of loaded) {
    if (!roots.claude || !isClaudeFile(file.path)) continue
    const scope: ImportedSetup.Scope = roots.home && ImportedFiles.within(path.join(roots.home, ".claude"), file.path) ? "user" : "project"
    follow({ path: file.path, tool: "claude-code", scope, parse: always, imports: true }, file.content, 0)
  }

  for (const candidate of candidates(roots)) accept(candidate, 0)
  return { entries, skipped }
}

function candidates(roots: Roots): Candidate[] {
  const list: Candidate[] = []
  if (roots.global && roots.home) {
    if (roots.claude)
      list.push({ path: path.join(roots.home, ".claude", "CLAUDE.md"), tool: "claude-code", scope: "user", parse: always, imports: true })
    const codex = roots.codexHome ?? path.join(roots.home, ".codex")
    list.push({ path: path.join(codex, "AGENTS.md"), tool: "codex", scope: "user", parse: always })
  }
  if (!roots.project) return list
  const walk = ImportedFiles.ancestors(roots.start, roots.stop).toReversed()
  for (const directory of walk) {
    if (roots.home && directory === roots.home) continue
    if (roots.claude)
      for (const name of ["CLAUDE.md", path.join(".claude", "CLAUDE.md"), "CLAUDE.local.md"])
        list.push({ path: path.join(directory, name), tool: "claude-code", scope: "project", parse: always, imports: true })
    // Cursor reads rules folders in the workspace, not above it.
    if (!ImportedFiles.within(roots.root, directory)) continue
    for (const file of ImportedFiles.list(path.join(directory, ".cursor", "rules"), /\.mdc?$/))
      list.push({ path: file, tool: "cursor", scope: "project", parse: (content) => cursorRule(content, directory) })
  }
  const root = roots.root
  list.push({ path: path.join(root, ".cursorrules"), tool: "cursor", scope: "project", parse: always })
  list.push({ path: path.join(root, ".windsurfrules"), tool: "windsurf", scope: "project", parse: always })
  for (const file of ImportedFiles.list(path.join(root, ".windsurf", "rules"), /\.md$/))
    list.push({ path: file, tool: "windsurf", scope: "project", parse: (content) => windsurfRule(content, root) })
  list.push({ path: path.join(root, ".github", "copilot-instructions.md"), tool: "copilot", scope: "project", parse: always })
  for (const file of ImportedFiles.list(path.join(root, ".github", "instructions"), /\.instructions\.md$/))
    list.push({ path: file, tool: "copilot", scope: "project", parse: (content) => copilotRule(content, root) })
  return list
}

const always = (content: string) => ({ kind: "always" as const, content, base: "" })

/** Cursor `.mdc` rules: `alwaysApply` loads always, `globs` attach to matching files, otherwise read on request. */
export function cursorRule(content: string, base: string) {
  const { data, body } = ImportedFrontmatter.parse(content)
  const description = ImportedFrontmatter.text(data.description)
  const globs = ImportedFrontmatter.globs(data.globs)
  const kind = ImportedFrontmatter.flag(data.alwaysApply) ? "always" : globs.length ? "glob" : "on-request"
  return { kind, content: body, base, ...(description ? { description } : {}), ...(kind === "glob" ? { globs } : {}) } as const
}

/** Windsurf rules: `trigger: always_on | glob | model_decision | manual`. */
export function windsurfRule(content: string, base: string) {
  const { data, body } = ImportedFrontmatter.parse(content)
  const description = ImportedFrontmatter.text(data.description)
  const globs = ImportedFrontmatter.globs(data.globs)
  const trigger = ImportedFrontmatter.text(data.trigger)
  const kind = trigger === "always_on" ? "always" : trigger === "glob" && globs.length ? "glob" : "on-request"
  return { kind, content: body, base, ...(description ? { description } : {}), ...(kind === "glob" ? { globs } : {}) } as const
}

/** GitHub Copilot `.instructions.md`: `applyTo` globs attach to matching files; `**` applies everywhere. */
export function copilotRule(content: string, base: string) {
  const { data, body } = ImportedFrontmatter.parse(content)
  const description = ImportedFrontmatter.text(data.description)
  const globs = ImportedFrontmatter.globs(data.applyTo)
  const everywhere = globs.some((glob) => glob === "**" || glob === "**/*" || glob === "*")
  const kind = everywhere ? "always" : globs.length ? "glob" : "on-request"
  return { kind, content: body, base, ...(description ? { description } : {}), ...(kind === "glob" ? { globs } : {}) } as const
}

function isClaudeFile(file: string) {
  const name = path.basename(file)
  return name === "CLAUDE.md" || name === "CLAUDE.local.md"
}

/** `@path` imports in Claude Code memory files, outside code spans and fenced blocks. */
export function references(content: string): string[] {
  const prose = content.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "")
  const found: string[] = []
  for (const match of prose.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[^\s@`'"()<>[\]{},;]+)/g)) {
    const reference = match[1].replace(/[.,:;!?]+$/, "")
    if (reference && !found.includes(reference)) found.push(reference)
  }
  return found
}

function resolveReference(reference: string, directory: string, home: string | undefined) {
  if (reference.startsWith("~/")) return home ? path.join(home, reference.slice(2)) : undefined
  return path.resolve(directory, reference)
}

function importAllowed(scope: ImportedSetup.Scope, target: string, roots: Roots) {
  const real = ImportedFiles.real(target)
  if (!real) return false
  const home = roots.home ? ImportedFiles.real(roots.home) : undefined
  if (scope === "user") return home !== undefined && ImportedFiles.within(home, real)
  if (ImportedFiles.within(ImportedFiles.real(roots.root) ?? roots.root, real)) return true
  return home !== undefined && ImportedFiles.within(path.join(home, ".claude"), real)
}

function digest(content: string) {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n").trim()).digest("hex")
}

/**
 * Tokens imported instructions may take: a tenth of the model's window, at most 16k, at least 500. A model with no
 * known window gets the most.
 */
export function budget(window: number) {
  if (!(window > 0)) return 16_000
  return Math.min(16_000, Math.max(500, Math.floor(window * 0.1)))
}

export interface Plan {
  readonly files: readonly Entry[]
  readonly listed: readonly Entry[]
  /** Always-on files moved to the list because they did not fit. */
  readonly demoted: ReadonlySet<string>
}

/**
 * Fills the budget with always-on files, project files first, and lists the rest by path for the model to read.
 * `used` is what the engine's own instruction files already take.
 */
export function plan(entries: readonly Entry[], tokens: number, used: number): Plan {
  let remaining = Math.max(0, tokens - used)
  const fits = new Set<string>()
  const always = entries.filter((entry) => entry.kind === "always")
  for (const entry of [...always.filter((item) => item.scope === "project"), ...always.filter((item) => item.scope === "user")]) {
    const size = Token.estimate(render([entry]))
    if (size > remaining) continue
    remaining -= size
    fits.add(entry.path)
  }
  const demoted = new Set(always.filter((entry) => !fits.has(entry.path)).map((entry) => entry.path))
  return {
    files: entries.filter((entry) => fits.has(entry.path)),
    listed: entries.filter((entry) => entry.kind !== "always" || demoted.has(entry.path)),
    demoted,
  }
}

const LABELS: Record<ImportedSetup.Tool, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "GitHub Copilot",
  vscode: "VS Code",
  windsurf: "Windsurf",
}

export function label(tool: ImportedSetup.Tool) {
  return LABELS[tool]
}

export function render(files: ReadonlyArray<Pick<Entry, "path" | "content">>) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content.trim()}`).join("\n\n")
}

/** At most this many listed rules are named in the request; the rest are counted. */
export function listLimit(tokens: number) {
  return Math.max(5, Math.floor(tokens / 60))
}

export function renderList(listed: ReadonlyArray<Pick<Entry, "path" | "tool" | "kind" | "description" | "globs">>, limit: number) {
  if (listed.length === 0) return undefined
  const shown = listed.slice(0, limit)
  const lines = shown.map((entry) => {
    const what =
      entry.kind === "always"
        ? `Applies to all work here${entry.description ? ` (${entry.description})` : ""}, but is too long to include`
        : (entry.description ?? "No description")
    const where = entry.globs?.length ? ` (for files matching ${entry.globs.join(", ")})` : ""
    return `- ${entry.path} [${label(entry.tool)}]: ${what}${where}`
  })
  const more = listed.length - shown.length
  return [
    "Project rules from other coding agents. Each applies only where it says. When one fits your task, read its file before you act:",
    ...lines,
    ...(more > 0 ? [`- ${more} more rules in the same folders.`] : []),
  ].join("\n")
}

/** Glob rules that apply to `file`, an absolute path. */
export function matching(entries: readonly Entry[], file: string) {
  return entries.filter((entry) => {
    if (entry.kind !== "glob" || !entry.globs?.length || !ImportedFiles.within(entry.base, file)) return false
    const relative = path.relative(entry.base, file).split(path.sep).join("/")
    return entry.globs.some((glob) => Glob.match(glob.includes("/") ? glob.replace(/^\.?\//, "") : `**/${glob}`, relative))
  })
}
