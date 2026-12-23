export * as ImportedMcp from "./mcp.js"

import { createHash } from "node:crypto"
import path from "node:path"
import type { ImportedSetup } from "@opencode/schema/imported-setup"
import { isRecord } from "@opencode/util/record"
import { parse } from "jsonc-parser"
import { ImportedFiles } from "./files.js"

export interface Roots {
  readonly root: string
  readonly home?: string
  readonly codexHome?: string
  readonly project: boolean
  readonly global: boolean
  readonly claude: boolean
  readonly env: Readonly<Record<string, string | undefined>>
}

/** A server as the engine runs it. Values hold expanded variables, so they never leave memory. */
export type Runnable =
  | {
      readonly type: "local"
      readonly command: readonly string[]
      readonly environment: Readonly<Record<string, string>>
      readonly cwd?: string
    }
  | { readonly type: "remote"; readonly url: string; readonly headers: Readonly<Record<string, string>> }

export interface Found {
  readonly name: string
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly path: string
  readonly transport: "local" | "remote"
  /** The command or address as written, with likely secrets replaced by `[hidden]`. */
  readonly summary: string
  /** Names of variables and of environment and header entries. Never their values. */
  readonly variables: readonly string[]
  /** Changes when the program, its arguments or address change, so an earlier yes no longer applies. */
  readonly fingerprint: string
  readonly runnable?: Runnable
  /** Why it cannot run here, when it cannot. */
  readonly problem?: string
}

interface Raw {
  readonly name: string
  readonly value: Readonly<Record<string, unknown>>
}

interface Source {
  readonly tool: ImportedSetup.Tool
  readonly scope: ImportedSetup.Scope
  readonly path: string
  readonly servers: () => readonly Raw[]
}

/** Servers from every source, highest precedence first: project before user, Claude Code first within each. */
export function discover(roots: Roots): Found[] {
  const found: Found[] = []
  for (const source of sources(roots)) {
    for (const raw of source.servers()) found.push(normalize(source, raw, roots))
  }
  return found
}

function sources(roots: Roots): Source[] {
  const list: Source[] = []
  const claudeJson = roots.home ? path.join(roots.home, ".claude.json") : undefined
  const codex = roots.codexHome ?? (roots.home ? path.join(roots.home, ".codex") : undefined)
  if (roots.project) {
    if (roots.claude && claudeJson)
      list.push({ tool: "claude-code", scope: "project", path: claudeJson, servers: () => claudeLocal(claudeJson, roots.root) })
    if (roots.claude) list.push(jsonSource("claude-code", "project", path.join(roots.root, ".mcp.json"), "mcpServers"))
    list.push(jsonSource("cursor", "project", path.join(roots.root, ".cursor", "mcp.json"), "mcpServers"))
    list.push(jsonSource("vscode", "project", path.join(roots.root, ".vscode", "mcp.json"), "servers"))
    list.push(tomlSource("project", path.join(roots.root, ".codex", "config.toml")))
  }
  if (roots.global && roots.home) {
    if (roots.claude && claudeJson) list.push(jsonSource("claude-code", "user", claudeJson, "mcpServers"))
    list.push(jsonSource("cursor", "user", path.join(roots.home, ".cursor", "mcp.json"), "mcpServers"))
    if (codex) list.push(tomlSource("user", path.join(codex, "config.toml")))
  }
  return list
}

function readJson(file: string): unknown {
  const text = ImportedFiles.readText(file)
  if (text === undefined) return undefined
  return parse(text, [], { allowTrailingComma: true })
}

function entries(value: unknown): Raw[] {
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([name, server]) => (isRecord(server) ? [{ name, value: server }] : []))
}

function jsonSource(tool: ImportedSetup.Tool, scope: ImportedSetup.Scope, file: string, key: string): Source {
  return {
    tool,
    scope,
    path: file,
    servers: () => {
      const parsed = readJson(file)
      return isRecord(parsed) ? entries(parsed[key]) : []
    },
  }
}

/** Claude Code keeps servers added with `claude mcp add` (local scope) under `projects[<folder>]` in ~/.claude.json. */
function claudeLocal(file: string, root: string): Raw[] {
  const parsed = readJson(file)
  if (!isRecord(parsed) || !isRecord(parsed.projects)) return []
  const project = parsed.projects[root] ?? parsed.projects[ImportedFiles.real(root) ?? root]
  return isRecord(project) ? entries(project.mcpServers) : []
}

function tomlSource(scope: ImportedSetup.Scope, file: string): Source {
  return { tool: "codex", scope, path: file, servers: () => codexServers(file) }
}

/** Codex `[mcp_servers.<name>]` tables. TOML parsing needs the Bun runtime the engine ships in. */
function codexServers(file: string): Raw[] {
  const text = ImportedFiles.readText(file)
  if (text === undefined) return []
  if (typeof Bun === "undefined") return []
  try {
    const parsed: unknown = Bun.TOML.parse(text)
    return isRecord(parsed) ? entries(parsed.mcp_servers) : []
  } catch {
    return []
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item] : typeof item === "number" ? [String(item)] : [])) : []
}

function record(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      typeof item === "string" ? [[key, item]] : typeof item === "number" || typeof item === "boolean" ? [[key, String(item)]] : [],
    ),
  )
}

interface Expansion {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home?: string
  readonly root: string
  readonly missing: Set<string>
  readonly unsupported: Set<string>
  readonly names: Set<string>
}

/**
 * Expands the variables each agent supports: Claude Code `${VAR}` and `${VAR:-default}`; Cursor and VS Code
 * `${env:VAR}`, `${userHome}`, `${workspaceFolder}` and `${workspaceFolderBasename}`. VS Code `${input:...}` asks the
 * person for a value when the server starts, which Seyali cannot do, so the server cannot run.
 */
export function expand(text: string, tool: ImportedSetup.Tool, context: Expansion) {
  return text.replace(/\$\{([^}]+)\}/g, (match, inner: string) => {
    if (tool === "claude-code") {
      const [name, fallback] = splitDefault(inner)
      context.names.add(name)
      const value = context.env[name]
      if (value !== undefined && value !== "") return value
      if (fallback !== undefined) return fallback
      context.missing.add(name)
      return match
    }
    if (inner.startsWith("env:")) {
      const name = inner.slice(4)
      context.names.add(name)
      const value = context.env[name]
      if (value === undefined) context.missing.add(name)
      return value ?? ""
    }
    if (inner === "userHome" && context.home) return context.home
    if (inner === "workspaceFolder") return context.root
    if (inner === "workspaceFolderBasename") return path.basename(context.root)
    if (inner === "pathSeparator" || inner === "/") return path.sep
    if (inner.startsWith("input:")) context.unsupported.add(match)
    return match
  })
}

function splitDefault(inner: string): [string, string | undefined] {
  const index = inner.indexOf(":-")
  return index === -1 ? [inner, undefined] : [inner.slice(0, index), inner.slice(index + 2)]
}

function normalize(source: Source, raw: Raw, roots: Roots): Found {
  const value = raw.value
  const context: Expansion = { env: roots.env, home: roots.home, root: roots.root, missing: new Set(), unsupported: new Set(), names: new Set() }
  const x = (text: string) => expand(text, source.tool, context)
  const base = { name: raw.name, tool: source.tool, scope: source.scope, path: source.path }
  const type = typeof value.type === "string" ? value.type.toLowerCase() : undefined
  const url = typeof value.url === "string" ? value.url : typeof value.serverUrl === "string" ? value.serverUrl : undefined
  const disabled =
    value.disabled === true || value.enabled === false ? `Turned off in ${source.path}.` : undefined

  if (typeof value.command === "string" && type !== "http" && type !== "sse") {
    const args = strings(value.args)
    const fromFile = dotenv(value.envFile, x, roots.root)
    const written = record(value.env)
    const environment = { ...fromFile, ...written }
    // Values can change what a program does (NODE_OPTIONS, PATH), so they count, except ones that look secret.
    const declared = Object.entries({ ...Object.fromEntries(Object.keys(fromFile).map((key) => [key, "[file]"])), ...written })
      .map(([key, item]) => [key, SECRET_NAME.test(key) ? "[hidden]" : redact([item])])
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const name of strings(value.env_vars)) {
      context.names.add(name)
      const forwarded = roots.env[name]
      if (forwarded === undefined) context.missing.add(name)
      else environment[name] = forwarded
    }
    const expanded = Object.fromEntries(Object.entries(environment).map(([key, item]) => [key, x(item)]))
    const command = [x(value.command), ...args.map(x)]
    const cwd = typeof value.cwd === "string" ? x(value.cwd) : undefined
    const summary = redact([value.command, ...args])
    const variables = [...new Set([...context.names, ...Object.keys(environment)])].toSorted()
    return {
      ...base,
      transport: "local",
      summary,
      variables,
      fingerprint: fingerprint({ type: "local", summary, cwd: value.cwd, env: declared, forwarded: strings(value.env_vars).toSorted() }),
      runnable: { type: "local", command, environment: expanded, ...(cwd ? { cwd } : {}) },
      ...problem(disabled, context),
    }
  }

  if (url) {
    const headers: Record<string, string> = Object.fromEntries(
      Object.entries({ ...record(value.headers), ...record(value.http_headers) }).map(([key, item]) => [key, x(item)]),
    )
    for (const [header, name] of Object.entries(record(value.env_http_headers))) {
      context.names.add(name)
      const forwarded = roots.env[name]
      if (forwarded === undefined) context.missing.add(name)
      else headers[header] = forwarded
    }
    if (typeof value.bearer_token_env_var === "string") {
      const name = value.bearer_token_env_var
      context.names.add(name)
      const token = roots.env[name]
      if (token === undefined) context.missing.add(name)
      else headers.Authorization = `Bearer ${token}`
    }
    const expanded = x(url)
    const summary = redact([url])
    const variables = [...new Set([...context.names, ...Object.keys(headers)])].toSorted()
    const sse = type === "sse" || /\/sse\/?$/.test(new URL(expanded, "http://localhost").pathname)
    return {
      ...base,
      transport: "remote",
      summary,
      variables,
      fingerprint: fingerprint({ type: "remote", summary, headers: Object.keys(headers).toSorted() }),
      runnable: { type: "remote", url: expanded, headers },
      ...problem(
        disabled ??
          (URL.canParse(expanded) ? undefined : "Its address is not a valid URL.") ??
          (sse ? "It uses the older SSE connection, which Seyali does not support. Ask its maker for the streamable HTTP address." : undefined),
        context,
      ),
    }
  }

  return {
    ...base,
    transport: "local",
    summary: "",
    variables: [],
    fingerprint: fingerprint({ type: "unknown" }),
    problem: "It has neither a command to run nor an address.",
  }
}

function problem(reason: string | undefined, context: Expansion) {
  if (reason) return { problem: reason }
  if (context.unsupported.size)
    return { problem: `It asks for a value when it starts (${[...context.unsupported].join(", ")}), which Seyali cannot ask for yet.` }
  if (context.missing.size) {
    const names = [...context.missing].toSorted()
    return {
      problem: `It needs ${names.join(", ")}, which ${names.length === 1 ? "is" : "are"} not set where Seyali runs. Put the value in the server's own settings file instead.`,
    }
  }
  return {}
}

/** `KEY=value` lines from an `envFile`, read where they are and kept in memory only. */
function dotenv(file: unknown, x: (text: string) => string, root: string): Record<string, string> {
  if (typeof file !== "string") return {}
  const text = ImportedFiles.readText(path.resolve(root, x(file)))
  if (text === undefined) return {}
  const values: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const pair = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!pair) continue
    values[pair[1]] = pair[2].replace(/^(["'])(.*)\1$/, "$2")
  }
  return values
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)
}

const SECRET_NAME = /(token|secret|password|passwd|pwd|api[-_]?key|apikey|auth|credential|bearer|private[-_]?key|access[-_]?key|session)/i
const SECRET_VALUE =
  /^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[abprs]-[\w-]{10,}|sk-[\w-]{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*|[A-Za-z0-9+/_-]{40,}={0,2})$/

/**
 * The command line or address for display, with credentials replaced: passwords in URLs, secret-looking query
 * parameters and `--token value` style flags, and values shaped like known API keys.
 */
export function redact(parts: readonly string[]) {
  const out: string[] = []
  let hideNext = false
  for (const part of parts) {
    if (hideNext) {
      hideNext = false
      if (!part.startsWith("-")) {
        out.push("[hidden]")
        continue
      }
    }
    const flag = part.match(/^(--?[\w.-]+)=(.*)$/)
    if (flag && SECRET_NAME.test(flag[1])) {
      out.push(`${flag[1]}=[hidden]`)
      continue
    }
    if (/^--?[\w.-]+$/.test(part) && SECRET_NAME.test(part)) {
      out.push(part)
      hideNext = true
      continue
    }
    const assignment = part.match(/^([A-Za-z_][\w]*)=(.*)$/)
    if (assignment && SECRET_NAME.test(assignment[1])) {
      out.push(`${assignment[1]}=[hidden]`)
      continue
    }
    out.push(redactValue(part))
  }
  return out.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ")
}

function redactValue(value: string) {
  if (SECRET_VALUE.test(value) && !value.includes("/")) return "[hidden]"
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || !URL.canParse(value)) {
    return value.replace(/(?<=[=:])((?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-)[\w-]{10,})/g, "[hidden]")
  }
  const url = new URL(value)
  if (url.password) url.password = "hidden"
  for (const key of [...url.searchParams.keys()])
    if (SECRET_NAME.test(key) || /^(?:key|sig|signature|code)$/i.test(key)) url.searchParams.set(key, "hidden")
  return url.href.replace(/:hidden@/g, ":[hidden]@").replace(/=hidden(?=&|$|#)/g, "=[hidden]")
}

/** A name the engine accepts for an MCP server: letters, digits, `_` and `-`. */
export function engineName(name: string) {
  const cleaned = name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return cleaned || "server"
}

export function id(found: Pick<Found, "tool" | "path" | "name">) {
  return createHash("sha256").update(`${found.tool}\u0000${found.path}\u0000${found.name}`).digest("hex").slice(0, 16)
}
