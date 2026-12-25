import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { migrate } from "../src/db.ts"
import { listProviders } from "../src/providers.ts"
import { setup } from "./helpers.ts"

const OPENAI = "https://api.openai.test/v1"
const VERTEX = "https://us-central1-aiplatform.googleapis.com/v1/projects/paraframes-ai/locations/us-central1/endpoints/openapi"
const TOKEN_URI = "https://oauth2.test/token"

function vendors(t: ReturnType<typeof setup>) {
  t.network.handlers.push((url, init, body) => {
    if (url === `${OPENAI}/models`) return Response.json({ object: "list", data: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] })
    if (url === `${OPENAI}/chat/completions` || url === `${VERTEX}/chat/completions`) {
      const model = String((body as { model?: unknown }).model)
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: `reply from ${model}` } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
    }
    if (url === TOKEN_URI) {
      const form = new URLSearchParams(String(init.body))
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" || !form.get("assertion")?.split(".")[2]) return new Response("bad", { status: 400 })
      return Response.json({ access_token: "vertex-token", expires_in: 3600 })
    }
    return undefined
  })
}

function serviceAccount() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return JSON.stringify({
    client_email: "seyali@paraframes-ai.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: TOKEN_URI,
  })
}

test("routes each model to the provider that offers it, with that provider's key and model name", async () => {
  const t = setup()
  vendors(t)
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai", prefix: "openai" })
  const dev = t.member("dev@paraframes.org")

  const listed = (await (await t.guard(dev.key, "/models")).json()) as { data: { id: string; owned_by: string }[] }
  assert.deepEqual(
    listed.data.map((model) => `${model.owned_by}:${model.id}`),
    ["Upstream:qwen-coder", "Upstream:gpt-5", "Upstream:claude-opus", "OpenAI:openai/gpt-5", "OpenAI:openai/gpt-5-mini"],
  )

  const local = await t.guard(dev.key, "/chat/completions", { model: "qwen-coder", messages: [{ role: "user", content: "hi" }] })
  assert.equal(local.status, 200)
  const vendor = await t.guard(dev.key, "/chat/completions", { model: "openai/gpt-5-mini", messages: [{ role: "user", content: "hi" }] })
  assert.equal(((await vendor.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content, "reply from gpt-5-mini")
  const call = t.network.calls.findLast((item) => item.url === `${OPENAI}/chat/completions`)
  assert.equal(call?.headers.authorization, "Bearer sk-openai", "each provider gets its own key")
  assert.equal((call?.body as { model: string }).model, "gpt-5-mini", "the prefix is removed before forwarding")

  const unknown = await t.guard(dev.key, "/chat/completions", { model: "mystery-model", messages: [] })
  assert.equal(unknown.status, 404)
})

test("model access rules apply across providers, and the order decides which provider serves a shared name", async () => {
  const t = setup()
  vendors(t)
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai" })
  await t.admin("PUT", "/policies/models", { premium: ["gpt-*"] })
  const intern = t.member("intern@paraframes.org")
  const listed = (await (await t.guard(intern.key, "/models")).json()) as { data: { id: string; owned_by: string }[] }
  assert.deepEqual(listed.data.map((model) => model.id), ["qwen-coder", "claude-opus"], "premium models are hidden from standard seats")

  const premium = t.member("lead@paraframes.org", { seatTier: "premium" })
  await t.guard(premium.key, "/chat/completions", { model: "gpt-5", messages: [] })
  assert.ok(t.network.upstreamCalls().some((call) => call.url.endsWith("/chat/completions")), "gpt-5 goes to the first provider that lists it")
})

test("Vertex AI providers sign in with the service account and reuse the access token", async () => {
  const t = setup()
  vendors(t)
  const created = await t.admin("POST", "/providers", {
    name: "Gemini",
    kind: "vertex",
    vertex: { project: "paraframes-ai", location: "us-central1", serviceAccount: serviceAccount() },
    models: ["google/gemini-2.5-pro"],
  })
  assert.equal(created.status, 201)
  const provider = ((await created.json()) as { provider: { vertex: { serviceAccount: string } } }).provider
  assert.equal(provider.vertex.serviceAccount, "set", "the key is never returned")

  const dev = t.member("dev@paraframes.org")
  for (let turn = 0; turn < 2; turn++) {
    const reply = await t.guard(dev.key, "/chat/completions", { model: "google/gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] })
    assert.equal(reply.status, 200)
  }
  const calls = t.network.calls.filter((call) => call.url === `${VERTEX}/chat/completions`)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call) => call.headers.authorization === "Bearer vertex-token"))
  assert.equal(t.network.calls.filter((call) => call.url === TOKEN_URI).length, 1, "one token for both requests")

  const missingModels = await t.admin("POST", "/providers", { name: "Bad", kind: "vertex", vertex: { project: "paraframes-ai", serviceAccount: serviceAccount() } })
  assert.equal(missingModels.status, 400)
})

test("an unreachable provider does not hide the others, and its test says why", async () => {
  const t = setup()
  const created = await t.admin("POST", "/providers", { name: "Down", kind: "openai", baseURL: "https://down.test/v1", apiKey: "x" })
  const { provider } = (await created.json()) as { provider: { id: string } }
  const dev = t.member("dev@paraframes.org")
  const listed = (await (await t.guard(dev.key, "/models")).json()) as { data: { id: string }[] }
  assert.equal(listed.data.length, 3)
  const tested = (await (await t.admin("POST", `/providers/${provider.id}/test`)).json()) as { ok: boolean; message: string }
  assert.equal(tested.ok, false)
  assert.match(tested.message, /Down did not list its models \(404\)/)
})

test("an existing single model endpoint becomes the first provider on upgrade, keeping its key", () => {
  const db = new DatabaseSync(":memory:")
  migrate(db, 2)
  db.prepare("INSERT INTO settings (key, value) VALUES ('org', ?)").run(
    JSON.stringify({ orgName: "ParaFrames", upstream: { baseURL: "http://127.0.0.1:8000/v1", apiKey: "vllm-key" } }),
  )
  migrate(db)
  const [provider] = listProviders(db)
  assert.equal(provider?.name, "Model endpoint")
  assert.equal(provider?.baseURL, "http://127.0.0.1:8000/v1")
  assert.equal(provider?.apiKey, "vllm-key")
  const settings = db.prepare("SELECT value FROM settings WHERE key = 'org'").get() as { value: string }
  assert.equal(JSON.parse(settings.value).upstream, undefined)
})

test("a provider that never answers costs at most the discovery limit and doesn't hide the others", async () => {
  const t = setup()
  vendors(t)
  t.network.handlers.push((url, init) =>
    url === "https://slow.test/v1/models"
      ? new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
      : undefined,
  )
  await t.admin("POST", "/providers", { name: "Slow", kind: "openai", baseURL: "https://slow.test/v1", apiKey: "sk-slow", prefix: "slow" })
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai", prefix: "openai" })
  const dev = t.member("dev@paraframes.org")

  const started = Date.now()
  const listed = (await (await t.guard(dev.key, "/models")).json()) as { data: { id: string }[] }
  assert.ok(Date.now() - started < 6_000, "providers are asked in parallel, each with a time limit")
  assert.ok(listed.data.some((model) => model.id === "openai/gpt-5"))
  assert.ok(listed.data.some((model) => model.id === "qwen-coder"))
  const catalog = (await (await t.admin("GET", "/providers/catalog")).json()) as { failures: { provider: string; message: string }[] }
  assert.deepEqual(catalog.failures, [{ provider: "Slow", message: "Slow took too long to list its models" }])
})

test("a list older than a minute is served at once and refreshed behind, and a failed refresh keeps it", async (context) => {
  const t = setup()
  let openaiUp = true
  t.network.handlers.push((url) => {
    if (url !== `${OPENAI}/models`) return undefined
    return openaiUp ? Response.json({ object: "list", data: [{ id: "gpt-5" }] }) : new Response("down", { status: 503 })
  })
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai", prefix: "openai" })
  const dev = t.member("dev@paraframes.org")
  const ids = async () => ((await (await t.guard(dev.key, "/models")).json()) as { data: { id: string }[] }).data.map((model) => model.id)
  assert.ok((await ids()).includes("openai/gpt-5"))

  context.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  context.mock.timers.tick(61_000)
  openaiUp = false
  assert.ok((await ids()).includes("openai/gpt-5"), "the stale list answers without waiting on the provider")
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok((await ids()).includes("openai/gpt-5"), "a failed refresh keeps the last good list")
  const asked = t.network.calls.filter((call) => call.url === `${OPENAI}/models`).length
  assert.ok(asked >= 2, "the stale list was refreshed in the background")
})

test("a provider can leave out request fields it refuses, and only that provider", async () => {
  const t = setup()
  vendors(t)
  const created = (await (await t.admin("POST", "/providers", { name: "Cyber", kind: "openai", baseURL: OPENAI, apiKey: "sk-cyber", prefix: "cyber", models: ["gpt-5"] })).json()) as { provider: { id: string } }
  const patched = await t.admin("PATCH", `/providers/${created.provider.id}`, { omitFields: ["reasoning_effort", "temperature"] })
  assert.equal(patched.status, 200)
  assert.equal((await t.admin("PATCH", `/providers/${created.provider.id}`, { omitFields: ["model"] })).status, 400, "only optional request fields can be left out")
  const dev = t.member("dev@paraframes.org")
  const request = { messages: [{ role: "user", content: "hi" }], reasoning_effort: "medium", temperature: 0.2, max_tokens: 20, tools: [] }

  assert.equal((await t.guard(dev.key, "/chat/completions", { model: "cyber/gpt-5", ...request })).status, 200)
  const sent = t.network.calls.findLast((item) => item.url === `${OPENAI}/chat/completions`)?.body as Record<string, unknown>
  assert.deepEqual(["reasoning_effort" in sent, "temperature" in sent, sent.max_tokens, sent.model], [false, false, 20, "gpt-5"])

  await t.guard(dev.key, "/chat/completions", { model: "qwen-coder", ...request })
  const other = t.network.calls.findLast((item) => item.url.endsWith("/chat/completions") && item.url !== `${OPENAI}/chat/completions`)?.body as Record<string, unknown>
  assert.deepEqual([other.reasoning_effort, other.temperature], ["medium", 0.2], "other providers get the request as sent")
})

async function cyber(t: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) {
  vendors(t)
  const created = (await (await t.admin("POST", "/providers", { name: "Cyber", kind: "openai", baseURL: OPENAI, apiKey: "sk-cyber", prefix: "cyber", models: ["seyali-cyber", "gpt-5"], ...extra })).json()) as { provider: { id: string } }
  return created.provider.id
}

const LIMITS = { "seyali-cyber": { context: 16384, output: 1024 } }

test("an owner sets a model's context window and output limit, and Guard and the desktop provider list publish them", async () => {
  const t = setup()
  const id = await cyber(t)
  const patched = await t.admin("PATCH", `/providers/${id}`, { modelLimits: LIMITS })
  assert.equal(patched.status, 200)
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string; detail: unknown }[] }
  assert.deepEqual(audit.data.findLast((row) => row.action === "provider.updated")?.detail, { id, enabled: true, imageInput: {}, modelLimits: LIMITS, omitFields: [], retention: { kind: "provider", days: null } })
  const dev = t.member("dev@paraframes.org")

  type Listed = { data: { id: string; context_window?: number; max_output_tokens?: number }[] }
  const listed = (await (await t.guard(dev.key, "/models")).json()) as Listed
  const published = Object.fromEntries(listed.data.filter((model) => model.id.startsWith("cyber/")).map((model) => [model.id, [model.context_window, model.max_output_tokens]]))
  assert.deepEqual(published, { "cyber/seyali-cyber": [16384, 1024], "cyber/gpt-5": [undefined, undefined] }, "a model without limits publishes none")

  const catalog = (await (await t.admin("GET", "/providers/catalog")).json()) as { models: { id: string; context: number | null; output: number | null }[] }
  assert.deepEqual(catalog.models.filter((model) => model.id.startsWith("cyber/")).map((model) => [model.id, model.context, model.output]), [["cyber/seyali-cyber", 16384, 1024], ["cyber/gpt-5", null, null]])

  const desktop = await t.app.request("/api/den/v1/llm-providers", { headers: { authorization: `Bearer ${dev.key}`, "x-openwork-org-id": "org_seyali" } })
  const body = (await desktop.json()) as { llmProviders: { models: { id: string; config: { limit?: { context?: number; output?: number } } }[] }[] }
  const limits = Object.fromEntries((body.llmProviders[0]?.models ?? []).filter((model) => model.id.startsWith("cyber/")).map((model) => [model.id, model.config.limit]))
  assert.deepEqual(limits, { "cyber/seyali-cyber": { context: 16384, output: 1024 }, "cyber/gpt-5": undefined })

  await t.admin("PATCH", `/providers/${id}`, { modelLimits: { "seyali-cyber": { context: null, output: 2048 } } })
  const partial = (await (await t.guard(dev.key, "/models")).json()) as Listed
  const model = partial.data.find((item) => item.id === "cyber/seyali-cyber")
  assert.deepEqual([model?.context_window, model?.max_output_tokens], [undefined, 2048], "a limit left empty is unknown")
})

test("model limits must be whole token counts, with the output less than the context window", async () => {
  const t = setup()
  const id = await cyber(t)
  const patch = (limits: unknown) => t.admin("PATCH", `/providers/${id}`, { modelLimits: { "seyali-cyber": limits } })
  assert.equal((await patch({ context: 16384, output: 16384 })).status, 400, "output as large as the window")
  assert.equal((await patch({ context: 16384, output: 20000 })).status, 400, "output above the window")
  assert.equal((await patch({ context: 512, output: 100 })).status, 400, "a window under 1024 tokens")
  assert.equal((await patch({ context: 16384, output: 0 })).status, 400, "no output at all")
  assert.equal((await patch({ context: 16384.5, output: 1024 })).status, 400, "a fraction of a token")
  assert.equal((await patch({ context: "16k", output: 1024 })).status, 400, "not a number")
  assert.equal((await patch({ context: 16384, output: 1024 })).status, 200)
  assert.equal((await patch({ output: 1024 })).status, 200, "a window left out is unknown")
  assert.equal((await t.admin("PATCH", `/providers/${id}`, { modelLimits: LIMITS }, t.member("member@paraframes.org").key)).status, 401, "a personal key cannot change limits")
})

test("Guard holds every request to a model at its output limit and leaves other models alone", async () => {
  const t = setup()
  const id = await cyber(t)
  await t.admin("PATCH", `/providers/${id}`, { modelLimits: LIMITS })
  const dev = t.member("dev@paraframes.org")
  const sent = async (model: string, request: Record<string, unknown>) => {
    const response = await t.guard(dev.key, "/chat/completions", { model, messages: [{ role: "user", content: "hi" }], ...request })
    assert.equal(response.status, 200)
    const body = t.network.calls.findLast((item) => item.url === `${OPENAI}/chat/completions`)?.body as Record<string, unknown>
    return [body.max_tokens, body.max_completion_tokens]
  }

  assert.deepEqual(await sent("cyber/seyali-cyber", { max_completion_tokens: 32000 }), [undefined, 1024], "the engine's 32000 is lowered to the limit")
  assert.deepEqual(await sent("cyber/seyali-cyber", { max_tokens: 32000 }), [1024, undefined])
  assert.deepEqual(await sent("cyber/seyali-cyber", { max_tokens: 32000, max_completion_tokens: 600 }), [600, 600], "both fields get the smallest ask")
  assert.deepEqual(await sent("cyber/seyali-cyber", { max_tokens: 300 }), [300, undefined], "a smaller ask is kept")
  assert.deepEqual(await sent("cyber/seyali-cyber", {}), [1024, undefined], "a request with no limit gets the model's")
  assert.deepEqual(await sent("cyber/seyali-cyber", { max_tokens: null }), [1024, undefined])
  assert.deepEqual(await sent("cyber/gpt-5", { max_completion_tokens: 32000 }), [undefined, 32000], "a model without limits gets the request as sent")
  assert.deepEqual(await sent("cyber/gpt-5", {}), [undefined, undefined])
})

test("the output limit goes in a field the provider accepts", async () => {
  const t = setup()
  const id = await cyber(t)
  const dev = t.member("dev@paraframes.org")
  const sent = async (omitFields: string[], request: Record<string, unknown>) => {
    assert.equal((await t.admin("PATCH", `/providers/${id}`, { modelLimits: LIMITS, omitFields })).status, 200)
    await t.guard(dev.key, "/chat/completions", { model: "cyber/seyali-cyber", messages: [{ role: "user", content: "hi" }], ...request })
    const body = t.network.calls.findLast((item) => item.url === `${OPENAI}/chat/completions`)?.body as Record<string, unknown>
    return ["max_tokens" in body, "max_completion_tokens" in body, body.max_tokens ?? body.max_completion_tokens]
  }
  assert.deepEqual(await sent(["max_tokens"], {}), [false, true, 1024], "max_tokens is refused, so the limit goes in max_completion_tokens")
  assert.deepEqual(await sent(["max_tokens"], { max_tokens: 32000 }), [false, true, 1024])
  assert.deepEqual(await sent(["max_completion_tokens"], { max_completion_tokens: 32000 }), [true, false, 1024], "the engine's field is refused, so its ask moves to max_tokens")
  assert.deepEqual(await sent(["max_completion_tokens"], { max_completion_tokens: 300 }), [true, false, 300])
  assert.deepEqual(await sent(["max_tokens", "max_completion_tokens"], { max_tokens: 32000 }), [false, false, undefined], "a provider that refuses both gets neither")
})

test("OpenAI's Responses API gets the output limit as max_output_tokens", async () => {
  const t = setup()
  t.network.handlers.push((url) => (url === "https://api.openai.com/v1/responses" ? Response.json({ error: { message: "stop here" } }, { status: 400 }) : undefined))
  const created = (await (await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: "https://api.openai.com/v1", apiKey: "sk-openai", prefix: "openai", models: ["gpt-6.2-sol"], modelLimits: { "gpt-6.2-sol": { context: 400000, output: 8000 } } })).json()) as { provider: { id: string } }
  assert.ok(created.provider.id)
  const dev = t.member("dev@paraframes.org")
  const asked = async (request: Record<string, unknown>) => {
    await t.guard(dev.key, "/chat/completions", { model: "openai/gpt-6.2-sol", messages: [{ role: "user", content: "hi" }], ...request })
    return (t.network.calls.findLast((item) => item.url === "https://api.openai.com/v1/responses")?.body as Record<string, unknown>).max_output_tokens
  }
  assert.equal(await asked({ max_completion_tokens: 32000 }), 8000)
  assert.equal(await asked({}), 8000)
  assert.equal(await asked({ max_tokens: 500 }), 500)
})
