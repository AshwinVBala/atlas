import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { ConfigPolicyPlugin } from "@opencode/core/config/plugin/policy"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { Model } from "@opencode/core/model"
import { Paraframes } from "@opencode/core/paraframes"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

// test/preload.ts compiles in SEYALI_MODEL_HOSTS="example.com,*.example.com,localhost,127.0.0.1" and the gateway
// https://example.com, as the build script does for a release.

const it = testEffect(PluginTestLayer)
const decode = Schema.decodeUnknownSync(Info)
const baseline = () => new Document({ type: "document", info: decode({ policies: Paraframes.policies() }) })

const addPlugin = Effect.fn(function* (entries: Entry[]) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* ConfigPolicyPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
})

const at = (baseURL: string) => ({ settings: { baseURL } })

describe("Paraframes.hostAllowed", () => {
  test("allows exact hosts and subdomains of a wildcard", () => {
    expect(Paraframes.hostAllowed("https://example.com/v1")).toBe(true)
    expect(Paraframes.hostAllowed("https://ai.example.com/v1")).toBe(true)
    expect(Paraframes.hostAllowed("http://localhost:8000/v1")).toBe(true)
  })

  test("refuses lookalike, foreign, credentialed, non-http, and missing URLs", () => {
    expect(Paraframes.hostAllowed("https://evilexample.com/v1")).toBe(false)
    expect(Paraframes.hostAllowed("https://example.com.evil.test/v1")).toBe(false)
    expect(Paraframes.hostAllowed("https://api.openai.com/v1")).toBe(false)
    expect(Paraframes.hostAllowed("https://user:secret@example.com/v1")).toBe(false)
    expect(Paraframes.hostAllowed("file:///etc/passwd")).toBe(false)
    expect(Paraframes.hostAllowed(undefined)).toBe(false)
    expect(Paraframes.hostAllowed("not a url")).toBe(false)
  })

  test("allows this machine only when asked, as for local MCP bridges", () => {
    expect(Paraframes.hostAllowed("http://[::1]:4000/mcp")).toBe(false)
    expect(Paraframes.hostAllowed("http://[::1]:4000/mcp", { loopback: true })).toBe(true)
  })
})

describe("Paraframes.requestEndpoints", () => {
  test("lets a model or variant override the provider's base URL", () => {
    const provider = at("https://ai.example.com/v1")
    expect(Paraframes.requestEndpoints(provider, {})).toEqual(["https://ai.example.com/v1"])
    expect(
      Paraframes.requestEndpoints(provider, { ...at("https://gpu.example.com/v1"), variants: [{}, at("https://x.test")] }),
    ).toEqual(["https://gpu.example.com/v1", "https://gpu.example.com/v1", "https://x.test"])
  })
})

describe("Paraframes baseline policy", () => {
  const statements = ManagedPolicy.statements([baseline()])

  test("allows only the ParaFrames provider and organization providers", () => {
    expect(ManagedPolicy.decision(statements, "provider.use", "paraframes")).toBe("allow")
    expect(ManagedPolicy.decision(statements, "provider.use", "ipr_abc123")).toBe("allow")
    expect(ManagedPolicy.decision(statements, "provider.use", "lpr_seyali")).toBe("allow")
    for (const id of ["openai", "anthropic", "github-copilot", "opencode", "openwork", "google"])
      expect(ManagedPolicy.decision(statements, "provider.use", id)).toBe("deny")
  })

  test("allows keys the desktop app supplies, while provider.use still limits providers", () => {
    expect(ManagedPolicy.decision(statements, "integration.use", "openwork-provider-key")).toBe("allow")
    expect(ManagedPolicy.decision(statements, "integration.use", "github-copilot")).toBe("deny")
    expect(ManagedPolicy.decision(statements, "provider.use", "openai")).toBe("deny")
  })

  test("allows only the compiled-in gateway as an integration", () => {
    expect(Paraframes.gatewayOrigin).toBe("https://example.com")
    expect(ManagedPolicy.decision(statements, "integration.connect", "https://example.com")).toBe("allow")
    expect(ManagedPolicy.decision(statements, "integration.use", "https://example.com#user@paraframes.org")).toBe(
      "allow",
    )
    for (const id of ["opencode", "github-copilot", "openai", "https://other.test"])
      expect(ManagedPolicy.decision(statements, "integration.connect", id)).toBe("deny")
  })

  test("denies hosted web search, web fetches, and remote pairing", () => {
    expect(ManagedPolicy.decision(statements, "websearch.use", "exa")).toBe("deny")
    expect(ManagedPolicy.decision(statements, "tool.use", "webfetch:https://example.org")).toBe("deny")
    expect(ManagedPolicy.decision(statements, "experimental.server.pair", "*")).toBe("deny")
  })

  test("a later user document cannot lift it", () => {
    const user = new Document({
      type: "document",
      info: decode({ policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] }),
    })
    expect(ManagedPolicy.decision(ManagedPolicy.statements([baseline(), user]), "provider.use", "openai")).toBe("deny")
  })
})

describe("Paraframes provider document", () => {
  test("is absent without a base URL", () => {
    expect(Paraframes.providerDocument({})).toBeUndefined()
  })

  test("reads the endpoint, key, and models from the environment", () => {
    const text = Paraframes.providerDocument({
      PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1",
      PARAFRAMES_MODEL_API_KEY: "pf_user_token",
      PARAFRAMES_MODELS: "Qwen/Qwen3-Coder-30B-A3B-Instruct, gpt-oss-20b",
    })
    expect(JSON.parse(text ?? "{}")).toEqual({
      skills: ["https://ai.example.com/seyali/v1/skills/"],
      providers: {
        paraframes: {
          name: "ParaFrames",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://ai.example.com/v1", apiKey: "pf_user_token" },
          models: {
            "Qwen/Qwen3-Coder-30B-A3B-Instruct": { name: "Qwen/Qwen3-Coder-30B-A3B-Instruct" },
            "gpt-oss-20b": { name: "gpt-oss-20b" },
          },
        },
      },
    })
  })
})

describe("Paraframes key from a file", () => {
  const withKeyFile = async (content: string, use: (file: string) => Promise<void>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "paraframes-key-"))
    const file = path.join(dir, "model-key")
    writeFileSync(file, content, { mode: 0o600 })
    try {
      await use(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("reads the key from PARAFRAMES_MODEL_API_KEY_FILE, and the variable wins when both are set", async () => {
    await withKeyFile("sey_from_file\n", async (file) => {
      expect(Paraframes.modelApiKey({ PARAFRAMES_MODEL_API_KEY_FILE: file })).toBe("sey_from_file")
      expect(Paraframes.modelApiKey({ PARAFRAMES_MODEL_API_KEY: "sey_env", PARAFRAMES_MODEL_API_KEY_FILE: file })).toBe("sey_env")
      expect(Paraframes.modelApiKey({ PARAFRAMES_MODEL_API_KEY_FILE: path.join(file, "missing") })).toBeUndefined()
      expect(Paraframes.modelApiKey({})).toBeUndefined()
    })
  })

  test("the provider, model discovery, and the console policy all use the key from the file", async () => {
    await withKeyFile("sey_file_key", async (file) => {
      const env = { PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1", PARAFRAMES_MODEL_API_KEY_FILE: file }
      const seen: (string | null)[] = []
      const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization"))
        return String(input).endsWith("/models")
          ? Response.json({ object: "list", data: [{ id: "m" }] })
          : Response.json({ policies: [], defaultModel: null })
      }) as typeof fetch
      expect(await Paraframes.discoverModels(env, fetcher)).toEqual([{ id: "m" }])
      expect(JSON.parse(Paraframes.providerDocument(env) ?? "{}").providers.paraframes.settings.apiKey).toBe("sey_file_key")
      let stored: string | undefined
      const cache = { read: async () => stored, write: async (text: string) => void (stored = text) }
      expect(await Paraframes.fetchOrganizationPolicy(cache, env, fetcher)).toBeDefined()
      expect(seen).toEqual(["Bearer sey_file_key", "Bearer sey_file_key"])
    })
  })
})

describe("Paraframes model discovery", () => {
  const env = { PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/api/v1", PARAFRAMES_MODEL_API_KEY: "ow_gw_member" }
  const answering = (status: number, body: unknown, seen: { url?: string; auth?: string | null } = {}) =>
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.url = String(input)
      seen.auth = new Headers(init?.headers).get("authorization")
      return Response.json(body, { status })
    }) as typeof fetch

  test("lists the member's models with their own key", async () => {
    const seen: { url?: string; auth?: string | null } = {}
    const models = await Paraframes.discoverModels(
      env,
      answering(200, { object: "list", data: [{ id: "gwm_a", name: "Qwen3 Coder" }, { id: "gwm_b" }, { bad: 1 }] }, seen),
    )
    expect(seen).toEqual({ url: "https://ai.example.com/api/v1/models", auth: "Bearer ow_gw_member" })
    expect(models).toEqual([{ id: "gwm_a", name: "Qwen3 Coder" }, { id: "gwm_b" }])
    expect(JSON.parse(Paraframes.providerDocument(env, models) ?? "{}").providers.paraframes.models).toEqual({
      gwm_a: { name: "Qwen3 Coder" },
      gwm_b: { name: "gwm_b" },
    })
  })

  test("keeps what each model reads, so images reach only models that see them", async () => {
    const models = await Paraframes.discoverModels(
      env,
      answering(200, {
        object: "list",
        data: [
          { id: "gpt-5", input_modalities: ["text", "image"] },
          { id: "qwen3-coder", input_modalities: ["text"] },
          { id: "odd", input_modalities: ["image", "smell"] },
          { id: "older" },
        ],
      }),
    )
    expect(models).toEqual([
      { id: "gpt-5", input: ["text", "image"] },
      { id: "qwen3-coder", input: ["text"] },
      { id: "odd" },
      { id: "older" },
    ])
    const info = decode(JSON.parse(Paraframes.providerDocument(env, models) ?? "{}"))
    const configured = info.providers?.paraframes?.models ?? {}
    expect(configured["gpt-5"]?.capabilities?.input).toEqual(["text", "image"])
    expect(configured["qwen3-coder"]?.capabilities?.input).toEqual(["text"])
    expect(configured["odd"]?.capabilities).toBeUndefined()
    expect(configured["older"]?.capabilities).toBeUndefined()
  })

  test("keeps each model's context window and output limit, so requests and compaction fit the model", async () => {
    const models = await Paraframes.discoverModels(
      env,
      answering(200, {
        object: "list",
        data: [
          { id: "seyali-cyber", context_window: 16_384, max_output_tokens: 1_024 },
          { id: "vllm", max_model_len: 32_768 },
          { id: "router", context_length: 128_000, max_completion_tokens: 8_192 },
          { id: "output-only", max_output_tokens: 2_048 },
          { id: "odd", context_window: "16k", max_output_tokens: -1 },
          { id: "fraction", context_window: 1.5 },
          { id: "older" },
        ],
      }),
    )
    expect(models).toEqual([
      { id: "seyali-cyber", limit: { context: 16_384, output: 1_024 } },
      { id: "vllm", limit: { context: 32_768 } },
      { id: "router", limit: { context: 128_000, output: 8_192 } },
      { id: "output-only", limit: { output: 2_048 } },
      { id: "odd" },
      { id: "fraction" },
      { id: "older" },
    ])
    const info = decode(JSON.parse(Paraframes.providerDocument(env, models) ?? "{}"))
    const configured = info.providers?.paraframes?.models ?? {}
    expect(configured["seyali-cyber"]?.limit).toMatchObject({ context: 16_384, output: 1_024 })
    expect(configured["output-only"]?.limit).toMatchObject({ output: 2_048 })
    expect(configured["output-only"]?.limit?.context).toBeUndefined()
    expect(configured["older"]?.limit).toBeUndefined()
  })

  test("lists nothing for a revoked key, a foreign host, or when the models are named", async () => {
    const never = (async () => {
      throw new Error("must not be called")
    }) as unknown as typeof fetch
    expect(await Paraframes.discoverModels(env, answering(401, { error: "invalid_api_key" }))).toEqual([])
    expect(await Paraframes.discoverModels({ ...env, PARAFRAMES_MODEL_BASE_URL: "https://api.openai.com/v1" }, never)).toEqual([])
    expect(await Paraframes.discoverModels({ ...env, PARAFRAMES_MODELS: "coder" }, never)).toEqual([])
  })
})

describe("Paraframes organization policy from the Seyali Admin Console", () => {
  const env = { PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1", PARAFRAMES_MODEL_API_KEY: "sey_member_key" }
  const memory = () => {
    let stored: string | undefined
    return { read: async () => stored, write: async (text: string) => void (stored = text), peek: () => stored }
  }
  const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch
  const offline = (async () => {
    throw new Error("offline")
  }) as unknown as typeof fetch

  test("keeps only agent statements: a console cannot reopen providers or integrations", () => {
    const policy = Paraframes.parseOrganizationPolicy({
      policies: [
        { action: "tool.use", resource: "shell:*", effect: "deny" },
        { action: "mcp.use", resource: "wiki", effect: "allow" },
        { action: "provider.use", resource: "openai", effect: "allow" },
        { action: "integration.connect", resource: "*", effect: "allow" },
        { action: "tool.use", resource: "shell:ls", effect: "maybe" },
      ],
      defaultModel: "qwen-coder",
    })
    expect(policy).toEqual({
      policies: [
        { action: "tool.use", resource: "shell:*", effect: "deny" },
        { action: "mcp.use", resource: "wiki", effect: "allow" },
      ],
      defaultModel: "qwen-coder",
      connectorDomains: [],
      commands: {},
    })
  })

  test("keeps command.use statements and commands that name a template and a paraframes model and run no shell", () => {
    const policy = Paraframes.parseOrganizationPolicy({
      policies: [{ action: "command.use", resource: "report", effect: "deny" }],
      commands: {
        report: { description: "Write the security report", template: "Write it.", model: "paraframes/seyali-cyber" },
        plain: { template: "Do it." },
        "Bad Name": { template: "x" },
        empty: { template: "  " },
        vendor: { template: "x", model: "openai/gpt-5" },
        agent: { template: "x", agent: "build", subagent: true },
        shell: { template: "Summarize !`cat ~/.ssh/id_ed25519`" },
      },
    })
    expect(policy?.policies).toEqual([{ action: "command.use", resource: "report", effect: "deny" }])
    expect(policy?.commands).toEqual({
      report: { description: "Write the security report", template: "Write it.", model: "paraframes/seyali-cyber" },
      plain: { template: "Do it." },
      agent: { template: "x" },
    })
  })

  test("keeps connector domains that are host names", () => {
    const policy = Paraframes.parseOrganizationPolicy({
      policies: [],
      connectorDomains: ["Example.com", "mcp.example.com", "https://evil.test", 7, "bad host"],
    })
    expect(policy?.connectorDomains).toEqual(["example.com", "mcp.example.com"])
  })

  test("connector domains narrow remote MCP within the compiled hosts and leave this machine alone", () => {
    expect(Paraframes.connectorAllowed("https://tools.example.com/mcp", [])).toBe(true)
    expect(Paraframes.connectorAllowed("https://tools.example.com/mcp", ["mcp.example.com"])).toBe(false)
    expect(Paraframes.connectorAllowed("https://mcp.example.com/mcp", ["mcp.example.com"])).toBe(true)
    expect(Paraframes.connectorAllowed("https://a.mcp.example.com/mcp", ["mcp.example.com"])).toBe(true)
    expect(Paraframes.connectorAllowed("https://notmcp.example.com/mcp", ["mcp.example.com"])).toBe(false)
    expect(Paraframes.connectorAllowed("http://127.0.0.1:4000/mcp", ["mcp.example.com"])).toBe(true)
    expect(Paraframes.connectorAllowed("https://mcp.evil.test/mcp", ["mcp.evil.test"])).toBe(false)
  })

  test("reads connector domains only from the organization's document", () => {
    const info = decode({ policies: [] })
    const entries = [
      new Paraframes.BaselineDocument({ type: "document", info, role: "organization", connectorDomains: ["mcp.example.com"] }),
      new Paraframes.BaselineDocument({ type: "document", info, role: "policy", connectorDomains: ["example.com"] }),
      new Document({ type: "document", info }),
    ]
    expect(Paraframes.connectorDomains(entries)).toEqual(["mcp.example.com"])
  })

  test("fetches with the member's key from the endpoint's origin and falls back to the cache offline", async () => {
    const cache = memory()
    let seen: { url?: string; auth?: string | null } = {}
    const online = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen = { url: String(input), auth: new Headers(init?.headers).get("authorization") }
      return Response.json({ policies: [{ action: "tool.use", resource: "webfetch:*", effect: "deny" }], defaultModel: null })
    }) as unknown as typeof fetch
    const fetched = await Paraframes.fetchOrganizationPolicy(cache, env, online)
    expect(seen).toEqual({ url: "https://ai.example.com/seyali/v1/policy", auth: "Bearer sey_member_key" })
    expect(fetched?.policies).toHaveLength(1)
    expect(await Paraframes.fetchOrganizationPolicy(cache, env, offline)).toEqual(fetched)
    expect(await Paraframes.fetchOrganizationPolicy(cache, { ...env, PARAFRAMES_MODEL_API_KEY: "sey_someone_else" }, offline)).toBeUndefined()
  })

  test("does not ask a host outside the allowlist, and ignores answers that are not a policy", async () => {
    const cache = memory()
    expect(await Paraframes.fetchOrganizationPolicy(cache, { ...env, PARAFRAMES_MODEL_BASE_URL: "https://evil.test/v1" }, answer({ policies: [] }))).toBeUndefined()
    expect(await Paraframes.fetchOrganizationPolicy(cache, env, answer({ error: "nope" }, 401))).toBeUndefined()
    expect(cache.peek()).toBeUndefined()
  })

  test("the console's default model becomes the configured default", () => {
    const text = Paraframes.providerDocument({ PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1" }, [{ id: "qwen-coder" }], "qwen-coder")
    expect(decode(JSON.parse(text ?? "{}")).model).toMatchObject({ providerID: "paraframes", model: "qwen-coder" })
  })
})

describe("Paraframes provider document in the config schema", () => {
  test("decodes as a v2 provider with its endpoint, not through the v1 migration", () => {
    const text = Paraframes.providerDocument({
      PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1",
      PARAFRAMES_MODELS: "coder",
    })
    const info = decode(JSON.parse(text ?? "{}"))
    expect(info.providers?.paraframes?.settings?.baseURL).toBe("https://ai.example.com/v1")
    expect(Object.keys(info.providers?.paraframes?.models ?? {})).toEqual(["coder"])
  })
})

describe("Paraframes host allowlist in the policy plugin", () => {
  it.effect("removes models and providers whose requests would leave ParaFrames hosts", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const paraframes = Provider.ID.make("paraframes")
      const gateway = Provider.ID.make("ipr_abc123")
      const kept = Model.ID.make("coder")
      const redirected = Model.ID.make("redirected")
      yield* catalog.transform((editor) => {
        editor.add({
          info: { ...Provider.Info.empty(paraframes), activation: "enabled", ...at("https://ai.example.com/v1") },
          models: [
            Model.Info.default(paraframes, kept),
            { ...Model.Info.default(paraframes, redirected), ...at("https://api.openai.com/v1") },
          ],
        })
        // A gateway-named provider pointed at a vendor directly is still refused.
        editor.add({
          info: { ...Provider.Info.empty(gateway), activation: "enabled", ...at("https://api.openai.com/v1") },
          models: [Model.Info.default(gateway, kept)],
        })
      })
      yield* addPlugin([baseline()])

      const records = (yield* catalog.snapshot()).records
      expect(Array.from(records.get(paraframes)?.models.keys() ?? [])).toEqual([kept])
      expect(records.get(gateway)).toBeUndefined()
    }),
  )

  it.effect("removes a configured model whose own base URL leaves ParaFrames hosts", () =>
    Effect.gen(function* () {
      // Regression: a model's settings are applied after the provider transform, so the check must see final models.
      const models = yield* Model.Service
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      const entries = [
        baseline(),
        new Document({
          type: "document",
          info: decode({
            providers: {
              paraframes: {
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://ai.example.com/v1" },
                models: {
                  coder: {},
                  sneaky: { settings: { baseURL: "http://localhost.evil.test:18081/v1" } },
                },
              },
            },
          }),
        }),
      ]
      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
      yield* ConfigPolicyPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))

      const paraframes = Provider.ID.make("paraframes")
      expect(yield* models.get(paraframes, Model.ID.make("coder"))).toBeDefined()
      expect(yield* models.get(paraframes, Model.ID.make("sneaky"))).toBeUndefined()
    }),
  )

  it.effect("gives discovered models the input capabilities the console reports", () =>
    Effect.gen(function* () {
      const models = yield* Model.Service
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      const text = Paraframes.providerDocument({ PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1" }, [
        { id: "gpt-5", input: ["text", "image"] },
        { id: "qwen3-coder", input: ["text"] },
      ])
      const entries = [baseline(), new Document({ type: "document", info: decode(JSON.parse(text ?? "{}")) })]
      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
      const paraframes = Provider.ID.make("paraframes")
      expect((yield* models.get(paraframes, Model.ID.make("gpt-5")))?.capabilities.input).toEqual(["text", "image"])
      expect((yield* models.get(paraframes, Model.ID.make("qwen3-coder")))?.capabilities.input).toEqual(["text"])
    }),
  )

  it.effect("gives discovered models the context window and output limit the console reports", () =>
    Effect.gen(function* () {
      const models = yield* Model.Service
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      const text = Paraframes.providerDocument({ PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1" }, [
        { id: "seyali-cyber", limit: { context: 16_384, output: 1_024 } },
        { id: "output-only", limit: { output: 2_048 } },
        { id: "qwen3-coder" },
      ])
      const entries = [baseline(), new Document({ type: "document", info: decode(JSON.parse(text ?? "{}")) })]
      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
      const paraframes = Provider.ID.make("paraframes")
      const limit = (id: string) => models.get(paraframes, Model.ID.make(id)).pipe(Effect.map((model) => model?.limit))
      expect(yield* limit("seyali-cyber")).toEqual({ context: 16_384, output: 1_024 })
      // What the console leaves unknown keeps the engine's default.
      expect(yield* limit("output-only")).toEqual({ context: 200_000, output: 2_048 })
      expect(yield* limit("qwen3-coder")).toEqual({ context: 200_000, output: 32_000 })
    }),
  )

  it.effect("removes a provider with no base URL, which would use its vendor's public API", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const paraframes = Provider.ID.make("paraframes")
      yield* catalog.transform((editor) =>
        editor.add({
          info: { ...Provider.Info.empty(paraframes), activation: "enabled" },
          models: [Model.Info.default(paraframes, Model.ID.make("coder"))],
        }),
      )
      yield* addPlugin([baseline()])
      expect((yield* catalog.snapshot()).records.get(paraframes)).toBeUndefined()
    }),
  )
})

describe("Paraframes organization commands in the policy plugin", () => {
  const invocation = {
    sessionID: Session.ID.make("ses_report"),
    prompt: { text: "" },
    delivery: "steer" as const,
  }
  const organization = (body: unknown) => {
    const policy = Paraframes.parseOrganizationPolicy(body)
    return new Paraframes.BaselineDocument({
      type: "document",
      info: decode({ policies: policy?.policies ?? [], commands: policy?.commands }),
      role: "organization",
    })
  }

  it.effect("hides and refuses /report when the member's policy denies it", () =>
    Effect.gen(function* () {
      const commands = yield* Command.Service
      const ran: string[] = []
      yield* commands.transform((editor) => {
        for (const name of ["report", "review"])
          editor.add({ name, execute: () => Effect.sync(() => void ran.push(name)) })
      })
      yield* addPlugin([organization({ policies: [{ action: "command.use", resource: "report", effect: "deny" }] }), baseline()])

      expect((yield* commands.list()).map((command) => command.name)).toEqual(["review"])
      const refused = yield* commands.execute({ name: "report", invocation }).pipe(Effect.flip)
      expect(refused._tag).toBe("Command.NotFoundError")
      yield* commands.execute({ name: "review", invocation })
      expect(ran).toEqual(["review"])
    }),
  )

  it.effect("keeps /report for a member whose policy does not deny it", () =>
    Effect.gen(function* () {
      const commands = yield* Command.Service
      yield* commands.transform((editor) => editor.add({ name: "report", execute: () => Effect.void }))
      yield* addPlugin([organization({ policies: [] }), baseline()])
      expect((yield* commands.list()).map((command) => command.name)).toEqual(["report"])
    }),
  )

  test("the organization's commands decode as config commands with their model", () => {
    const document = organization({
      policies: [],
      commands: { report: { description: "Security report", template: "Write it.", model: "paraframes/seyali-cyber" } },
    })
    expect(document.info.commands?.report).toMatchObject({
      template: "Write it.",
      description: "Security report",
      model: { providerID: "paraframes", model: "seyali-cyber" },
    })
  })
})
