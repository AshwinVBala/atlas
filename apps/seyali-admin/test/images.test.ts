import assert from "node:assert/strict"
import { test } from "node:test"
import { flushSiem } from "../src/events.ts"
import { withoutMedia } from "../src/media-placeholders.ts"
import { imagesByDefault } from "../src/providers.ts"
import { DLP, setup, SIEM } from "./helpers.ts"

const PNG = Buffer.alloc(3000, 7).toString("base64")
const OPENAI = "https://api.openai.com/v1"

function withImage(model: string) {
  return {
    model,
    messages: [
      { role: "user", content: [{ type: "text", text: "What is in this screenshot?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } }] },
    ],
  }
}

type Listed = { data: { id: string; input_modalities: string[] }[] }

test("OpenAI's vision families accept images by default; other models do not", () => {
  for (const id of ["gpt-4o", "gpt-4o-mini", "gpt-4.1-nano", "gpt-5", "gpt-5-codex", "openai/gpt-6.2-sol", "GPT-5"]) assert.equal(imagesByDefault(id), true, id)
  for (const id of ["qwen3-coder", "qwen-coder", "gpt-oss-20b", "gpt-4", "claude-opus", "llama-3.3-70b", ""]) assert.equal(imagesByDefault(id), false, id)
})

test("Guard's model list says which models read images, and an owner can change it per model", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  const listed = async () => {
    const body = (await (await t.guard(dev.key, "/models")).json()) as Listed
    return Object.fromEntries(body.data.map((model) => [model.id, model.input_modalities]))
  }
  assert.deepEqual(await listed(), { "qwen-coder": ["text"], "gpt-5": ["text", "image"], "claude-opus": ["text"] })

  const { providers } = (await (await t.admin("GET", "/providers")).json()) as { providers: { id: string }[] }
  const provider = providers[0]?.id ?? ""
  const updated = await t.admin("PATCH", `/providers/${provider}`, { imageInput: { "claude-opus": true, "gpt-5": false } })
  assert.equal(updated.status, 200)
  assert.deepEqual(await listed(), { "qwen-coder": ["text"], "gpt-5": ["text"], "claude-opus": ["text", "image"] })

  const catalog = (await (await t.admin("GET", "/providers/catalog")).json()) as { models: { id: string; upstream: string; images: boolean; imagesSetByAdmin: boolean }[] }
  assert.deepEqual(
    catalog.models.map((model) => [model.id, model.upstream, model.images, model.imagesSetByAdmin]),
    [["qwen-coder", "qwen-coder", false, false], ["gpt-5", "gpt-5", false, true], ["claude-opus", "claude-opus", true, true]],
  )
  const member = t.member("member@paraframes.org")
  assert.equal((await t.admin("PATCH", `/providers/${provider}`, { imageInput: { "qwen-coder": true } }, member.key)).status, 401, "a personal key cannot change providers")
})

test("the desktop app's provider config marks which models take attachments", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  const response = await t.app.request("/api/den/v1/llm-providers", { headers: { authorization: `Bearer ${dev.key}`, "x-openwork-org-id": "org_seyali" } })
  assert.equal(response.status, 200)
  const body = (await response.json()) as { llmProviders: { models: { id: string; config: { attachment: boolean; modalities: { input: string[] } } }[] }[] }
  const configs = Object.fromEntries((body.llmProviders[0]?.models ?? []).map((model) => [model.id, [model.config.attachment, model.config.modalities.input]]))
  assert.deepEqual(configs, { "qwen-coder": [false, ["text"]], "gpt-5": [true, ["text", "image"]], "claude-opus": [false, ["text"]] })
})

test("images reach the provider unchanged, DLP still reads the text, and transcripts keep only a placeholder", async () => {
  const t = setup()
  await t.admin("PATCH", "/settings", { dlp: { url: DLP }, siem: { url: SIEM, include: { transcripts: true } } })
  t.network.handlers.push((url) => (url === DLP ? Response.json({ action: "allow" }) : undefined))
  t.network.handlers.push((url) => (url === SIEM ? new Response("ok") : undefined))
  const dev = t.member("dev@paraframes.org")

  const response = await t.guard(dev.key, "/chat/completions", withImage("gpt-5"))
  assert.equal(response.status, 200)
  const forwarded = t.network.upstreamCalls().findLast((call) => call.url.endsWith("/chat/completions"))?.body as { messages: { content: unknown }[] }
  assert.deepEqual(forwarded.messages[0]?.content, withImage("gpt-5").messages[0]?.content, "the image goes to the model as sent")

  const inspection = t.network.calls.find((call) => call.url === DLP)?.body as { prompts: { text: string }[]; files: { mediaType: string }[] }
  assert.deepEqual(inspection.prompts, [{ role: "user", text: "What is in this screenshot?" }])
  assert.equal(inspection.files[0]?.mediaType, "image/png")

  const stored = t.db.prepare("SELECT request FROM transcripts").get() as { request: string }
  assert.ok(!stored.request.includes(PNG.slice(0, 64)), "no image bytes in the stored transcript")
  assert.deepEqual(JSON.parse(stored.request).messages[0].content, [
    { type: "text", text: "What is in this screenshot?" },
    { type: "text", text: "[image: image/png, 3 KB]" },
  ])
  const usage = JSON.stringify(t.db.prepare("SELECT * FROM usage").all())
  assert.ok(!usage.includes(PNG.slice(0, 64)), "no image bytes in usage records")

  await flushSiem(t.db, t.network.fetcher)
  const exported = t.network.calls.filter((call) => call.url === SIEM).map((call) => String(call.body)).join("\n")
  assert.match(exported, /\[image: image\/png, 3 KB\]/)
  assert.ok(!exported.includes(PNG.slice(0, 64)), "no image bytes sent to the SIEM")
})

test("an image for OpenAI's Responses API becomes input_image", async () => {
  const t = setup()
  t.network.handlers.push((url) =>
    url === `${OPENAI}/responses`
      ? Response.json({ id: "resp_1", object: "response", model: "gpt-5", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "A login form." }] }], usage: { input_tokens: 10, output_tokens: 4 } })
      : undefined,
  )
  await t.admin("POST", "/providers", { name: "OpenAI", kind: "openai", baseURL: OPENAI, apiKey: "sk-openai", prefix: "openai", models: ["gpt-5"] })
  const dev = t.member("dev@paraframes.org")
  const response = await t.guard(dev.key, "/chat/completions", withImage("openai/gpt-5"))
  assert.equal(response.status, 200)
  const sent = t.network.calls.findLast((call) => call.url === `${OPENAI}/responses`)?.body as { input: { content: unknown }[] }
  assert.deepEqual(sent.input[0]?.content, [
    { type: "input_text", text: "What is in this screenshot?" },
    { type: "input_image", image_url: `data:image/png;base64,${PNG}`, detail: "auto" },
  ])
})

test("a request over the size limit is refused with 413, with or without a length header", async () => {
  const t = setup()
  const dev = t.member("dev@paraframes.org")
  const big = JSON.stringify(withImage("gpt-5")).replace(PNG, "A".repeat(33 * 1024 * 1024))
  const declared = await t.guard(dev.key, "/chat/completions", JSON.parse(big))
  assert.equal(declared.status, 413)

  const bytes = new TextEncoder().encode(big)
  const streamed = await t.app.request(
    "/v1/chat/completions",
    {
      method: "POST",
      headers: { authorization: `Bearer ${dev.key}`, "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) controller.enqueue(bytes.subarray(offset, offset + 1024 * 1024))
          controller.close()
        },
      }),
      duplex: "half",
    },
    { incoming: { socket: { remoteAddress: "10.0.0.1" } } },
  )
  assert.equal(streamed.status, 413)
  const error = ((await streamed.json()) as { error: { code: string; message: string } }).error
  assert.equal(error.code, "too_large")
  assert.match(error.message, /fewer or smaller images/)
  assert.equal(t.network.upstreamCalls().filter((call) => call.url.endsWith("/chat/completions")).length, 0)
})

test("placeholders describe every inline media part and leave other content alone", () => {
  const request = {
    model: "m",
    messages: [
      { role: "system", content: "Be brief" },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: "https://example.com/cat.png" },
          { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,QUJD" } },
          { type: "input_audio", input_audio: { format: "wav", data: "QUJDRA==" } },
        ],
      },
    ],
  }
  assert.deepEqual(withoutMedia(request), {
    model: "m",
    messages: [
      { role: "system", content: "Be brief" },
      {
        role: "user",
        content: [
          { type: "text", text: "[image: linked]" },
          { type: "text", text: "[file: application/pdf, 3 B]" },
          { type: "text", text: "[audio: audio/wav, 4 B]" },
        ],
      },
    ],
  })
})
