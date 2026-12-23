export * as ImportedSetupPlugin from "./imported-setup.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { ImportedCommands } from "../imported/commands.js"
import { ImportedInstructions } from "../imported/instructions.js"
import { ImportedSetupService } from "../imported/index.js"
import { State } from "../state.js"

/**
 * Applies the setup found for Claude Code, Codex, Cursor and GitHub Copilot: their slash commands and prompt files
 * as commands, the MCP servers the person turned on for this project, and their deny rules on every agent.
 *
 * It runs after config's agent plugin so its deny rules come last and win, before config's command plugin so a
 * command configured for Seyali wins over an imported one with the same name, and before the policy plugin, which
 * removes any server the organization blocks.
 */
export const Plugin = define({
  id: "seyali.imported-setup",
  effect: Effect.fn(function* (ctx) {
    const imported = yield* ImportedSetupService.Service
    const state = { runtime: yield* imported.runtime() }
    const refresh = Effect.gen(function* () {
      state.runtime = yield* imported.runtime()
      yield* State.batch(Effect.all([ctx.command.reload(), ctx.mcp.reload(), ctx.agent.reload()], { discard: true }))
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to apply imported setup", { cause })))
    yield* Stream.merge(imported.changes, ctx.event.subscribe({ types: ["config.updated"] }).pipe(Stream.as(undefined))).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.command.transform((editor) => {
      for (const command of state.runtime.commands) {
        editor.add({
          name: command.name,
          description: command.description ?? `From ${ImportedInstructions.label(command.tool)}`,
          execute: (input) =>
            ctx.session
              .prompt({
                ...input.prompt,
                sessionID: input.sessionID,
                text: ImportedCommands.evaluate(command, input.prompt.text),
                delivery: input.delivery,
              })
              .pipe(Effect.asVoid),
        })
      }
    })

    yield* ctx.mcp.transform((editor) => {
      for (const server of state.runtime.servers) {
        if (editor.get(server.name)) continue
        editor.set(server.name, server.config)
      }
    })

    yield* ctx.agent.transform((editor) => {
      if (!state.runtime.denies.length) return
      for (const agent of editor.list()) editor.update(agent.id, (draft) => draft.permissions.push(...state.runtime.denies))
    })
  }),
})
