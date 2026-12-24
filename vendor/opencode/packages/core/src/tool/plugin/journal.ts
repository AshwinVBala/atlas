export * as JournalTools from "./journal.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Journal } from "@opencode/schema/journal"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema, Stream } from "effect"
import { Bus } from "../../bus.js"
import { JournalFormat } from "../../journal/format.js"
import { JournalService } from "../../journal/index.js"
import { Permission } from "../../permission.js"
import { SessionEvent } from "../../session/event.js"

export const name = "journal"
export const searchName = "journal_search"

/** Entries one session may write between two prompts of the person. More are refused, so minor steps stay out. */
export const MAX_PER_TURN = 4
/** Shell results remembered per session for verification entries. */
const REMEMBERED = 12

export const Input = Schema.Struct({
  type: Journal.Type.annotate({
    description:
      "decision: a choice and its reason. dead-end: an approach that failed and why. assumption: something you acted on without confirming. question: something the person must decide or answer. verification: a check you ran with the shell tool.",
  }),
  title: Schema.String.annotate({ description: "One line, under 100 characters, that makes sense on its own." }),
  body: Schema.optionalKey(Schema.String).annotate({
    description: "The why, in one to three sentences. No chat transcript, no diff, no secret values.",
  }),
  refs: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Files, symbols, commits, URLs or issue IDs the entry is about.",
  }),
  command: Schema.optionalKey(Schema.String).annotate({
    description:
      "verification only: the shell command you ran in this session. The tool attaches its real exit code and output; it refuses a command you did not run.",
  }),
  resolves: Schema.optionalKey(Schema.String).annotate({
    description: "The ID of an open question this entry answers; it is marked answered.",
  }),
})
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  status: Schema.Literals(["written", "merged", "skipped"]),
  id: Schema.optional(Schema.String),
  file: Schema.optional(Schema.String),
})

export const SearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Words to find in titles, bodies, refs and commands. Omit to list the newest entries.",
  }),
  type: Schema.optionalKey(Journal.Type),
  limit: Schema.optionalKey(Schema.Int).annotate({ description: "Most entries to return. Default 10, at most 30." }),
})

export const SearchOutput = Schema.Struct({ entries: Schema.Array(Journal.Entry) })

export const DESCRIPTION = [
  "Append one short entry to this project's journal, which new sessions read as a digest. Record why, not what:",
  "decisions with their reason, dead ends and why they failed, assumptions, open questions for the person, and checks",
  "you ran. Write it yourself at those moments, without being asked. A near-duplicate of a recent entry is merged into it,",
  `and at most ${MAX_PER_TURN} entries are kept per turn. For a verification, run the check with the shell tool first and`,
  "pass its command: the entry stores the real exit code and output.",
].join(" ")

export const SEARCH_DESCRIPTION =
  'Search this project\'s journal to answer "why did we..." questions: earlier decisions, dead ends, assumptions, open questions and checks, with their date and session. Cite the date and session when you answer from an entry.'

export interface Shell {
  readonly call: string
  readonly command: string
  readonly exit: number | null
  readonly excerpt: string
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const SIGNAL = /\b(pass(ed|es|ing)?|fail(ed|s|ures?)?|errors?|ok|tests?|warnings?|built|success(ful)?|exit)\b|[✓✔✗✘]/i

/** The lines of a command's output that tell how it went: a summary line near the end, or the last lines. */
export function excerpt(output: string) {
  const lines = output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
  const tail = lines.slice(-40)
  const telling = tail.filter((line) => SIGNAL.test(line)).slice(-3)
  const picked = telling.length ? telling : tail.slice(-3)
  const text = picked.map((line) => (line.length > 200 ? `${line.slice(0, 197)}...` : line)).join("\n")
  return text.length > 600 ? text.slice(-600) : text
}

const normalize = (command: string) => command.replace(/\s+/g, " ").trim()

/** The remembered shell result a verification names: by its exact command, or one whose command contains it. */
export function findShell(results: ReadonlyArray<Shell>, command: string) {
  const wanted = normalize(command)
  if (!wanted) return
  return (
    results.findLast((item) => normalize(item.command) === wanted) ??
    results.findLast((item) => normalize(item.command).includes(wanted) || wanted.includes(normalize(item.command)))
  )
}

function field(value: unknown, key: string) {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined
  return Reflect.get(value, key)
}

export const Plugin = {
  id: "seyali.tool.journal",
  effect: Effect.fn("JournalTools.Plugin")(function* (ctx: Context) {
    const journal = yield* JournalService.Service
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    if (!journal.root) return
    const state = { available: yield* journal.available() }
    const shells = new Map<string, Shell[]>()
    const counts = new Map<string, number>()

    const refresh = Effect.gen(function* () {
      const next = yield* journal.available()
      if (next === state.available) return
      state.available = next
      yield* ctx.tool.reload()
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to refresh the journal tools", { cause })))
    yield* Stream.merge(journal.changes, ctx.event.subscribe({ types: ["config.updated"] }).pipe(Stream.as(undefined))).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )

    // A new turn starts when the session runs again for the person's next prompt.
    yield* bus.subscribe([SessionEvent.Execution.Started, SessionEvent.Deleted]).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          counts.delete(event.data.sessionID)
          if (event.type === SessionEvent.Deleted.type) shells.delete(event.data.sessionID)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // Verification entries carry what the shell tool really returned, captured here, not what the model says.
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        if (event.tool !== "shell" || event.status !== "completed") return
        const command = field(event.input, "command")
        const output = event.result.output
        const exit = field(event.result.metadata, "exit")
        if (typeof command !== "string" || field(event.result.metadata, "status") === "running") return
        const text = typeof field(output, "output") === "string" ? (field(output, "output") as string) : ""
        const list = shells.get(event.sessionID) ?? []
        list.push({ call: event.id, command, exit: typeof exit === "number" ? exit : null, excerpt: excerpt(text) })
        shells.set(event.sessionID, list.slice(-REMEMBERED))
      }),
    )

    const failure = (message: string) => (error: unknown) => new ToolFailure({ message, error })
    const assert = (context: Tool.Context) =>
      permission.assert({ action: name, resources: ["*"], save: ["*"], ...Permission.invocation(context) })

    yield* ctx.tool
      .transform((editor) => {
        if (!state.available) return
        editor.add({
          name,
          options: { codemode: false, permission: name },
          description: DESCRIPTION,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* assert(context).pipe(Effect.mapError(failure("Unable to write to the journal")))
              const used = counts.get(context.sessionID) ?? 0
              if (used >= MAX_PER_TURN)
                return {
                  output: { status: "skipped" as const },
                  content: `Not written: ${MAX_PER_TURN} journal entries this turn already. Keep only what a later session needs.`,
                }
              let proof: Journal.Proof | undefined
              if (input.type === "verification") {
                const found = input.command ? findShell(shells.get(context.sessionID) ?? [], input.command) : undefined
                if (!found)
                  return {
                    output: { status: "skipped" as const },
                    content: input.command
                      ? "Not written: that command has not run with the shell tool in this session. Run it, then write the verification with its command."
                      : "Not written: a verification needs the command you ran with the shell tool, so its real result is attached.",
                  }
                proof = { command: found.command, exit: found.exit, excerpt: found.excerpt, call: found.call }
              }
              if (input.resolves)
                yield* journal
                  .update(input.resolves, { resolved: true })
                  .pipe(Effect.catchTag("Journal.NotFoundError", () => Effect.void))
              const result = yield* journal.write({
                type: input.type,
                title: input.title,
                body: input.body ?? "",
                refs: input.refs ?? [],
                session: context.sessionID,
                ...(proof ? { proof } : {}),
              })
              if (result.status === "written") counts.set(context.sessionID, used + 1)
              const proofText = proof
                ? ` with \`${result.entry.proof?.command ?? proof.command}\` (exit ${proof.exit ?? "none"})`
                : ""
              return {
                output: { status: result.status, id: result.entry.id, file: result.entry.file },
                content:
                  result.status === "merged"
                    ? `Merged into the recent entry ${result.entry.id} that says nearly the same${proofText}.`
                    : `Journal entry ${result.entry.id} written to ${result.entry.file}${proofText}.`,
                metadata: { journal: { id: result.entry.id, type: result.entry.type, status: result.status } },
              }
            }).pipe(Effect.mapError((error) => (error instanceof ToolFailure ? error : failure(error.message)(error)))),
        })
        editor.add({
          name: searchName,
          options: { codemode: false, permission: name },
          description: SEARCH_DESCRIPTION,
          input: SearchInput,
          output: SearchOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* assert(context).pipe(Effect.mapError(failure("Unable to read the journal")))
              const limit = Math.min(30, Math.max(1, input.limit ?? 10))
              const entries = input.query
                ? yield* journal.search(input.query, { ...(input.type ? { type: input.type } : {}), limit })
                : yield* journal.list({ ...(input.type ? { type: input.type } : {}), limit })
              const lines = entries.map((entry) => {
                const proof = entry.proof ? ` Ran \`${entry.proof.command}\`, exit ${entry.proof.exit ?? "none"}: ${entry.proof.excerpt}` : ""
                const status = entry.type === "question" ? (entry.resolved ? " (answered)" : " (open)") : ""
                return `[${entry.id}] ${entry.time.slice(0, 16).replace("T", " ")} UTC, ${JournalFormat.LABELS[entry.type]}${status}, session ${entry.session ?? "unknown"}: ${entry.title}${entry.body ? `\n  ${entry.body.replace(/\n+/g, " ")}` : ""}${proof ? `\n ${proof}` : ""}`
              })
              return {
                output: { entries },
                content: lines.length ? lines.join("\n") : "No journal entries match.",
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
