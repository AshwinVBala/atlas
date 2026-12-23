export * as ImportedCommands from "./commands.js"

import path from "node:path"
import type { ImportedSetup } from "@opencode/schema/imported-setup"
import { Command } from "../command.js"
import { ImportedFiles } from "./files.js"
import { ImportedFrontmatter } from "./frontmatter.js"

export interface Found {
  readonly name: string
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly path: string
  readonly description?: string
  readonly template: string
}

export interface Roots {
  readonly root: string
  readonly home?: string
  readonly codexHome?: string
  /** Claude Code folders (`~/.claude` and each project `.claude`), lowest precedence first. */
  readonly claude: readonly string[]
  readonly project: boolean
  readonly global: boolean
}

export interface Result {
  readonly commands: readonly Found[]
  readonly duplicates: ReadonlyArray<Found & { readonly reason: string }>
}

/**
 * Slash commands and prompt files other agents read, as engine commands named after the file. When two share a
 * name, the project's wins over the user's, and Claude Code's over the others in the same scope.
 */
export function discover(roots: Roots): Result {
  const ordered: Found[] = []
  if (roots.global && roots.home) {
    const codex = roots.codexHome ?? path.join(roots.home, ".codex")
    ordered.push(...ImportedFiles.list(path.join(codex, "prompts"), /\.md$/, 0).map((file) => codexPrompt(file)))
    ordered.push(...ImportedFiles.list(path.join(roots.home, ".cursor", "commands"), /\.md$/).map((file) => cursorCommand(file, "user")))
  }
  if (roots.project) {
    ordered.push(...ImportedFiles.list(path.join(roots.root, ".github", "prompts"), /\.prompt\.md$/).map((file) => copilotPrompt(file, roots.root)))
    ordered.push(...ImportedFiles.list(path.join(roots.root, ".cursor", "commands"), /\.md$/).map((file) => cursorCommand(file, "project")))
  }
  for (const directory of roots.claude) {
    const scope = roots.home && directory === path.join(roots.home, ".claude") ? "user" : "project"
    if (scope === "user" ? !roots.global : !roots.project) continue
    ordered.push(...ImportedFiles.list(path.join(directory, "commands"), /\.md$/).map((file) => claudeCommand(file, scope)))
  }
  const byName = new Map<string, Found>()
  const duplicates: Array<Found & { reason: string }> = []
  const rank = (found: Found) => (found.scope === "project" ? 2 : 0) + (found.tool === "claude-code" ? 1 : 0)
  for (const found of ordered.filter((item) => item.template.trim())) {
    const current = byName.get(found.name)
    if (current && rank(current) > rank(found)) {
      duplicates.push({ ...found, reason: `The ${current.scope} command with the same name is used.` })
      continue
    }
    if (current) duplicates.push({ ...current, reason: `The ${found.scope} command with the same name is used.` })
    byName.set(found.name, found)
  }
  return { commands: Array.from(byName.values()), duplicates }
}

function read(file: string) {
  return ImportedFrontmatter.parse(ImportedFiles.readText(file) ?? "")
}

function nameOf(file: string, suffix: RegExp) {
  return path.basename(file).replace(suffix, "").replace(/[^A-Za-z0-9_.:-]+/g, "-")
}

/**
 * Claude Code `.claude/commands`. `!`command`` lines ran a shell command before the prompt in Claude Code, and only
 * when its `allowed-tools` allowed it. Here they become an instruction to run the command, so it goes through the
 * agent's normal approvals instead of running unasked.
 */
function claudeCommand(file: string, scope: ImportedSetup.Scope): Found {
  const { data, body } = read(file)
  const description = ImportedFrontmatter.text(data.description)
  const commands = Array.from(body.matchAll(/!`([^`]+)`/g), (match) => match[1])
  const text = body.replace(/!`([^`]+)`/g, "`$1`").trim()
  const template = commands.length
    ? `${text}\n\nBefore you start, run ${commands.map((command) => `\`${command}\``).join(", ")} and use the output.`
    : text
  return { name: nameOf(file, /\.md$/), tool: "claude-code", scope, path: file, template, ...(description ? { description } : {}) }
}

/** Codex prompts: `$1`-`$9`, `$ARGUMENTS`, `$$`, and named `$NAME` placeholders filled from `NAME=value` arguments. */
function codexPrompt(file: string): Found {
  const { data, body } = read(file)
  const description = ImportedFrontmatter.text(data.description)
  return { name: nameOf(file, /\.md$/), tool: "codex", scope: "user", path: file, template: body.trim(), ...(description ? { description } : {}) }
}

function cursorCommand(file: string, scope: ImportedSetup.Scope): Found {
  const { data, body } = read(file)
  const description = ImportedFrontmatter.text(data.description) ?? firstLine(body)
  return { name: nameOf(file, /\.md$/), tool: "cursor", scope, path: file, template: body.trim(), ...(description ? { description } : {}) }
}

/** Copilot prompt files: every `${input:name}` takes the text typed after the command. */
function copilotPrompt(file: string, root: string): Found {
  const { data, body } = read(file)
  const description = ImportedFrontmatter.text(data.description)
  const template = body
    .replace(/\$\{input:[^}]*\}/g, "$ARGUMENTS")
    .replace(/\$\{workspaceFolder\}/g, root)
    .replace(/\$\{workspaceFolderBasename\}/g, path.basename(root))
    .trim()
  return { name: nameOf(file, /\.prompt\.md$/), tool: "copilot", scope: "project", path: file, template, ...(description ? { description } : {}) }
}

function firstLine(body: string) {
  const line = body.split("\n").find((item) => item.trim())
  return line ? line.replace(/^#+\s*/, "").trim().slice(0, 120) : undefined
}

/**
 * The prompt a command sends for `input`. `$ARGUMENTS` is the whole input, `$1`... are words, and the highest
 * numbered one takes the rest. For Codex prompts, `NAME=value` words fill `$NAME`. Input with no placeholder to
 * fill is added after the prompt. Nothing runs a shell command.
 */
export function evaluate(found: Pick<Found, "tool" | "template">, input: string) {
  let template = found.template
  let rest = input
  if (found.tool === "codex") {
    const named = new Map<string, string>()
    const remaining = input.replace(/(^|\s)([A-Z][A-Z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))/g, (_match, space: string, name: string, double?: string, single?: string, bare?: string) => {
      named.set(name, double ?? single ?? bare ?? "")
      return space
    })
    template = template.replace(/\$\$|\$([A-Z][A-Z0-9_]*)\b/g, (match, name: string | undefined) =>
      match === "$$" ? "\u0000" : name !== "ARGUMENTS" && named.has(name ?? "") ? (named.get(name ?? "") ?? "") : match,
    )
    rest = named.size ? remaining.trim().replace(/\s+/g, " ") : input
  }
  const args = Command.parseArguments(rest)
  const placeholders = template.match(/\$([1-9]\d*)/g) ?? []
  const last = Math.max(0, ...placeholders.map((item) => Number(item.slice(1))))
  const filled = template.replace(/\$(?:ARGUMENTS|([1-9]\d*))/g, (match, index: string | undefined) => {
    if (match === "$ARGUMENTS") return rest
    const position = Number(index)
    if (position - 1 >= args.length) return ""
    if (position === last) return args.slice(position - 1).join(" ")
    return args[position - 1] ?? ""
  })
  const text = placeholders.length === 0 && !template.includes("$ARGUMENTS") && rest.trim() ? `${filled}\n\n${rest}` : filled
  return text.replaceAll("\u0000", "$").trim()
}
