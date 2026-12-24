export * as JournalService from "./index.js"

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Journal } from "@opencode/schema/journal"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { Clock, Context, Effect, Layer, PubSub, Schema, Semaphore, Stream } from "effect"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { Instructions } from "../instructions/index.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { JournalFormat } from "./format.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Journal.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `No journal entry has the ID ${this.id}`
  }
}

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("Journal.UnavailableError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface Filter {
  /** ISO 8601: only entries written after it. */
  readonly since?: string
  readonly type?: Journal.Type
  readonly session?: string
  readonly limit?: number
}

export type WriteResult =
  | { readonly status: "written"; readonly entry: Journal.Entry }
  | { readonly status: "merged"; readonly entry: Journal.Entry }

export interface Interface {
  /** The project folder the journal lives in, or undefined where there is no journal (home folder, remote machine). */
  readonly root: string | undefined
  readonly settings: () => Effect.Effect<Journal.Settings>
  /** Saves the person's choice for this project and updates `.git/info/exclude` to match. */
  readonly configure: (patch: Journal.SettingsPatch) => Effect.Effect<Journal.Settings, UnavailableError>
  /** True when the agent may write entries and read the digest here. */
  readonly available: () => Effect.Effect<boolean>
  /** Newest first. */
  readonly list: (filter?: Filter) => Effect.Effect<ReadonlyArray<Journal.Entry>>
  readonly search: (query: string, filter?: Filter) => Effect.Effect<ReadonlyArray<Journal.Entry>>
  readonly update: (id: string, patch: Journal.Update) => Effect.Effect<Journal.Entry, NotFoundError | UnavailableError>
  /** Appends an entry, or merges it into a recent entry that says nearly the same. Text is scrubbed of secrets. */
  readonly write: (draft: JournalFormat.Draft) => Effect.Effect<WriteResult, UnavailableError>
  /** The journal's instructions for a request: when to write, and a digest sized to the model's window. */
  readonly instructions: (limit?: { readonly context?: number; readonly input?: number }) => Effect.Effect<Instructions.List>
  /** Emits when the settings change, so the tools re-register. */
  readonly changes: Stream.Stream<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Journal") {}

const key = Instructions.Key.make("seyali/journal")

const Value = Schema.Struct({ digest: Schema.optional(Schema.String) })
type Value = typeof Value.Type

const render = (value: Value) => [JournalFormat.GUIDANCE, ...(value.digest ? [value.digest] : [])].join("\n\n")

/** Where the person's per-project choice is kept: the engine's state folder, never the project. */
export function settingsFile(state: string, root: string) {
  return path.join(state, "journal", `${createHash("sha256").update(root).digest("hex").slice(0, 24)}.json`)
}

function readChoice(file: string): Journal.SettingsPatch {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!isRecord(parsed)) return {}
    return {
      ...(typeof parsed.enabled === "boolean" ? { enabled: parsed.enabled } : {}),
      ...(typeof parsed.git === "boolean" ? { git: parsed.git } : {}),
    }
  } catch {
    return {}
  }
}

function writeAtomic(file: string, text: string, mode = 0o644) {
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, text, { mode })
  renameSync(temporary, file)
}

/**
 * `.git/info/exclude` for the repository whose work tree is `root`: `.git` may be a folder, or a file pointing at a
 * worktree's git folder, whose `commondir` holds the shared `info/exclude`. Undefined outside a git work tree.
 */
export function excludeFile(root: string) {
  const dotGit = path.join(root, ".git")
  try {
    const stat = statSync(dotGit)
    if (stat.isDirectory()) return path.join(dotGit, "info", "exclude")
    const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/m)?.[1]
    if (!pointer) return
    const gitDir = path.resolve(root, pointer)
    const common = existsSync(path.join(gitDir, "commondir"))
      ? path.resolve(gitDir, readFileSync(path.join(gitDir, "commondir"), "utf8").trim())
      : gitDir
    return path.join(common, "info", "exclude")
  } catch {
    return
  }
}

/** Adds or removes the journal's line in `.git/info/exclude`. Does nothing outside a git work tree. */
export function applyExclude(root: string, git: boolean) {
  const file = excludeFile(root)
  if (!file) return
  const current = existsSync(file) ? readFileSync(file, "utf8") : ""
  const next = git ? JournalFormat.withoutExclude(current) : JournalFormat.withExclude(current)
  if (next !== current) writeAtomic(file, next)
}

/** A folder that can hold a journal: an existing project folder, not the home folder or the file system's root. */
export function eligible(root: string, home: string) {
  const resolved = path.resolve(root)
  return resolved !== path.parse(resolved).root && resolved !== path.resolve(home) && existsSync(resolved)
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const global = yield* Global.Service
    const config = yield* Config.Service
    const changes = yield* PubSub.unbounded<void>()
    const lock = yield* Semaphore.make(1)
    const root =
      environment.local && eligible(location.project.directory, global.home || os.homedir())
        ? location.project.directory
        : undefined
    const choiceFile = root ? settingsFile(global.state, root) : undefined
    const cache = new Map<string, { mtime: number; size: number; entries: Journal.Entry[] }>()
    const excluded = { done: false }

    const settings = Effect.fn("Journal.settings")(function* () {
      const entries = yield* config.entries()
      const configured = Config.latest(entries, "journal")
      const choice = choiceFile ? readChoice(choiceFile) : {}
      const statements = ManagedPolicy.statements(entries)
      const blocked =
        ManagedPolicy.toolPolicy(statements, { action: "journal", resources: ["*"] })?.effect === "deny" ||
        ManagedPolicy.decision(statements, "tool.use", "journal") === "deny"
      // The marker travels with the folder, so a cloud copy of it keeps the journal off too.
      const marked = root !== undefined && existsSync(path.join(root, JournalFormat.OFF_MARKER))
      const enabled = choice.enabled ?? (marked ? false : (configured?.enabled ?? true))
      return {
        enabled: !blocked && root !== undefined && enabled,
        git: choice.git ?? configured?.git ?? false,
        blocked,
      } satisfies Journal.Settings
    })

    const files = () => {
      if (!root) return []
      const directory = path.join(root, JournalFormat.DIRECTORY)
      try {
        return readdirSync(directory)
          .filter((name) => /^\d{4}-\d{2}\.md$/.test(name))
          .sort()
          .map((name) => `${JournalFormat.DIRECTORY}/${name}`)
      } catch {
        return []
      }
    }

    const readMonth = (file: string): Journal.Entry[] => {
      if (!root) return []
      const absolute = path.join(root, file)
      try {
        const stat = statSync(absolute)
        const cached = cache.get(file)
        if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.entries
        const entries = JournalFormat.parseFile(readFileSync(absolute, "utf8"), file)
        cache.set(file, { mtime: stat.mtimeMs, size: stat.size, entries })
        return entries
      } catch {
        return []
      }
    }

    const all = () => files().flatMap(readMonth)

    const filtered = (entries: ReadonlyArray<Journal.Entry>, filter: Filter = {}) => {
      const since = filter.since ? Date.parse(filter.since) : undefined
      const matched = entries.filter(
        (entry) =>
          (since === undefined || Number.isNaN(since) || Date.parse(entry.time) > since) &&
          (!filter.type || entry.type === filter.type) &&
          (!filter.session || entry.session === filter.session),
      )
      return filter.limit && filter.limit > 0 ? matched.slice(0, filter.limit) : matched
    }

    const list = Effect.fn("Journal.list")(function* (filter?: Filter) {
      return filtered(all().toSorted(JournalFormat.byTime).toReversed(), filter)
    })

    const search = Effect.fn("Journal.search")(function* (query: string, filter?: Filter) {
      return filtered(JournalFormat.search(all(), query), filter)
    })

    /** Rewrites one month's file with `entries`, keeping anything above the first entry that the person wrote. */
    const save = (file: string, entries: ReadonlyArray<Journal.Entry>) => {
      if (!root) return
      const absolute = path.join(root, file)
      const monthKey = path.basename(file, ".md")
      const existing = existsSync(absolute) ? readFileSync(absolute, "utf8") : ""
      const first = existing.search(/^<!-- journal /m)
      const preamble = existing && first > 0 ? existing.slice(0, first).trimEnd() + "\n" : JournalFormat.header(monthKey)
      const body = entries.toSorted(JournalFormat.byTime).map(JournalFormat.renderEntry)
      writeAtomic(absolute, [preamble, ...body].join("\n"))
      cache.delete(file)
    }

    const ensureExcluded = (git: boolean) => {
      if (!root || excluded.done) return
      applyExclude(root, git)
      excluded.done = true
    }

    const configure = Effect.fn("Journal.configure")(function* (patch: Journal.SettingsPatch) {
      if (!root || !choiceFile)
        return yield* new UnavailableError({ reason: "This folder has no journal. Open a project folder to use one." })
      const next = { ...readChoice(choiceFile), ...patch }
      const git = patch.git ?? (yield* settings()).git
      yield* lock.withPermits(1)(
        Effect.sync(() => {
          writeAtomic(choiceFile, JSON.stringify({ version: 1, ...next }, null, 2), 0o600)
          // Exclude first, so the marker below never shows up as a new file in git.
          applyExclude(root, git)
          excluded.done = true
          const marker = path.join(root, JournalFormat.OFF_MARKER)
          if (patch.enabled === false) writeAtomic(marker, JournalFormat.OFF_TEXT)
          if (patch.enabled === true) rmSync(marker, { force: true })
        }),
      )
      yield* PubSub.publish(changes, undefined)
      return yield* settings()
    })

    const available = Effect.fn("Journal.available")(function* () {
      return (yield* settings()).enabled
    })

    const write = Effect.fn("Journal.write")(function* (draft: JournalFormat.Draft) {
      const current = yield* settings()
      if (!root || !current.enabled)
        return yield* new UnavailableError({
          reason: current.blocked ? "Your organization turned the journal off." : "The journal is off for this project.",
        })
      const now = new Date(yield* Clock.currentTimeMillis)
      const clean: JournalFormat.Draft = {
        type: draft.type,
        title: JournalFormat.scrub(draft.title).slice(0, 200),
        body: JournalFormat.scrub(draft.body).slice(0, 4_000),
        refs: (draft.refs ?? []).map(JournalFormat.scrub).slice(0, 20),
        ...(draft.session ? { session: draft.session } : {}),
        ...(draft.proof
          ? {
              proof: {
                ...draft.proof,
                command: JournalFormat.scrubCommand(draft.proof.command).slice(0, 500),
                excerpt: JournalFormat.scrub(draft.proof.excerpt).slice(0, 600),
              },
            }
          : {}),
      }
      return yield* lock.withPermits(1)(
        Effect.sync((): WriteResult => {
          ensureExcluded(current.git)
          const file = JournalFormat.fileFor(now)
          const month = readMonth(file)
          // Near-duplicates are looked for among the latest entries of this month and the one before.
          const recent = [...files().filter((name) => name < file).slice(-1).flatMap(readMonth), ...month]
            .toSorted(JournalFormat.byTime)
            .slice(-40)
          const duplicate = JournalFormat.duplicateOf(clean, recent)
          if (duplicate) {
            const merged = JournalFormat.merge(duplicate, clean)
            const target = readMonth(duplicate.file)
            save(
              duplicate.file,
              target.map((entry) => (entry.id === duplicate.id ? merged : entry)),
            )
            return { status: "merged", entry: merged }
          }
          const entry: Journal.Entry = {
            id: JournalFormat.newID(),
            time: now.toISOString(),
            type: clean.type,
            title: clean.title,
            body: clean.body,
            refs: [...(clean.refs ?? [])],
            ...(clean.session ? { session: clean.session } : {}),
            ...(clean.proof ? { proof: clean.proof } : {}),
            file,
          }
          save(file, [...month, entry])
          return { status: "written", entry }
        }),
      )
    })

    const update = Effect.fn("Journal.update")(function* (id: string, patch: Journal.Update) {
      if (!root) return yield* new UnavailableError({ reason: "This folder has no journal." })
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          for (const file of files()) {
            const entries = readMonth(file)
            const found = entries.find((entry) => entry.id === id)
            if (!found) continue
            const next: Journal.Entry = {
              ...found,
              ...(patch.title !== undefined ? { title: JournalFormat.scrub(patch.title).slice(0, 200) } : {}),
              ...(patch.body !== undefined ? { body: JournalFormat.scrub(patch.body).slice(0, 4_000) } : {}),
              ...(patch.type !== undefined ? { type: patch.type } : {}),
              ...(patch.resolved !== undefined ? { resolved: patch.resolved } : {}),
            }
            if (patch.resolved === false) delete (next as { resolved?: boolean }).resolved
            save(
              file,
              entries.map((entry) => (entry.id === id ? next : entry)),
            )
            return next
          }
          return yield* new NotFoundError({ id })
        }),
      )
    })

    const instructions = Effect.fn("Journal.instructions")(function* (limit?: {
      readonly context?: number
      readonly input?: number
    }) {
      const on = yield* available()
      const window =
        limit?.input && limit.context ? Math.min(limit.input, limit.context) : (limit?.input ?? limit?.context ?? 0)
      const now = new Date(yield* Clock.currentTimeMillis)
      const value: Value | undefined = on
        ? (() => {
            const digest = JournalFormat.digest(all(), window, now)
            return digest ? { digest } : {}
          })()
        : undefined
      return Instructions.make<Value>({
        key,
        codec: Schema.toCodecJson(Value),
        read: Effect.succeed(value ?? Instructions.removed),
        render: {
          initial: render,
          // Entries written during a session are already in its history. The fresh digest returns at the next
          // baseline, which compaction renders, so the digest survives compaction without churning the prompt cache.
          changed: () => undefined,
          removed: () => "The journal is off for this project now. Don't write journal entries.",
        },
      })
    })

    return Service.of({
      root,
      settings,
      configure,
      available,
      list,
      search,
      update,
      write,
      instructions,
      changes: Stream.fromPubSub(changes),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Environment.node, Global.node, Location.node],
})
