import assert from "node:assert/strict"
import { test } from "node:test"
import { createProvider } from "../src/providers.ts"
import { get, items, PLATFORM_UPSTREAM, platformSetup, type PlatformSetup } from "./platform-helpers.ts"

const OPENAI_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.6-cyber",
  "gpt-5.4-mini",
]

function withOpenAI(t: PlatformSetup) {
  createProvider(t.platform.platformDb, {
    name: "OpenAI",
    kind: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKey: "sk-platform",
    prefix: "openai",
    models: OPENAI_MODELS,
    credits: Object.fromEntries(OPENAI_MODELS.map((id) => [id, { input: 1, output: 2 }])),
  })
}

async function openaiModels(t: PlatformSetup, key: string) {
  const listed = await t.publicCall("GET", "/v1/models", { bearer: key })
  assert.equal(listed.status, 200, listed.text)
  return items(listed.body, "data")
    .map((model) => String(get(model, "id")))
    .filter((id) => id.startsWith("openai/") && OPENAI_MODELS.includes(id.slice("openai/".length)))
    .sort()
}

const ask = (t: PlatformSetup, key: string, body: Record<string, unknown>) => t.publicCall("POST", "/v1/chat/completions", { bearer: key, body })

test("each personal plan offers its OpenAI models through the openai prefix, and refuses the rest", async () => {
  const t = platformSetup()
  withOpenAI(t)
  const free = t.customer("free", "free")
  const plus = t.customer("plus", "plus")
  const pro = t.customer("pro", "pro")

  assert.deepEqual(await openaiModels(t, free.colleagueKey), ["openai/gpt-5.6-luna", "openai/gpt-6-luna"])
  assert.deepEqual(await openaiModels(t, plus.colleagueKey), [
    "openai/gpt-5.4-mini",
    "openai/gpt-5.6-luna",
    "openai/gpt-5.6-sol",
    "openai/gpt-5.6-terra",
    "openai/gpt-6-luna",
    "openai/gpt-6.1-terra",
    "openai/gpt-6.2-sol",
  ])
  assert.ok((await openaiModels(t, pro.colleagueKey)).includes("openai/gpt-6.3-astra"), "Pro offers every OpenAI model")

  const before = t.network.calls.length
  for (const model of ["openai/gpt-5.4-mini", "openai/gpt-6.2-sol"])
    assert.equal((await ask(t, free.colleagueKey, { model, messages: [{ role: "user", content: "hi" }] })).status, 404, `Free refuses ${model}`)
  for (const model of ["openai/gpt-6.3-astra", "openai/gpt-5.6-cyber"])
    assert.equal((await ask(t, plus.colleagueKey, { model, messages: [{ role: "user", content: "hi" }] })).status, 404, `Plus refuses ${model}`)
  assert.equal(t.network.calls.slice(before).filter((call) => call.url.startsWith("https://api.openai.com")).length, 0, "refused models never reach OpenAI")
  t.platform.close()
})

test("a customer cannot choose the service tier on a platform model, but an organization's own provider keeps it", async () => {
  const t = platformSetup()
  const free = t.customer("free", "free")
  const reply = await ask(t, free.colleagueKey, { model: "qwen3-coder-30b", service_tier: "priority", messages: [{ role: "user", content: "hi" }] })
  assert.equal(reply.status, 200, reply.text)
  const sent = t.network.calls.findLast((call) => call.url === `${PLATFORM_UPSTREAM}/chat/completions`)
  assert.ok(sent, "the platform model was called")
  assert.equal(get(sent.body, "service_tier"), undefined, "the platform provider never sees the requested tier")

  const ent = t.customer("ent", "enterprise")
  t.network.handlers.unshift((url) => {
    if (url === "https://models.ent.example/v1/models") return Response.json({ data: [{ id: "own-model" }] })
    if (url === "https://models.ent.example/v1/chat/completions")
      return Response.json({ id: "o1", choices: [{ index: 0, message: { role: "assistant", content: "own reply" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    return undefined
  })
  const created = await t.publicCall("POST", "/api/v1/providers", { bearer: ent.credentials.admin, body: { name: "Own", kind: "openai", baseURL: "https://models.ent.example/v1", apiKey: "own-key" } })
  assert.equal(created.status, 201, created.text)
  const own = await ask(t, ent.colleagueKey, { model: "own-model", service_tier: "flex", messages: [{ role: "user", content: "hi" }] })
  assert.equal(own.status, 200, own.text)
  const ownSent = t.network.calls.findLast((call) => call.url === "https://models.ent.example/v1/chat/completions")
  assert.equal(get(ownSent?.body, "service_tier"), "flex", "the organization's own provider gets the tier it asked for")
  t.platform.close()
})
