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

test("OpenAI's API gets the output limit as max_completion_tokens, other providers keep max_tokens", async () => {
  const t = setup()
  const real = "https://api.openai.com/v1"
  t.network.handlers.push((url) =>
    url === `${real}/chat/completions` ? Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) : undefined,
  )
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: real, apiKey: "sk-openai", prefix: "openai", models: ["gpt-6.2-sol"] })
  const dev = t.member("dev@paraframes.org")

  assert.equal((await t.guard(dev.key, "/chat/completions", { model: "openai/gpt-6.2-sol", max_tokens: 1600, messages: [{ role: "user", content: "hi" }] })).status, 200)
  const sent = t.network.calls.findLast((item) => item.url === `${real}/chat/completions`)?.body as Record<string, unknown>
  assert.equal(sent.max_completion_tokens, 1600)
  assert.equal("max_tokens" in sent, false)

  await t.guard(dev.key, "/chat/completions", { model: "openai/gpt-6.2-sol", max_tokens: 50, max_completion_tokens: 900, messages: [] })
  const both = t.network.calls.findLast((item) => item.url === `${real}/chat/completions`)?.body as Record<string, unknown>
  assert.deepEqual([both.max_completion_tokens, "max_tokens" in both], [900, false], "an explicit max_completion_tokens wins")

  await t.guard(dev.key, "/chat/completions", { model: "qwen-coder", max_tokens: 1600, messages: [{ role: "user", content: "hi" }] })
  const local = t.network.calls.findLast((item) => item.url.endsWith("/chat/completions") && item.url !== `${real}/chat/completions`)?.body as Record<string, unknown>
  assert.deepEqual([local.max_tokens, "max_completion_tokens" in local], [1600, false])
})
