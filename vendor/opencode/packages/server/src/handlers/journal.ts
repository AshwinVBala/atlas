import { JournalService } from "@opencode/core/journal/index"
import { ConflictError, JournalEntryNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

const filter = (query: { since?: string; type?: JournalService.Filter["type"]; session?: string; limit?: number }) => ({
  ...(query.since ? { since: query.since } : {}),
  ...(query.type ? { type: query.type } : {}),
  ...(query.session ? { session: query.session } : {}),
  ...(query.limit ? { limit: query.limit } : {}),
})

const unavailable = (error: JournalService.UnavailableError) => new ConflictError({ message: error.message, resource: "journal" })

export const JournalHandler = HttpApiBuilder.group(Api, "server.journal", (handlers) =>
  handlers
    .handle(
      "journal.list",
      Effect.fnUntraced(function* (ctx) {
        const journal = yield* JournalService.Service
        return { entries: yield* journal.list(filter(ctx.query)), settings: yield* journal.settings() }
      }),
    )
    .handle(
      "journal.search",
      Effect.fnUntraced(function* (ctx) {
        const journal = yield* JournalService.Service
        return { entries: yield* journal.search(ctx.query.query, filter(ctx.query)), settings: yield* journal.settings() }
      }),
    )
    .handle(
      "journal.update",
      Effect.fnUntraced(function* (ctx) {
        const journal = yield* JournalService.Service
        return yield* journal.update(ctx.params.id, ctx.payload).pipe(
          Effect.catchTags({
            "Journal.NotFoundError": (error) =>
              Effect.fail(new JournalEntryNotFoundError({ id: error.id, message: error.message })),
            "Journal.UnavailableError": (error) => Effect.fail(unavailable(error)),
          }),
        )
      }),
    )
    .handle("journal.settings", () => JournalService.Service.use((journal) => journal.settings()))
    .handle(
      "journal.configure",
      Effect.fnUntraced(function* (ctx) {
        const journal = yield* JournalService.Service
        return yield* journal.configure(ctx.payload).pipe(Effect.mapError(unavailable))
      }),
    ),
)
