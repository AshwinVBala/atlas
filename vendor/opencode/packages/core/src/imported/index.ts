export * as ImportedSetupService from "./index.js"

import path from "node:path"
import { ImportedSetup } from "@opencode/schema/imported-setup"
import type { ServerConfig } from "@opencode/schema/mcp"
import type { Permission } from "@opencode/schema/permission"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, PubSub, Schema, Stream } from "effect"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Paraframes } from "../paraframes.js"
import { SessionEvent } from "../session/event.js"
import { SessionInstructions } from "../session/instructions.js"
import type { SessionSchema } from "../session/schema.js"
import { SkillFile } from "../config/plugin/skill-file.js"
import { Token } from "../util/token.js"
import { ImportedCommands } from "./commands.js"
import { ImportedConsent } from "./consent.js"
import { ImportedFiles } from "./files.js"
import { ImportedInstructions } from "./instructions.js"
import { ImportedMcp } from "./mcp.js"
import { ImportedPermissions } from "./permissions.js"
import { ImportedServers } from "./servers.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("ImportedSetup.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `No imported MCP server has the ID ${this.id}`
  }
}

/** What the plugins apply to the engine: commands, the servers the person turned on, and deny rules. */
export interface Runtime {
  readonly commands: readonly ImportedCommands.Found[]
  readonly servers: ReadonlyArray<{ readonly name: string; readonly config: ServerConfig }>
  readonly denies: Permission.Ruleset
}

export interface Interface {
  /** Everything found for this Location's project and the user, with what is active and what is off. */
  readonly summary: () => Effect.Effect<ImportedSetup.Summary>
  /** Turns an imported MCP server on or off for this project. */
  readonly decide: (id: string, enabled: boolean) => Effect.Effect<ImportedSetup.Server, NotFoundError>
  /** Imported instructions for a request, fitted to the model's window. */
  readonly instructions: (limit?: { readonly context?: number; readonly input?: number }) => Effect.Effect<Instructions.List>
  /** Attaches glob rules for `file` to the session when it reads a matching file. */
  readonly attach: (input: { readonly sessionID: SessionSchema.ID; readonly file: string }) => Effect.Effect<void>
  readonly runtime: () => Effect.Effect<Runtime>
  /** Emits when what `runtime` returns may have changed, so the plugins re-apply it. */
  readonly changes: Stream.Stream<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ImportedSetup") {}

const Listed = Schema.Struct({
  path: Schema.String,
  tool: ImportedSetup.Tool,
  kind: Schema.Literals(["always", "glob", "on-request"]),
  description: Schema.optional(Schema.String),
  globs: Schema.optional(Schema.Array(Schema.String)),
})
const Value = Schema.Struct({
  files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
  listed: Schema.Array(Listed),
  limit: Schema.Number,
})
type Value = typeof Value.Type

const key = Instructions.Key.make("core/imported-instructions")

const renderValue = (value: Value) =>
  [ImportedInstructions.render(value.files), ImportedInstructions.renderList(value.listed, value.limit)]
    .filter((part) => part !== undefined && part !== "")
    .join("\n\n")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const global = yield* Global.Service
    const config = yield* Config.Service
    const discovery = yield* InstructionDiscovery.Service
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const changes = yield* PubSub.unbounded<void>()
    const applied = { signature: "" }

    const roots = () => {
      const start = ImportedFiles.real(location.directory) ?? location.directory
      const projectRoot = ImportedFiles.real(location.project.directory) ?? location.project.directory
      const home = environment.available ? (ImportedFiles.real(global.home) ?? global.home) : undefined
      const root = path.parse(projectRoot).root === projectRoot || !ImportedFiles.within(projectRoot, start) ? start : projectRoot
      const stop = home !== undefined && ImportedFiles.within(home, start) && home !== start ? home : root
      const codexHome = process.env.CODEX_HOME?.trim() || (home ? path.join(home, ".codex") : undefined)
      return {
        start,
        root,
        stop,
        home,
        codexHome,
        project: environment.local && discovery.project,
        global: environment.local && discovery.global,
        claude: discovery.claude,
      }
    }

    const loadedFiles = Effect.fnUntraced(function* () {
      const files = yield* discovery.list()
      return Array.isArray(files) ? files : []
    })

    // A step reads instructions once and the read tool checks glob rules on every read; a short reuse window keeps a
    // burst of reads from rescanning the same files while edits still show up on the next step.
    const recent: { at: number; key: string; value?: { found: ImportedInstructions.Found; loaded: InstructionDiscovery.File[] } } = {
      at: 0,
      key: "",
    }
    const instructionFound = Effect.fnUntraced(function* () {
      if (!environment.local) return { found: { entries: [], skipped: [] }, loaded: [] }
      const loaded = yield* loadedFiles()
      const key = JSON.stringify(loaded.map((file) => [file.path, file.content.length]))
      const now = Date.now()
      if (recent.value && recent.key === key && now - recent.at < 2_000) return recent.value
      const value = { found: ImportedInstructions.discover(roots(), loaded), loaded: [...loaded] }
      recent.at = now
      recent.key = key
      recent.value = value
      return value
    })

    const claudeDirectories = Effect.fnUntraced(function* () {
      const compatibility = config.compatibility ? yield* config.compatibility() : { claude: [], agents: [] }
      return compatibility.claude.map((directory) => ImportedFiles.real(directory) ?? directory)
    })

    const commandsFound = Effect.fnUntraced(function* () {
      if (!environment.local) return { commands: [], duplicates: [] }
      const r = roots()
      return ImportedCommands.discover({ ...r, claude: r.claude ? yield* claudeDirectories() : [] })
    })

    const decisionsFile = () => ImportedConsent.file(global.state, roots().root)

    const serverRows = Effect.fnUntraced(function* () {
      if (!environment.local) return []
      const r = roots()
      const found = ImportedMcp.discover({ ...r, env: process.env })
      const entries = yield* config.entries()
      return ImportedServers.rows(found, {
        statements: ManagedPolicy.statements(entries),
        domains: Paraframes.connectorDomains(entries),
        configured: new Set(
          entries.flatMap((entry) => (entry.type === "document" ? Object.keys(entry.info.mcp?.servers ?? {}) : [])),
        ),
        decisions: ImportedConsent.read(decisionsFile()),
      })
    })

    const permissionsFound = () => (environment.local ? ImportedPermissions.discover(roots()) : [])

    const runtime = Effect.fn("ImportedSetup.runtime")(function* () {
      const commands = (yield* commandsFound()).commands
      const servers = (yield* serverRows()).flatMap(({ row, found, engine }) => {
        if (row.status !== "on" || !found.runnable) return []
        const config: ServerConfig =
          found.runnable.type === "local"
            ? {
                type: "local",
                command: [...found.runnable.command],
                environment: { ...found.runnable.environment },
                ...(found.runnable.cwd ? { cwd: found.runnable.cwd } : {}),
              }
            : { type: "remote", url: found.runnable.url, headers: { ...found.runnable.headers } }
        return [{ name: engine, config }]
      })
      const denies = permissionsFound().flatMap((item) => item.rules)
      const result = { commands, servers, denies }
      applied.signature = signature(result)
      return result
    })

    const notifyIfChanged = Effect.fnUntraced(function* () {
      const commands = (yield* commandsFound()).commands
      const rows = yield* serverRows()
      const current = signature({
        commands,
        servers: rows.flatMap(({ row, engine }) => (row.status === "on" ? [{ name: engine }] : [])),
        denies: permissionsFound().flatMap((item) => item.rules),
      })
      if (current !== applied.signature) yield* PubSub.publish(changes, undefined)
    })

    const summary = Effect.fn("ImportedSetup.summary")(function* () {
      const { found } = yield* instructionFound()
      const planned = ImportedInstructions.plan(found.entries, ImportedInstructions.budget(0), 0)
      const instructions: ImportedSetup.Instruction[] = [
        ...found.entries.map((entry) => ({
          path: entry.path,
          tool: entry.tool,
          scope: entry.scope,
          kind: entry.kind,
          status: entry.kind === "on-request" || planned.demoted.has(entry.path) ? ("listed" as const) : ("active" as const),
          ...(entry.description ? { description: entry.description } : {}),
          ...(entry.globs ? { globs: [...entry.globs] } : {}),
          ...(entry.importedBy ? { importedBy: entry.importedBy } : {}),
          ...(planned.demoted.has(entry.path) ? { reason: "Too long to send with every message, so the agent reads it when needed." } : {}),
        })),
        ...found.skipped.map((entry) => ({
          path: entry.path,
          tool: entry.tool,
          scope: entry.scope,
          kind: entry.kind,
          status: entry.status,
          reason: entry.reason,
          ...(entry.importedBy ? { importedBy: entry.importedBy } : {}),
        })),
      ]
      const commandResult = yield* commandsFound()
      const commands: ImportedSetup.Command[] = [
        ...commandResult.commands.map((item) => ({ name: item.name, tool: item.tool, scope: item.scope, path: item.path, status: "active" as const })),
        ...commandResult.duplicates.map((item) => ({
          name: item.name,
          tool: item.tool,
          scope: item.scope,
          path: item.path,
          status: "duplicate" as const,
          reason: item.reason,
        })),
      ]
      const servers = (yield* serverRows()).map((entry) => entry.row)
      const permissions: ImportedSetup.Rule[] = permissionsFound().map((item) => ({
        tool: item.tool,
        path: item.path,
        rule: item.rule,
        status: item.rules.length ? "active" : "skipped",
        denies: item.rules.map((rule) => `${rule.action} ${rule.resource}`),
        ...(item.reason ? { reason: item.reason } : {}),
      }))
      yield* notifyIfChanged()
      return {
        directory: location.directory,
        instructions,
        skills: yield* skillRows(),
        commands,
        servers,
        permissions,
      }
    })

    const skillRows = Effect.fnUntraced(function* () {
      if (!environment.local) return []
      const r = roots()
      const directories = r.claude ? yield* claudeDirectories() : []
      const statements = ManagedPolicy.statements(yield* config.entries())
      return directories.flatMap((directory) =>
        ImportedFiles.list(path.join(directory, "skills"), /^SKILL\.md$/, 3).map((file): ImportedSetup.Skill => {
          const scope: ImportedSetup.Scope = r.home && directory === path.join(r.home, ".claude") ? "user" : "project"
          const parsed = SkillFile.parse(path.join(directory, "skills"), file, ImportedFiles.readText(file) ?? "")
          const name: string = parsed._tag === "Parsed" ? parsed.skill.name : path.basename(path.dirname(file))
          const base = { name, tool: "claude-code" as const, scope, path: file }
          if (parsed._tag !== "Parsed") return { ...base, status: "blocked", reason: "Seyali could not read this skill's SKILL.md header." }
          if (ManagedPolicy.decision(statements, "skill.use", parsed.skill.id) === "deny")
            return { ...base, status: "blocked", reason: "Your organization turned this skill off." }
          return { ...base, status: "active" }
        }),
      )
    })

    const decide = Effect.fn("ImportedSetup.decide")(function* (id: string, enabled: boolean) {
      const rows = yield* serverRows()
      const entry = rows.find((item) => item.row.id === id)
      if (!entry) return yield* new NotFoundError({ id })
      const target = decisionsFile()
      const decisions = new Map(ImportedConsent.read(target))
      decisions.set(id, { enabled, fingerprint: entry.found.fingerprint })
      yield* Effect.sync(() => ImportedConsent.write(target, decisions))
      yield* PubSub.publish(changes, undefined)
      const updated = (yield* serverRows()).find((item) => item.row.id === id)
      return updated?.row ?? entry.row
    })

    const instructions = Effect.fn("ImportedSetup.instructions")(function* (limit?: {
      readonly context?: number
      readonly input?: number
    }) {
      const { found, loaded } = yield* instructionFound()
      const window =
        limit?.input && limit.context ? Math.min(limit.input, limit.context) : (limit?.input ?? limit?.context ?? 0)
      const tokens = ImportedInstructions.budget(window)
      const used = loaded.reduce((sum, file) => sum + Token.estimate(ImportedInstructions.render([file])), 0)
      const planned = ImportedInstructions.plan(found.entries, tokens, used)
      const value: Value = {
        files: planned.files.map((entry) => ({ path: entry.path, content: entry.content })),
        listed: planned.listed.map((entry) => ({
          path: entry.path,
          tool: entry.tool,
          kind: entry.kind,
          ...(entry.description ? { description: entry.description } : {}),
          ...(entry.globs ? { globs: [...entry.globs] } : {}),
        })),
        limit: ImportedInstructions.listLimit(tokens),
      }
      const empty = value.files.length === 0 && value.listed.length === 0
      return Instructions.make<Value>({
        key,
        codec: Schema.toCodecJson(Value),
        read: Effect.succeed(empty ? Instructions.removed : value),
        render: {
          initial: renderValue,
          changed: (_previous, current) =>
            `The instructions imported from other coding agents changed. These replace the earlier ones:\n\n${renderValue(current)}`,
          removed: () => "The instructions imported from other coding agents no longer apply.",
        },
      })
    })

    const attach = Effect.fn("ImportedSetup.attach")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly file: string
    }) {
      if (!environment.local) return
      const { found } = yield* instructionFound()
      const matches = ImportedInstructions.matching(found.entries, ImportedFiles.real(input.file) ?? input.file)
      if (!matches.length) return
      const injected = yield* SessionInstructions.previouslyInjected(database.db, input.sessionID)
      const fresh = matches.filter((entry) => !injected.has(SessionInstructions.injectionKey(entry.path)))
      if (!fresh.length) return
      const root = roots().root
      yield* bus.publish(SessionEvent.Synthetic, {
        sessionID: input.sessionID,
        text: ImportedInstructions.render(fresh),
        description: `Loaded ${fresh.map((entry) => path.relative(root, entry.path) || entry.path).join(", ")}`,
        metadata: { instruction: { paths: fresh.map((entry) => entry.path) } },
      })
    })

    return Service.of({
      summary,
      decide,
      instructions,
      attach: (input) => attach(input).pipe(Effect.catchCause(() => Effect.void)),
      runtime,
      changes: Stream.fromPubSub(changes),
    })
  }),
)

function signature(runtime: {
  readonly commands: Runtime["commands"]
  readonly servers: ReadonlyArray<{ readonly name: string }>
  readonly denies: Runtime["denies"]
}) {
  return JSON.stringify({
    commands: runtime.commands.map((item) => [item.name, item.path, item.template]),
    servers: runtime.servers.map((item) => item.name).toSorted(),
    denies: runtime.denies,
  })
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, Database.node, Environment.node, Global.node, InstructionDiscovery.node, Location.node],
})
