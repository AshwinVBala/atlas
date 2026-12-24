import { Journal } from "@opencode/schema/journal"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ConflictError, JournalEntryNotFoundError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const experimental = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier,
    summary,
    description: `${description} Experimental: may change without compatibility guarantees.`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const JournalListQuery = Schema.Struct({
  ...LocationQuery.fields,
  since: Schema.optional(Schema.String).annotate({ description: "ISO 8601 time: only entries written after it." }),
  type: Schema.optional(Journal.Type),
  session: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
})

export const JournalSearchQuery = Schema.Struct({
  ...JournalListQuery.fields,
  query: Schema.String,
})

export const JournalGroup = HttpApiGroup.make("server.journal")
  .add(
    HttpApiEndpoint.get("journal.list", "/api/experimental/journal", {
      query: JournalListQuery,
      success: Journal.List,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        experimental(
          "experimental.journal.list",
          "List journal entries",
          "The project's journal entries, newest first, with the journal settings. `since` returns only entries written after a time, for a catch-up of what the agent did while nobody watched.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("journal.search", "/api/experimental/journal/search", {
      query: JournalSearchQuery,
      success: Journal.List,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        experimental(
          "experimental.journal.search",
          "Search the journal",
          "Journal entries matching every word of `query` in their title, body, refs or command, best matches first.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.patch("journal.update", "/api/experimental/journal/entry/:id", {
      params: { id: Schema.String },
      query: LocationQuery,
      payload: Journal.Update,
      success: Journal.Entry,
      error: [JournalEntryNotFoundError, ConflictError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        experimental(
          "experimental.journal.update",
          "Edit a journal entry",
          "Change an entry's title, body or type, or mark a question answered. Secret values are hidden before saving.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("journal.settings", "/api/experimental/journal/settings", {
      query: LocationQuery,
      success: Journal.Settings,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        experimental("experimental.journal.settings", "Get journal settings", "Whether the journal is on, and whether it goes into git."),
      ),
  )
  .add(
    HttpApiEndpoint.put("journal.configure", "/api/experimental/journal/settings", {
      query: LocationQuery,
      payload: Journal.SettingsPatch,
      success: Journal.Settings,
      error: ConflictError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        experimental(
          "experimental.journal.configure",
          "Change journal settings",
          "Turn the journal on or off for this project, or include it in git. Including it removes `.seyali/journal/` from `.git/info/exclude`; leaving it out adds it back. The organization's policy still decides whether it may run.",
        ),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "journal", description: "The agent's journal for a project." }))
