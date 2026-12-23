import { Config } from "@opencode/core/config"
import { ShellSelect } from "@opencode/core/shell/select"
import { ImportedSetupService } from "@opencode/core/imported/index"
import { McpServerNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  handlers
    .handle("config.get", () => Config.Service.use((config) => config.entries()))
    .handle(
      "config.update",
      Effect.fnUntraced(function* (ctx) {
        const config = yield* Config.Service
        if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
        return yield* config.update(ctx.payload).pipe(Effect.orDie)
      }),
    )
    .handle("config.imported", () => ImportedSetupService.Service.use((imported) => imported.summary()))
    .handle(
      "config.imported.server",
      Effect.fnUntraced(function* (ctx) {
        const imported = yield* ImportedSetupService.Service
        return yield* imported
          .decide(ctx.params.id, ctx.payload.enabled)
          .pipe(Effect.mapError((error) => new McpServerNotFoundError({ server: error.id, message: error.message })))
      }),
    )
    .handle(
      "config.shells",
      Effect.fnUntraced(function* () {
        const shell = yield* ShellSelect.Service
        if (!shell.list) return yield* Effect.die(new Error("Shell discovery is unavailable"))
        return yield* shell.list()
      }),
    ),
)
