export * as ConfigJournal from "./journal.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export class Info extends Schema.Class<Info>("Config.Journal")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description:
      "Let the agent keep a journal of its decisions, dead ends, assumptions, open questions and checks in .seyali/journal/, and give new sessions a digest of it (default: true). An organization can turn it off with a tool.use deny on journal.",
  }),
  git: Schema.Boolean.pipe(optional).annotate({
    description:
      "Commit the journal with the project (default: false). When false, .seyali/journal/ is listed in .git/info/exclude, never in .gitignore.",
  }),
}) {}
