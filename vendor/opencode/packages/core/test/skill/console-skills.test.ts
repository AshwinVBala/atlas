import { createServer } from "node:http"
import { describe, expect } from "bun:test"
import { NodeHttpServer } from "@effect/platform-node"
import { Effect } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Paraframes } from "@opencode/core/paraframes"
import { SkillDiscovery } from "@opencode/core/skill/discovery"
import { Global } from "@opencode/util/global"
import { tmpdir } from "../fixture/tmpdir"
import { it } from "../lib/effect"

const KEY = "sey_member_key"

describe("Library skills from the console", () => {
  it.effect("the default provider config adds the console's skills, and only with a key", () =>
    Effect.sync(() => {
      const withKey = JSON.parse(Paraframes.providerDocument({ PARAFRAMES_MODEL_BASE_URL: "http://127.0.0.1:8787/v1", PARAFRAMES_MODEL_API_KEY: KEY }) ?? "{}")
      expect(withKey.skills).toEqual(["http://127.0.0.1:8787/seyali/v1/skills/"])
      const withoutKey = JSON.parse(Paraframes.providerDocument({ PARAFRAMES_MODEL_BASE_URL: "http://127.0.0.1:8787/v1" }) ?? "{}")
      expect(withoutKey.skills).toBeUndefined()
      expect(Paraframes.consoleAuthorization("http://127.0.0.1:8787/seyali/v1/skills/index.json", { PARAFRAMES_MODEL_BASE_URL: "http://127.0.0.1:8787/v1", PARAFRAMES_MODEL_API_KEY: KEY })).toBe(`Bearer ${KEY}`)
      expect(Paraframes.consoleAuthorization("http://127.0.0.1:9999/skills/index.json", { PARAFRAMES_MODEL_BASE_URL: "http://127.0.0.1:8787/v1", PARAFRAMES_MODEL_API_KEY: KEY })).toBeUndefined()
    }),
  )

  it.live("discovery sends the member's key to the console for the index and every file, and downloads the skill", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const seen: { path: string; authorization: string | undefined }[] = []
      const server = yield* NodeHttpServer.make(createServer, { host: "127.0.0.1", port: 0 })
      const origin = new URL(HttpServer.formatAddress(server.address)).origin
      const files: Record<string, string> = {
        "/seyali/v1/skills/index.json": JSON.stringify({ skills: [{ name: "security-scan", version: "sha256:1", files: ["SKILL.md", "secscan.sh"] }] }),
        "/seyali/v1/skills/security-scan/SKILL.md": "---\nname: security-scan\ndescription: Scan\nmodels: [seyali-cyber]\n---\nScan first.\n",
        "/seyali/v1/skills/security-scan/secscan.sh": "#!/bin/sh\n",
      }
      yield* server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, origin)
          const authorization = request.headers["authorization"]
          seen.push({ path: url.pathname, authorization })
          const body = authorization === `Bearer ${KEY}` ? files[url.pathname] : undefined
          return HttpServerResponse.text(body ?? "Not Found", { status: body === undefined ? 401 : 200 })
        }),
      )
      const previous = { base: process.env.PARAFRAMES_MODEL_BASE_URL, key: process.env.PARAFRAMES_MODEL_API_KEY }
      process.env.PARAFRAMES_MODEL_BASE_URL = `${origin}/v1`
      process.env.PARAFRAMES_MODEL_API_KEY = KEY
      const directories = yield* Effect.gen(function* () {
        const discovery = yield* SkillDiscovery.Service
        return yield* discovery.pull(`${origin}/seyali/v1/skills/`)
      }).pipe(
        Effect.provide(AppNodeBuilder.build(SkillDiscovery.node, [Global.node.replace(Global.layerWith({ cache: tmp.path }))])),
        Effect.ensuring(
          Effect.sync(() => {
            if (previous.base === undefined) delete process.env.PARAFRAMES_MODEL_BASE_URL
            else process.env.PARAFRAMES_MODEL_BASE_URL = previous.base
            if (previous.key === undefined) delete process.env.PARAFRAMES_MODEL_API_KEY
            else process.env.PARAFRAMES_MODEL_API_KEY = previous.key
          }),
        ),
      )
      expect(directories).toHaveLength(1)
      expect(seen.map((entry) => entry.path).toSorted()).toEqual(Object.keys(files).toSorted())
      expect(seen.every((entry) => entry.authorization === `Bearer ${KEY}`)).toBe(true)
    }),
  )
})
