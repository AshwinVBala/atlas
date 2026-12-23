export * as ImportedFrontmatter from "./frontmatter.js"

import { ConfigMarkdown } from "../config/markdown.js"

export interface Parsed {
  readonly data: Readonly<Record<string, unknown>>
  readonly body: string
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/**
 * Frontmatter as YAML, or line by line when it is not valid YAML. Cursor writes `globs: *.ts,*.tsx` unquoted, which
 * YAML reads as an alias and rejects, so the fallback reads `key: value` pairs as plain strings.
 */
export function parse(content: string): Parsed {
  const match = content.match(FENCE)
  if (!match) return { data: {}, body: content }
  const yaml = ConfigMarkdown.parseOption(content)
  if (yaml && typeof yaml.data === "object" && yaml.data !== null) return { data: yaml.data, body: yaml.content }
  const data: Record<string, unknown> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const entry = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (!entry) continue
    data[entry[1]] = scalar(entry[2].trim())
  }
  return { data, body: content.slice(match[0].length) }
}

function scalar(value: string): unknown {
  if (value === "") return undefined
  if (value === "true") return true
  if (value === "false") return false
  if (/^\[.*\]$/.test(value))
    return value
      .slice(1, -1)
      .split(",")
      .map((item) => unquote(item.trim()))
      .filter(Boolean)
  return unquote(value)
}

function unquote(value: string) {
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function flag(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true")
}

/** A glob list written as a YAML list or a comma-separated string. */
export function globs(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []
  return items.flatMap((item) => (typeof item === "string" && item.trim() ? [unquote(item.trim())] : []))
}
