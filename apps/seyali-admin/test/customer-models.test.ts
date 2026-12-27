import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { createServer } from "node:https"
import { test } from "node:test"
import { addressRefusal, EgressError, egressFetch, pinnedTransport, pointsAtConsole, REFUSED_ADDRESS } from "../src/egress.ts"
import { listAudit } from "../src/events.ts"
import { issueKey } from "../src/identity.ts"
import { createProvider, listProviders } from "../src/providers.ts"
import { scrubbed, upstreamDetail } from "../src/upstream-errors.ts"
import { UPSTREAM } from "./helpers.ts"
import { CONSOLE_PORT, dump, get, INTERNAL_HOST, items, PLATFORM_UPSTREAM, platformSetup, PUBLIC_HOST, type PlatformSetup } from "./platform-helpers.ts"
import { selfSignedCertificate } from "./token-helpers.ts"

const FAILING = { name: "Wombat Broken Upstream", baseURL: "http://wombat-broken.test/v1", body: "wombat-says-401" }
const PROMPT = "PROMPT-ECHO tell nobody about the zebra launch"
const PLAIN = (model: string, status: number) => `${model} couldn't answer this request (error ${status}). If it keeps happening, contact support.`

function withFailingPlatform(t: PlatformSetup) {
  createProvider(t.platform.platformDb, { name: FAILING.name, kind: "openai", baseURL: FAILING.baseURL, apiKey: "wombat-key" })
  t.network.handlers.unshift((url) => (url.startsWith(FAILING.baseURL) ? new Response(FAILING.body, { status: 401 }) : undefined))
}

function strings(snapshot: Record<string, Record<string, unknown>[]>) {
  return Object.values(snapshot).flatMap((rows) => rows.flatMap((row) => Object.values(row).filter((value) => typeof value === "string")))
}

const ask = (t: PlatformSetup, key: string, body: Record<string, unknown>) => t.request(PUBLIC_HOST, "POST", "/v1/chat/completions", { bearer: key, body })

test("a Team organization sees only the models it can use, never a platform provider's name, address or failure", async () => {
  const t = platformSetup()
  withFailingPlatform(t)
  const team = t.customer("team")
  assert.equal((await t.publicCall("PUT", "/api/v1/policies/models", { bearer: team.credentials.admin, body: { deny: ["openai/gpt-6.2-sol"] } })).status, 200)
  const me = await t.publicCall("GET", "/api/v1/me", { bearer: team.credentials.admin })
  assert.equal(get(me.body, "organization", "ownProviders"), false)

  const catalog = await t.publicCall("GET", "/api/v1/providers/catalog", { bearer: team.credentials.admin })
  assert.equal(catalog.status, 200)
  assert.equal(get(catalog.body, "ownProviders"), false)
  assert.deepEqual(items(catalog.body, "models").map((model) => get(model, "id")).sort(), ["openai/gpt-6-luna", "qwen3-coder-30b", "seyali-cyber", "seyali-lite-1"], "after the organization's own rules")
  assert.equal(get(items(catalog.body, "models").find((model) => get(model, "id") === "seyali-cyber"), "vetted"), true)
  assert.deepEqual(items(catalog.body, "failures"), [])
  assert.equal(get(catalog.body, "notice"), "Some models are temporarily unavailable")

  const responses = [
    catalog,
    await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey }),
    await t.publicCall("GET", "/api/den/v1/llm-providers", { bearer: team.colleagueKey }),
    await t.publicCall("GET", "/api/v1/audit", { bearer: team.credentials.admin }),
    await t.publicCall("GET", "/api/v1/library/builtin", { bearer: team.credentials.admin }),
  ]
  for (const response of responses)
    for (const marker of [FAILING.name, FAILING.baseURL, FAILING.body, "wombat", "ParaFrames models", PLATFORM_UPSTREAM])
      assert.ok(!response.text.includes(marker), `a customer response contains ${marker}`)
  assert.ok(items((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).body, "data").every((model) => get(model, "owned_by") === "seyali"))

  const staff = await t.internalCall("GET", "/staff/api/providers/catalog", { bearer: t.staffKey })
  assert.equal(staff.status, 200)
  assert.deepEqual(items(staff.body, "failures").map((failure) => get(failure, "message")), [`${FAILING.name} did not list its models (401)`], "staff see the failure")
  assert.ok(items(staff.body, "models").some((model) => get(model, "id") === "qwen3-coder-30b" && get(model, "provider") === "ParaFrames models"))
  t.platform.close()
})

test("when every platform provider fails, a customer reads that models are temporarily unavailable", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  t.network.handlers.unshift((url) => (url === `${PLATFORM_UPSTREAM}/models` ? new Response("ParaFrames internal trace", { status: 500 }) : undefined))
  const models = await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })
  assert.equal(models.status, 502)
  assert.equal(get(models.body, "error", "message"), "Some models are temporarily unavailable")
  t.platform.close()
})

test("Guard gives customers a plain message for platform failures, keeps the details for staff, and stores no prompt under zero data retention", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { bearer: team.credentials.admin, body: { zeroDataRetention: true } })).status, 200)
  let mode = "ok"
  const echo = JSON.stringify({ error: { message: `Invalid content: "${PROMPT}" with key sk-live-abcdefghijklmnop`, type: "invalid_request_error", code: "bad_content" } })
  t.network.handlers.unshift((url) => {
    if (url !== `${PLATFORM_UPSTREAM}/chat/completions`) return undefined
    if (mode === "400") return new Response(echo, { status: 400, headers: { "content-type": "application/json" } })
    if (mode === "500") return new Response(`upstream crashed while reading ${PROMPT}`, { status: 500 })
    if (mode === "down") throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:8000")
    if (mode === "mid-stream")
      return new Response(`data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\ndata: {"error":{"message":"overloaded while echoing ${PROMPT}","code":503}}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    if (mode === "broken") {
      const encoder = new TextEncoder()
      let pulls = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(encoder.encode(`data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n`))
          else controller.error(new Error(`socket hang up near ${PROMPT}`))
        },
      }, { highWaterMark: 0 })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    }
    return undefined
  })
  const body = { model: "qwen3-coder-30b", messages: [{ role: "user", content: PROMPT }] }

  for (const [which, status] of [["400", 400], ["500", 500], ["down", 502]] as const) {
    mode = which
    const response = await ask(t, team.colleagueKey, body)
    const text = await response.text()
    assert.equal(response.status, status, which)
    assert.ok(response.headers.get("x-seyali-request-id")?.startsWith("req_"), `${which} keeps the request id`)
    assert.equal(get(JSON.parse(text), "error", "message"), PLAIN("qwen3-coder-30b", status), which)
    assert.ok(!text.includes("PROMPT-ECHO") && !text.includes("127.0.0.1") && !text.includes("sk-live"), which)
  }
  for (const which of ["mid-stream", "broken"]) {
    mode = which
    const response = await ask(t, team.colleagueKey, { ...body, stream: true })
    const text = await response.text()
    assert.equal(response.status, 200)
    assert.ok(text.includes('"content":"Hel"'), `${which}: what came before the failure still arrives`)
    assert.ok(text.includes(PLAIN("qwen3-coder-30b", which === "mid-stream" ? 503 : 502)), `${which}: ${text}`)
    assert.ok(!text.includes("PROMPT-ECHO") && !text.includes("socket hang up"), which)
  }

  const staffEvents = listAudit(t.platform.platformDb).filter((event) => event.action === "guard.upstream_failed")
  assert.equal(staffEvents.length, 5)
  assert.ok(staffEvents.every((event) => event.target === team.org.id && String(event.detail.requestId).startsWith("req_") && event.detail.providerId === listProviders(t.platform.platformDb)[0]?.id))
  assert.deepEqual(staffEvents.map((event) => event.detail.status), [400, 500, 502, 503, 502])
  assert.equal(staffEvents[0]?.detail.code, "bad_content")
  const audited = await t.internalCall("GET", "/staff/api/audit", { bearer: t.staffKey })
  assert.ok(items(audited.body, "events").some((event) => get(event, "action") === "guard.upstream_failed"), "staff read the details in the platform audit")
  for (const value of [...strings(dump(t.platform.platformDb)), ...strings(dump(team.db))]) assert.ok(!value.includes("PROMPT-ECHO") && !value.includes("zebra"), `prompt text was stored: ${value.slice(0, 200)}`)
  assert.ok(!listAudit(team.db).some((event) => event.action === "guard.upstream_failed"), "the organization's own audit holds none of it")
  t.platform.close()
})

test("without zero data retention the staff detail keeps a scrubbed, shortened message", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  t.network.handlers.unshift((url) =>
    url === `${PLATFORM_UPSTREAM}/chat/completions`
      ? Response.json({ error: { message: `Bad request: "${PROMPT}" Bearer abc.def.ghi api_key=hunter2hunter2 ${"x".repeat(600)}`, type: "invalid_request_error" } }, { status: 400 })
      : undefined,
  )
  const response = await ask(t, team.colleagueKey, { model: "qwen3-coder-30b", messages: [{ role: "user", content: PROMPT }] })
  assert.equal(response.status, 400)
  const [event] = listAudit(t.platform.platformDb).filter((entry) => entry.action === "guard.upstream_failed")
  const message = String(event?.detail.message)
  assert.ok(message.startsWith("Bad request:"), message)
  assert.ok(!message.includes("PROMPT-ECHO") && !message.includes("hunter2") && !message.includes("abc.def.ghi"), message)
  assert.ok(message.length < 340, "shortened")
  assert.equal(scrubbed('{"content": "hi"}'), '{"content": "[text removed]"}')
  assert.equal(upstreamDetail(400, "plain words", true).message, null)
  t.platform.close()
})

test("the internal organization keeps the full upstream error", async () => {
  const t = platformSetup()
  t.network.handlers.unshift((url) => (url === `${UPSTREAM}/chat/completions` ? new Response("internal detail: vLLM rejected max_tokens", { status: 400 }) : undefined))
  const key = issueKey(t.internalDb, { memberId: t.owner?.id ?? "", kind: "personal", name: "cli" }).secret
  const response = await t.request(INTERNAL_HOST, "POST", "/v1/chat/completions", { bearer: key, body: { model: "qwen-coder", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(response.status, 400)
  assert.equal(await response.text(), "internal detail: vLLM rejected max_tokens")
  assert.ok(response.headers.get("x-seyali-request-id"))
  assert.equal(listAudit(t.platform.platformDb).filter((event) => event.action === "guard.upstream_failed").length, 0)
  t.platform.close()
})

test("platform models carry images, context, max output and refused fields, and Guard enforces them for customers", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  const providerId = listProviders(t.platform.platformDb)[0]?.id ?? ""
  const patch = await t.internalCall("PATCH", `/staff/api/providers/${providerId}`, {
    bearer: t.staffKey,
    body: { modelLimits: { "qwen3-coder-30b": { context: 32_768, output: 4_096 } }, omitFields: ["temperature", "seed"], imageInput: { "qwen3-coder-30b": true } },
  })
  assert.equal(patch.status, 200, patch.text)
  assert.equal((await t.internalCall("PATCH", `/staff/api/providers/${providerId}`, { bearer: t.staffKey, body: { modelLimits: { "qwen3-coder-30b": { context: 2_048, output: 4_096 } } } })).status, 400)
  const staff = await t.internalCall("GET", "/staff/api/providers/catalog", { bearer: t.staffKey })
  const row = items(staff.body, "models").find((model) => get(model, "id") === "qwen3-coder-30b")
  assert.deepEqual([get(row, "context"), get(row, "output"), get(row, "images"), get(row, "imagesSetByAdmin")], [32_768, 4_096, true, true])

  const reply = await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "qwen3-coder-30b", max_tokens: 50_000, temperature: 0.2, seed: 7, messages: [{ role: "user", content: "hi" }] } })
  assert.equal(reply.status, 200, reply.text)
  const sent = t.network.calls.filter((call) => call.url === `${PLATFORM_UPSTREAM}/chat/completions`).at(-1)?.body
  assert.equal(get(sent, "max_tokens"), 4_096, "clamped to Max output")
  assert.equal(get(sent, "temperature"), undefined, "refused field dropped")
  assert.equal(get(sent, "seed"), undefined)

  const models = await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })
  const published = items(models.body, "data").find((model) => get(model, "id") === "qwen3-coder-30b")
  assert.deepEqual([get(published, "context_window"), get(published, "max_output_tokens"), items(published, "input_modalities")], [32_768, 4_096, ["text", "image"]])
  const desktop = await t.publicCall("GET", "/api/den/v1/llm-providers", { bearer: team.colleagueKey })
  const engine = items(desktop.body, "llmProviders", 0, "models").find((model) => get(model, "id") === "qwen3-coder-30b")
  assert.deepEqual(get(engine, "config", "limit"), { context: 32_768, output: 4_096 })
  assert.equal(get(engine, "config", "attachment"), true)
  const catalog = await t.publicCall("GET", "/api/v1/providers/catalog", { bearer: team.credentials.admin })
  assert.equal(get(items(catalog.body, "models").find((model) => get(model, "id") === "qwen3-coder-30b"), "output"), 4_096)
  t.platform.close()
})

test("a platform provider can't point at the console itself", async () => {
  const t = platformSetup()
  for (const baseURL of [`http://127.0.0.1:${CONSOLE_PORT}/v1`, `http://localhost:${CONSOLE_PORT}/v1`, `http://[::1]:${CONSOLE_PORT}/v1`, `http://0.0.0.0:${CONSOLE_PORT}/v1`, `https://${PUBLIC_HOST}/v1`, `https://${INTERNAL_HOST}/v1`, `http://${INTERNAL_HOST}:9000/v1`]) {
    const refused = await t.internalCall("POST", "/staff/api/providers", { bearer: t.staffKey, body: { name: "Loop", kind: "openai", baseURL } })
    assert.equal(refused.status, 400, baseURL)
    assert.match(String(get(refused.body, "error")), /this console/)
  }
  const fine = await t.internalCall("POST", "/staff/api/providers", { bearer: t.staffKey, body: { name: "Same host", kind: "openai", baseURL: "http://127.0.0.1:8000/v1" } })
  assert.equal(fine.status, 201, "a model server on the console's host is fine")
  const id = String(get(fine.body, "provider", "id"))
  assert.equal((await t.internalCall("PATCH", `/staff/api/providers/${id}`, { bearer: t.staffKey, body: { baseURL: `https://${PUBLIC_HOST}/v1` } })).status, 400)
  assert.ok(pointsAtConsole("http://[::ffff:127.0.0.1]:8787/v1", { hosts: [], port: 8787 }))
  assert.ok(!pointsAtConsole("http://127.0.0.1:8000/v1", { hosts: [], port: 8787 }))
  t.platform.close()
})

test("an Enterprise organization's own provider can't reach this host's network", async () => {
  const t = platformSetup()
  const ent = t.customer("ent", "enterprise")
  const add = (baseURL: string) => t.publicCall("POST", "/api/v1/providers", { bearer: ent.credentials.admin, body: { name: "Own", kind: "openai", baseURL, apiKey: "own-key" } })
  t.names.set("loopback.ent.example", [["127.0.0.1"]])
  t.names.set("mixed.ent.example", [["203.0.113.20", "10.0.0.7"]])
  t.names.set("tailnet.ent.example", [["100.101.102.103"]])
  const refused = [
    "http://models.ent.example/v1",
    "https://user:pass@models.ent.example/v1",
    "https://models.ent.example:22/v1",
    "https://127.0.0.1/v1",
    "https://127.9.9.9/v1",
    "https://[::1]/v1",
    "https://localhost/v1",
    "https://models.localhost/v1",
    "https://0.0.0.0/v1",
    "https://[::]/v1",
    "https://10.1.2.3/v1",
    "https://172.16.5.4/v1",
    "https://192.168.1.10/v1",
    "https://[fd00::5]/v1",
    "https://169.254.169.254/latest",
    "https://[fe80::1]/v1",
    "https://100.64.0.1/v1",
    "https://100.100.100.100/v1",
    "https://[::ffff:127.0.0.1]/v1",
    "https://[::ffff:a00:1]/v1",
    "https://[64:ff9b::a9fe:a9fe]/v1",
    "https://[2002:7f00:1::1]/v1",
    "https://203.0.113.200/v1",
    `https://${PUBLIC_HOST}/v1`,
    `https://${INTERNAL_HOST}/v1`,
    "https://loopback.ent.example/v1",
    "https://mixed.ent.example/v1",
    "https://tailnet.ent.example/v1",
  ]
  for (const baseURL of refused) {
    const response = await add(baseURL)
    assert.equal(response.status, 400, `${baseURL}: ${response.text}`)
    assert.equal(get(response.body, "error"), REFUSED_ADDRESS, baseURL)
  }
  const refusals = listAudit(t.platform.platformDb).filter((event) => event.action === "guard.provider_address_refused")
  assert.ok(refusals.some((event) => event.detail.host === "tailnet.ent.example" && event.detail.address === "100.101.102.103"), "staff see why")
  assert.equal(ent.db.prepare("SELECT count(*) AS n FROM providers").get()?.n, 0)

  t.network.handlers.unshift((url, _init, body) => {
    if (url === "https://models.ent.example:8443/v1/models") return Response.json({ data: [{ id: "own-model" }] })
    if (url === "https://models.ent.example:8443/v1/chat/completions")
      return Response.json({ id: "o1", choices: [{ index: 0, message: { role: "assistant", content: `own reply ${String(get(body, "model"))}` } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    return undefined
  })
  const created = await add("https://models.ent.example:8443/v1")
  assert.equal(created.status, 201, created.text)
  const reply = await t.publicCall("POST", "/v1/chat/completions", { bearer: ent.colleagueKey, body: { model: "own-model", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(reply.status, 200, reply.text)
  assert.ok(t.pinned.some((entry) => entry.host === "models.ent.example" && entry.address === "203.0.113.10" && entry.redirect === "error"), "the connection goes to the address that was checked")
  const catalog = await t.publicCall("GET", "/api/v1/providers/catalog", { bearer: ent.credentials.admin })
  assert.ok(items(catalog.body, "models").some((model) => get(model, "id") === "own-model" && get(model, "provider") === "Own"))
  assert.ok(items(catalog.body, "models").some((model) => get(model, "id") === "qwen3-coder-30b" && get(model, "provider") === null), "platform providers stay nameless")
  t.platform.close()
})

test("a name that rebinds to a private address after it was saved is refused when the request is made, and so is a redirect", async () => {
  const t = platformSetup()
  const ent = t.customer("ent", "enterprise")
  t.names.set("rebind.ent.example", [["203.0.113.30"], ["127.0.0.1"]])
  t.network.handlers.unshift((url) => {
    if (url.startsWith("https://rebind.ent.example/")) return Response.json({ data: [{ id: "rebound" }] })
    if (url === "https://moved.ent.example/v1/models") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } })
    return undefined
  })
  const created = await t.publicCall("POST", "/api/v1/providers", { bearer: ent.credentials.admin, body: { name: "Rebind", kind: "openai", baseURL: "https://rebind.ent.example/v1", prefix: "rb" } })
  assert.equal(created.status, 201, created.text)
  const before = t.network.calls.length
  const reply = await t.publicCall("POST", "/v1/chat/completions", { bearer: ent.colleagueKey, body: { model: "rb/rebound", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(reply.status, 502)
  assert.equal(get(reply.body, "error", "message"), REFUSED_ADDRESS)
  assert.ok(!t.network.calls.slice(before).some((call) => call.url.startsWith("https://rebind.ent.example")), "nothing was sent to the rebound address")
  const id = String(get(created.body, "provider", "id"))
  const tested = await t.publicCall("POST", `/api/v1/providers/${id}/test`, { bearer: ent.credentials.admin })
  assert.deepEqual(tested.body, { ok: false, message: REFUSED_ADDRESS })

  const moved = await t.publicCall("POST", "/api/v1/providers", { bearer: ent.credentials.admin, body: { name: "Moved", kind: "openai", baseURL: "https://moved.ent.example/v1" } })
  assert.equal(moved.status, 201)
  const movedTest = await t.publicCall("POST", `/api/v1/providers/${String(get(moved.body, "provider", "id"))}/test`, { bearer: ent.credentials.admin })
  assert.deepEqual(movedTest.body, { ok: false, message: REFUSED_ADDRESS })
  assert.ok(!t.network.calls.some((call) => call.url.includes("169.254.169.254")), "the redirect was not followed")
  const staff = listAudit(t.platform.platformDb).filter((event) => event.action === "guard.provider_address_refused")
  assert.ok(staff.some((event) => event.detail.address === "127.0.0.1"))
  assert.ok(staff.some((event) => String(event.detail.reason).includes("redirect")))
  t.platform.close()
})

test("platform and internal providers still reach loopback and private addresses", async () => {
  const t = platformSetup()
  const team = t.customer("team")
  createProvider(t.platform.platformDb, { name: "Local", kind: "openai", baseURL: "http://127.0.0.1:8000/v1", models: ["local-coder"] })
  t.network.handlers.unshift((url) =>
    url === "http://127.0.0.1:8000/v1/chat/completions" ? Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "local" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) : undefined,
  )
  const reply = await t.publicCall("POST", "/v1/chat/completions", { bearer: team.colleagueKey, body: { model: "local-coder", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(reply.status, 200, reply.text)
  const internal = await t.internalCall("POST", "/api/v1/providers", { bearer: t.staffKey, body: { name: "Tailnet", kind: "openai", baseURL: "http://100.100.1.2:8766/v1" } })
  assert.equal(internal.status, 201, internal.text)
  assert.equal(t.lookups.length, 0, "no address checks for them")
  t.platform.close()
})

test("address rules", () => {
  for (const address of ["127.0.0.1", "10.0.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.0", "100.127.255.255", "0.0.0.0", "::", "::1", "fc00::1", "fdff::1", "fe80::1", "::ffff:192.168.1.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:a00:1::", "2001::1"])
    assert.ok(addressRefusal(address), address)
  for (const address of ["203.0.113.10", "8.8.8.8", "100.63.255.255", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(addressRefusal(address), undefined, address)
  assert.ok(addressRefusal("198.51.100.7", ["198.51.100.7"]), "this host's own address")
})

test("the pinned transport connects to the checked address with the provider's name for TLS and Host", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const cert = selfSignedCertificate(publicKey, privateKey, "models.customer.test")
  const seen: { host?: string; servername?: string } = {}
  const server = createServer({ key: privateKey.export({ type: "pkcs8", format: "pem" }), cert }, (request, response) => {
    seen.host = request.headers.host
    seen.servername = "servername" in request.socket && typeof request.socket.servername === "string" ? request.socket.servername : undefined
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: [{ id: "pinned" }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  try {
    const transport = pinnedTransport({ ca: cert })
    const response = await transport(new URL(`https://models.customer.test:${port}/v1/models`), { headers: { authorization: "Bearer x" } }, "127.0.0.1")
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { data: [{ id: "pinned" }] })
    assert.equal(seen.host, `models.customer.test:${port}`)
    assert.equal(seen.servername, "models.customer.test")
    const guarded = egressFetch({ resolve: async () => ["127.0.0.1"], transport, ownAddresses: () => [], selfHosts: [] })
    await assert.rejects(guarded(`https://models.customer.test:${port}/v1/models`), EgressError, "the same server is refused through the checks")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
