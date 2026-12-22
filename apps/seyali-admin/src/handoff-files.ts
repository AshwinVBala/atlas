import { createHash, randomBytes } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

export const DEFAULT_IGNORES: readonly string[] = [".DS_Store", "node_modules/", ".build/", "DerivedData/", "dist/", "build/", ".venv/", "__pycache__/"]
export const ALWAYS_SKIPPED = ".git"
const SHA256 = /^[0-9a-f]{64}$/
const MEMBER = /^[A-Za-z0-9_-]{1,80}$/

export const isSha256 = (value: string) => SHA256.test(value)

export function isSafeRelativePath(value: string) {
  if (!value || value.length > 4_096 || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false
  const parts = value.split("/")
  return parts.every((part) => part !== "" && part !== "." && part !== ".." && part !== ALWAYS_SKIPPED && Buffer.byteLength(part) <= 255)
}

export function underLink(paths: Iterable<{ path: string; kind: "file" | "symlink" }>) {
  const entries = [...paths]
  const links = new Set(entries.filter((entry) => entry.kind === "symlink").map((entry) => entry.path))
  if (!links.size) return []
  return entries.filter((entry) => {
    const parts = entry.path.split("/")
    return parts.slice(0, -1).some((_, index) => links.has(parts.slice(0, index + 1).join("/")))
  })
}

export function isSafeLink(relative: string, target: string) {
  if (!target || target.includes("\0") || path.posix.isAbsolute(target)) return false
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relative), target))
  return resolved !== ".." && !resolved.startsWith("../") && !resolved.split("/").includes(ALWAYS_SKIPPED)
}

type Rule = { negate: boolean; directoryOnly: boolean; regex: RegExp; base: string }

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function compileRule(pattern: string, base = ""): Rule | null {
  let line = pattern.replace(/\r$/, "")
  if (!line.trim() || line.startsWith("#")) return null
  line = line.replace(/(?<!\\)\s+$/, "")
  let negate = false
  if (line.startsWith("!")) {
    negate = true
    line = line.slice(1)
  } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
    line = line.slice(1)
  }
  const directoryOnly = line.endsWith("/")
  if (directoryOnly) line = line.slice(0, -1)
  const anchored = line.includes("/")
  if (line.startsWith("/")) line = line.slice(1)
  if (!line) return null
  let source = ""
  for (let index = 0; index < line.length; index++) {
    const char = line.charAt(index)
    if (char === "*") {
      const double = line.charAt(index + 1) === "*"
      const before = index === 0 || line.charAt(index - 1) === "/"
      const after = index + 2 === line.length || line.charAt(index + 2) === "/"
      if (double && before && after) {
        if (index + 2 === line.length) {
          source += ".*"
          index += 1
        } else {
          source += "(?:.*/)?"
          index += 2
        }
        continue
      }
      source += "[^/]*"
      while (line.charAt(index + 1) === "*") index += 1
      continue
    }
    if (char === "?") {
      source += "[^/]"
      continue
    }
    if (char === "[") {
      const end = line.indexOf("]", index + 2)
      if (end > index) {
        const body = line.slice(index + 1, end)
        const negated = body.startsWith("!") || body.startsWith("^")
        source += `[${negated ? "^" : ""}${(negated ? body.slice(1) : body).replace(/\\/g, "\\\\")}]`
        index = end
        continue
      }
    }
    if (char === "\\" && index + 1 < line.length) {
      index += 1
      source += escapeRegex(line.charAt(index))
      continue
    }
    source += escapeRegex(char)
  }
  return { negate, directoryOnly, regex: new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`), base }
}

export function ignoredBy(rules: readonly Rule[], relative: string, directory: boolean) {
  let ignored = false
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue
    const local = rule.base === "" ? relative : relative.startsWith(`${rule.base}/`) ? relative.slice(rule.base.length + 1) : null
    if (local === null || !rule.regex.test(local)) continue
    ignored = !rule.negate
  }
  return ignored
}

export function baseRules(git: boolean, extra: readonly string[]) {
  return [...(git ? [] : DEFAULT_IGNORES), ...extra].flatMap((pattern) => {
    const rule = compileRule(pattern)
    return rule ? [rule] : []
  })
}

export type Entry = { path: string; kind: "file" | "symlink"; sha256: string | null; size: number; mode: number; target: string | null }
export type Skipped = { path: string; reason: "too_large" | "unsafe_link" | "folder_limit" }

export async function hashFile(file: string) {
  const hash = createHash("sha256")
  await pipeline(createReadStream(file), hash)
  return hash.digest("hex")
}

export async function entryAt(root: string, relative: string, maxFileBytes: number, checkParents = false): Promise<Entry | Skipped | null> {
  const absolute = path.join(root, relative)
  if (checkParents) {
    const parent = await realpath(path.dirname(absolute)).catch(() => null)
    if (parent !== path.join(await realpath(root), path.dirname(relative))) return null
  }
  const info = await lstat(absolute).catch(() => null)
  if (!info) return null
  if (info.isSymbolicLink()) {
    const target = await readlink(absolute)
    if (!isSafeLink(relative, target)) return { path: relative, reason: "unsafe_link" }
    return { path: relative, kind: "symlink", sha256: null, size: 0, mode: 0o777, target }
  }
  if (!info.isFile()) return null
  if (info.size > maxFileBytes) return { path: relative, reason: "too_large" }
  return { path: relative, kind: "file", sha256: await hashFile(absolute), size: info.size, mode: info.mode & 0o777, target: null }
}

export const isEntry = (value: Entry | Skipped | null): value is Entry => value !== null && "kind" in value

export async function walk(root: string, options: { git: boolean; extra: readonly string[]; maxFileBytes: number }) {
  const entries = new Map<string, Entry>()
  const skipped: Skipped[] = []
  const visit = async (relativeDir: string, rules: readonly Rule[]) => {
    const absolute = path.join(root, relativeDir)
    let scoped = rules
    if (options.git) {
      const ignore = await readFile(path.join(absolute, ".gitignore"), "utf8").catch(() => null)
      if (ignore !== null)
        scoped = [...rules, ...ignore.split("\n").flatMap((line) => {
          const rule = compileRule(line, relativeDir)
          return rule ? [rule] : []
        })]
    }
    const children = await readdir(absolute, { withFileTypes: true }).catch(() => [])
    for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
      if (child.name === ALWAYS_SKIPPED) continue
      const relative = relativeDir ? `${relativeDir}/${child.name}` : child.name
      if (!isSafeRelativePath(relative)) continue
      const directory = child.isDirectory()
      if (ignoredBy(scoped, relative, directory)) continue
      if (directory) {
        await visit(relative, scoped)
        continue
      }
      const entry = await entryAt(root, relative, options.maxFileBytes)
      if (isEntry(entry)) entries.set(relative, entry)
      else if (entry) skipped.push(entry)
    }
  }
  await visit("", baseRules(options.git, options.extra))
  return { entries, skipped }
}

export async function privateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}

export function blobStore(root: string) {
  const blobs = path.join(root, "blobs")
  const uploads = path.join(root, "uploads")
  const memberDir = (memberId: string) => {
    if (!MEMBER.test(memberId)) throw new Error("Not a member id")
    return path.join(blobs, memberId)
  }
  const blobPath = (memberId: string, sha256: string) => {
    if (!isSha256(sha256)) throw new Error("Not a sha256")
    return path.join(memberDir(memberId), sha256.slice(0, 2), sha256)
  }
  const place = async (memberId: string, sha256: string, temporary: string) => {
    const destination = blobPath(memberId, sha256)
    await privateDir(path.dirname(destination))
    await rename(temporary, destination)
  }
  const exists = async (memberId: string, sha256: string) => (await lstat(blobPath(memberId, sha256)).catch(() => null))?.isFile() === true
  const temporaryFile = async () => {
    await privateDir(uploads)
    return path.join(uploads, `${randomBytes(12).toString("hex")}.part`)
  }
  return {
    root,
    blobPath,
    exists,
    async receive(memberId: string, sha256: string, body: Readable, expectedSize: number) {
      const temporary = await temporaryFile()
      const hash = createHash("sha256")
      let size = 0
      try {
        await pipeline(
          body,
          async function* (source: AsyncIterable<Buffer | string>) {
            for await (const chunk of source) {
              const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
              size += buffer.length
              if (size > expectedSize) throw new BlobRejected("size_mismatch", `The upload is larger than the ${expectedSize} bytes the checkpoint lists.`)
              hash.update(buffer)
              yield buffer
            }
          },
          createWriteStream(temporary, { mode: 0o600 }),
        )
        if (size !== expectedSize) throw new BlobRejected("size_mismatch", `The upload has ${size} bytes; the checkpoint lists ${expectedSize}.`)
        const digest = hash.digest("hex")
        if (digest !== sha256) throw new BlobRejected("hash_mismatch", "The upload's sha256 does not match its address.")
        await place(memberId, sha256, temporary)
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async storeFile(memberId: string, source: string) {
      const temporary = await temporaryFile()
      try {
        await copyFile(source, temporary)
        await chmod(temporary, 0o600)
        const sha256 = await hashFile(temporary)
        const size = (await lstat(temporary)).size
        if (!(await exists(memberId, sha256))) await place(memberId, sha256, temporary)
        return { sha256, size }
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async storeBytes(memberId: string, content: Buffer) {
      const sha256 = createHash("sha256").update(content).digest("hex")
      if (await exists(memberId, sha256)) return sha256
      const temporary = await temporaryFile()
      try {
        await writeFile(temporary, content, { mode: 0o600 })
        await place(memberId, sha256, temporary)
        return sha256
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async remove(memberId: string, sha256: string) {
      await rm(blobPath(memberId, sha256), { force: true })
    },
    async removeMember(memberId: string) {
      await rm(memberDir(memberId), { recursive: true, force: true })
    },
    async clearUploads(olderThan: number) {
      const names = await readdir(uploads).catch(() => [])
      for (const name of names) {
        const file = path.join(uploads, name)
        const info = await lstat(file).catch(() => null)
        if (info && info.mtimeMs < olderThan) await rm(file, { force: true })
      }
    },
  }
}
export type BlobStore = ReturnType<typeof blobStore>

export class BlobRejected extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export async function restore(root: string, entries: readonly Entry[], source: (sha256: string) => string) {
  const skipped: Skipped[] = []
  await privateDir(root)
  const nested = new Set(underLink(entries).map((entry) => entry.path))
  const ordered = [...entries.filter((entry) => entry.kind === "file"), ...entries.filter((entry) => entry.kind === "symlink")]
  for (const entry of ordered) {
    if (nested.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "unsafe_link" })
      continue
    }
    const destination = path.join(root, entry.path)
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
    if (entry.kind === "symlink") {
      if (!entry.target || !isSafeLink(entry.path, entry.target)) {
        skipped.push({ path: entry.path, reason: "unsafe_link" })
        continue
      }
      await symlink(entry.target, destination)
      continue
    }
    if (!entry.sha256) continue
    await copyFile(source(entry.sha256), destination)
    await chmod(destination, (entry.mode & 0o777) | 0o600)
  }
  return skipped
}
