export * as SkillModelGate from "./model-gate.js"

import { Effect } from "effect"

/** The model a session runs on, as far as skills need it. */
export type ModelRef = { readonly providerID: string; readonly id: string }

const LIMIT = 1_000
const sessions = new Map<string, ModelRef>()

/**
 * Whether a skill is offered to `model`. A skill without `models` is offered to every model. One with `models` is
 * offered only when an entry names the model as `<provider>/<model>` or by its bare ID, and never when the model is
 * unknown.
 */
export const allows = (skill: { readonly models?: ReadonlyArray<string> }, model: ModelRef | undefined) => {
  if (!skill.models || skill.models.length === 0) return true
  if (!model) return false
  return skill.models.some((entry) => entry === `${model.providerID}/${model.id}` || entry === model.id)
}

/** Records the model a session's next step runs on. Called each time the session's context is selected. */
export const record = (sessionID: string, model: ModelRef | undefined) =>
  Effect.sync(() => {
    sessions.delete(sessionID)
    if (!model) return
    sessions.set(sessionID, { providerID: model.providerID, id: model.id })
    if (sessions.size > LIMIT) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
  })

/** The model last recorded for a session, if any. */
export const current = (sessionID: string) => Effect.sync(() => sessions.get(sessionID))
