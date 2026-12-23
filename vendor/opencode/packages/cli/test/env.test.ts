import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Redacted } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Env } from "../src/env"

test("session environment omits server credentials", () => {
  const previousPassword = process.env.OPENCODE_PASSWORD
  const previousLegacyPassword = process.env.OPENCODE_SERVER_PASSWORD
  const previousValue = process.env.OPENCODE_SESSION_ENV_TEST
  process.env.OPENCODE_PASSWORD = "password"
  process.env.OPENCODE_SERVER_PASSWORD = "legacy"
  process.env.OPENCODE_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.OPENCODE_PASSWORD
  else process.env.OPENCODE_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
  else process.env.OPENCODE_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.OPENCODE_SESSION_ENV_TEST
  else process.env.OPENCODE_SESSION_ENV_TEST = previousValue

  expect(environment.OPENCODE_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SESSION_ENV_TEST).toBe("included")
})

describe("server password", () => {
  const names = ["OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_PASSWORD_FILE"] as const
  const read = async (env: Partial<Record<(typeof names)[number], string>>) => {
    const value = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* Env.password
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)), Effect.result),
    )
    return value._tag === "Success" ? (value.success ? Redacted.value(value.success) : undefined) : "failed"
  }

  test("is read from OPENCODE_SERVER_PASSWORD_FILE when no variable holds it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-password-"))
    const file = path.join(dir, "password")
    writeFileSync(file, "from-file\n", { mode: 0o600 })
    const empty = path.join(dir, "empty")
    writeFileSync(empty, "\n")
    try {
      expect(await read({ OPENCODE_SERVER_PASSWORD_FILE: file })).toBe("from-file")
      expect(await read({ OPENCODE_SERVER_PASSWORD: "legacy", OPENCODE_SERVER_PASSWORD_FILE: file })).toBe("legacy")
      expect(await read({ OPENCODE_PASSWORD: "current", OPENCODE_SERVER_PASSWORD_FILE: file })).toBe("current")
      expect(await read({})).toBeUndefined()
      expect(await read({ OPENCODE_SERVER_PASSWORD_FILE: path.join(dir, "missing") })).toBe("failed")
      expect(await read({ OPENCODE_SERVER_PASSWORD_FILE: empty })).toBe("failed")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the file's name stays out of the session environment", () => {
    const previous = process.env.OPENCODE_SERVER_PASSWORD_FILE
    process.env.OPENCODE_SERVER_PASSWORD_FILE = "/private/password"
    const environment = Env.session()
    if (previous === undefined) delete process.env.OPENCODE_SERVER_PASSWORD_FILE
    else process.env.OPENCODE_SERVER_PASSWORD_FILE = previous
    expect(environment.OPENCODE_SERVER_PASSWORD_FILE).toBeUndefined()
  })
})
