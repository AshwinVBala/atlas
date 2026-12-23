export * as ImportedFiles from "./files.js"

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"

/** Instruction and config files larger than this are not guidance and are skipped. */
export const MAX_BYTES = 512 * 1024

export function real(file: string) {
  try {
    return realpathSync(file)
  } catch {
    return undefined
  }
}

export function isFile(file: string) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** The file's text, or undefined when it is missing, not a regular file, too large or not UTF-8 text. */
export function readText(file: string) {
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > MAX_BYTES) return undefined
    const bytes = readFileSync(file)
    if (bytes.includes(0)) return undefined
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** Files under `directory` whose names match `pattern`, depth first and sorted, skipping hidden folders. */
export function list(directory: string, pattern: RegExp, depth = 4): string[] {
  if (depth < 0) return []
  let names: string[]
  try {
    names = readdirSync(directory).toSorted()
  } catch {
    return []
  }
  return names.flatMap((name) => {
    const file = path.join(directory, name)
    let info
    try {
      info = statSync(file)
    } catch {
      return []
    }
    if (info.isDirectory()) return name.startsWith(".") ? [] : list(file, pattern, depth - 1)
    return info.isFile() && pattern.test(name) ? [file] : []
  })
}

/** `start` and each parent up to `stop`, inclusive, nearest first. Only `start` when `stop` does not hold it. */
export function ancestors(start: string, stop: string) {
  if (!within(stop, start)) return [start]
  const dirs: string[] = []
  let current = start
  while (true) {
    dirs.push(current)
    if (current === stop) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

export function within(directory: string, file: string) {
  const relative = path.relative(directory, file)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
