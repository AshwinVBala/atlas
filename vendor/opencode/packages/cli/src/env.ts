import { Config, ConfigProvider, Effect, Redacted } from "effect"
import { readFileSync } from "node:fs"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The opencode server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored. OPENCODE_SERVER_PASSWORD_FILE names a file holding
// it instead, so a host running servers for several people keeps it out of
// the environment that other processes of the same user can read.
export const password = Config.Redacted("OPENCODE_PASSWORD").pipe(
  Config.orElse(() => Config.Redacted("OPENCODE_SERVER_PASSWORD")),
  Config.orElse(() =>
    Config.String("OPENCODE_SERVER_PASSWORD_FILE").pipe(
      Config.mapEffect((file) =>
        Effect.try({
          try: () => readFileSync(file, "utf8").trim(),
          catch: (cause) => new Config.ConfigError(new ConfigProvider.SourceError({ message: `cannot read OPENCODE_SERVER_PASSWORD_FILE ${file}`, cause })),
        }).pipe(
          Effect.flatMap((text) =>
            text
              ? Effect.succeed(Redacted.make(text))
              : Effect.fail(new Config.ConfigError(new ConfigProvider.SourceError({ message: `OPENCODE_SERVER_PASSWORD_FILE ${file} is empty` }))),
          ),
        ),
      ),
    ),
  ),
  Config.withDefault(undefined),
)

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        entry[0] !== "OPENCODE_PASSWORD" &&
        entry[0] !== "OPENCODE_SERVER_PASSWORD" &&
        entry[0] !== "OPENCODE_SERVER_PASSWORD_FILE",
    ),
  )
}

export * as Env from "./env"
