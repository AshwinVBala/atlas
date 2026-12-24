export * as Journal from "./journal.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

/**
 * What a journal entry records: why the agent chose something, an approach that failed, an assumption, a question
 * for the person, or a check it ran.
 */
export const Type = Schema.Literals(["decision", "dead-end", "assumption", "question", "verification"]).annotate({
  identifier: "Journal.Type",
})
export type Type = typeof Type.Type

/** A check the engine captured from the shell tool's own result, not from what the model said about it. */
export const Proof = Schema.Struct({
  command: Schema.String,
  exit: Schema.NullOr(Schema.Number),
  excerpt: Schema.String,
  /** The shell tool call the result came from. */
  call: optional(Schema.String),
}).annotate({ identifier: "Journal.Proof" })
export type Proof = typeof Proof.Type

export const Entry = Schema.Struct({
  id: Schema.String,
  /** ISO 8601, UTC. */
  time: Schema.String,
  type: Type,
  title: Schema.String,
  body: Schema.String,
  refs: Schema.Array(Schema.String),
  session: optional(Schema.String),
  proof: optional(Proof),
  /** A question the person or the agent answered. */
  resolved: optional(Schema.Boolean),
  /** The journal file, relative to the project, such as `.seyali/journal/2026-12.md`. */
  file: Schema.String,
}).annotate({ identifier: "Journal.Entry" })
export type Entry = typeof Entry.Type

export const Settings = Schema.Struct({
  /** The agent writes entries and new sessions read the digest. */
  enabled: Schema.Boolean,
  /** Commit the journal with the project. Off keeps `.seyali/journal/` in `.git/info/exclude`. */
  git: Schema.Boolean,
  /** True when the organization's policy turns the journal off; `enabled` is then false whatever was chosen. */
  blocked: Schema.Boolean,
}).annotate({ identifier: "Journal.Settings" })
export type Settings = typeof Settings.Type

export const SettingsPatch = Schema.Struct({
  enabled: optional(Schema.Boolean),
  git: optional(Schema.Boolean),
}).annotate({ identifier: "Journal.SettingsPatch" })
export type SettingsPatch = typeof SettingsPatch.Type

export const List = Schema.Struct({
  entries: Schema.Array(Entry),
  settings: Settings,
}).annotate({ identifier: "Journal.List" })
export type List = typeof List.Type

export const Update = Schema.Struct({
  title: optional(Schema.String),
  body: optional(Schema.String),
  type: optional(Type),
  resolved: optional(Schema.Boolean),
}).annotate({ identifier: "Journal.Update" })
export type Update = typeof Update.Type
