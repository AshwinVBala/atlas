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
