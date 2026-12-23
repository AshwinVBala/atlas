export * as ImportedSetup from "./imported-setup.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

/** The coding agents whose project and user setup the engine picks up. */
export const Tool = Schema.Literals(["claude-code", "codex", "cursor", "copilot", "vscode", "windsurf"]).annotate({
  identifier: "ImportedSetup.Tool",
})
export type Tool = typeof Tool.Type

export const Scope = Schema.Literals(["project", "user"]).annotate({ identifier: "ImportedSetup.Scope" })
export type Scope = typeof Scope.Type

/**
 * One instruction file. `always` files go into every request while they fit the model's budget; `glob` files attach
 * when the agent reads a matching file; `on-request` files are listed by description for the model to read.
 */
export const Instruction = Schema.Struct({
  path: Schema.String,
  tool: Tool,
  scope: Scope,
  kind: Schema.Literals(["always", "glob", "on-request"]),
  status: Schema.Literals(["active", "listed", "duplicate", "skipped"]),
  description: optional(Schema.String),
  globs: optional(Schema.Array(Schema.String)),
  importedBy: optional(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "ImportedSetup.Instruction" })
export type Instruction = typeof Instruction.Type

export const Skill = Schema.Struct({
  name: Schema.String,
  tool: Tool,
  scope: Scope,
  path: Schema.String,
  status: Schema.Literals(["active", "blocked"]),
  reason: optional(Schema.String),
}).annotate({ identifier: "ImportedSetup.Skill" })
export type Skill = typeof Skill.Type

export const Command = Schema.Struct({
  name: Schema.String,
  tool: Tool,
  scope: Scope,
  path: Schema.String,
  status: Schema.Literals(["active", "duplicate"]),
  reason: optional(Schema.String),
}).annotate({ identifier: "ImportedSetup.Command" })
export type Command = typeof Command.Type

/**
 * An MCP server found in another agent's config. It runs only after the person turns it on for this project, and
 * never when the organization's policy blocks it. `summary` and `variables` never carry secret values.
 */
export const Server = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  tools: Schema.Array(Tool),
  scope: Scope,
  path: Schema.String,
  transport: Schema.Literals(["local", "remote"]),
  summary: Schema.String,
  variables: Schema.Array(Schema.String),
  status: Schema.Literals(["on", "off", "blocked", "unavailable"]),
  decided: Schema.Boolean.annotate({ description: "True once the person turned it on or off for this project." }),
  reason: optional(Schema.String),
}).annotate({ identifier: "ImportedSetup.Server" })
export type Server = typeof Server.Type

/** A deny rule or ignore pattern, mapped onto the engine's permission rules. Allow rules are never imported. */
export const Rule = Schema.Struct({
  tool: Tool,
  path: Schema.String,
  rule: Schema.String,
  status: Schema.Literals(["active", "skipped"]),
  denies: Schema.Array(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "ImportedSetup.Rule" })
export type Rule = typeof Rule.Type

export const Summary = Schema.Struct({
  directory: Schema.String,
  instructions: Schema.Array(Instruction),
  skills: Schema.Array(Skill),
  commands: Schema.Array(Command),
  servers: Schema.Array(Server),
  permissions: Schema.Array(Rule),
}).annotate({ identifier: "ImportedSetup.Summary" })
export type Summary = typeof Summary.Type

export const Decision = Schema.Struct({ enabled: Schema.Boolean }).annotate({ identifier: "ImportedSetup.Decision" })
export type Decision = typeof Decision.Type
