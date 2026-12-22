import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { z } from "zod"
import { launchEngine, type CloudEngine } from "../src/handoff-engine.ts"
import { OFFLINE_MOVE_MS } from "../src/handoff.ts"
import { isRecord, record } from "../src/json.ts"
import { ONLINE_WINDOW_MS } from "../src/remote-sessions.ts"
import { automationSetup } from "./helpers.ts"

const BIN = process.env.SEYALI_HANDOFF_ENGINE?.trim() ?? ""
const CAPABILITIES = ["model_attention_v1", "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1"]
const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex")

async function body(request: IncomingMessage) {
  let text = ""
  for await (const chunk of request) text += String(chunk)
  return text
}

async function modelServer() {
  const keys: string[] = []
  const server: Server = createServer((request, response) => {
    void (async () => {
      const text = await body(request)
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      keys.push(request.headers.authorization ?? "")
      if (url.pathname === "/v1/models") return response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }))
      if (url.pathname === "/seyali/v1/policy")
        return response.end(JSON.stringify({ policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }, { action: "experimental.tool.auto", resource: "shell:*", effect: "deny" }], defaultModel: "mock-model" }))
      if (url.pathname === "/v1/chat/completions") {
        const sent = record(JSON.parse(text))
        const ran = Array.isArray(sent.messages) && sent.messages.some((message) => isRecord(message) && message.role === "tool")
        const chunks = ran
          ? [{ choices: [{ index: 0, delta: { role: "assistant", content: "All done." } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
          : [
              { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command: "echo hi > out.txt", description: "Write the output" }) } }] } }] },
              { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
            ]
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`)
        return
      }
      response.writeHead(404)
      response.end("not found")
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = address !== null && typeof address === "object" ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, keys, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function engineDirs(root: string) {
  const sub = (name: string) => path.join(root, name)
  for (const name of ["work", "home", "tmp", "config", "data", "state", "cache"]) await mkdir(sub(name), { recursive: true })
  return { work: sub("work"), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: sub("home"), TMPDIR: sub("tmp"), XDG_CONFIG_HOME: sub("config"), XDG_DATA_HOME: sub("data"), XDG_STATE_HOME: sub("state"), XDG_CACHE_HOME: sub("cache") } }
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 30_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

test("a real engine session moves to the cloud, takes the phone's approval, and comes back to the Mac", { skip: BIN ? false : "set SEYALI_HANDOFF_ENGINE to a seyali binary whose model hosts include 127.0.0.1" }, async () => {
  const model = await modelServer()
  const root = await mkdtemp(path.join(tmpdir(), "seyali-handoff-engine-"))
  let mac: CloudEngine | null = null
  const t = automationSetup({ handoff: { root: path.join(root, "console"), bin: BIN, consoleUrl: model.url, observeMs: 0, pollMs: 100, stepWaitMs: 10_000, settleWaitMs: 10_000 } })
  try {
    const dev = t.member("dev@paraframes.org")
    const macDirs = await engineDirs(path.join(root, "mac"))
    await mkdir(path.join(macDirs.work, "src"), { recursive: true })
    await writeFile(path.join(macDirs.work, "src/app.ts"), "export const version = 1\n")
    mac = await launchEngine({ bin: BIN, cwd: macDirs.work, env: { ...macDirs.env, PARAFRAMES_MODEL_BASE_URL: `${model.url}/v1`, PARAFRAMES_MODEL_API_KEY: "sk-mac" } })
    const sessionId = "ses_handoffrealengine1"
    const at = Date.now()
    await mac.importSession(
      { info: { id: sessionId, projectID: "global", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: at, updated: at }, title: "Write the output", model: { providerID: "paraframes", id: "mock-model" }, location: { directory: macDirs.work } }, messages: [] },
      macDirs.work,
    )
    await mac.prompt(sessionId, "msg_macfirst1", "Write hi to out.txt")
    const macEngine = mac
    await until("the Mac's permission prompt", async () => ((await macEngine.permissions(sessionId)).length ? true : undefined))

    const minted = await t.den("/v1/session-runners/token", dev.key, { body: { ...t.registration("runner-dev-mac"), capabilities: CAPABILITIES } })
    const token = String(minted.body.token)
    await t.den("/v1/handoff/settings", token, { method: "PUT", body: { enabled: true } })
    const session = JSON.stringify(await mac.exportSession(sessionId))
    const app = await readFile(path.join(macDirs.work, "src/app.ts"))
    const begun = await t.den("/v1/handoff/checkpoints", token, {
      body: { workspaceId: "ws_mac", sessionId, folderName: "work", sessionStatus: "waiting", stepAt: t.clock.now(), git: false, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: [{ path: "src/app.ts", kind: "file", sha256: sha(app), size: app.length, mode: 0o644 }] },
    })
    assert.equal(begun.status, 201, JSON.stringify(begun.body))
    for (const content of [app, Buffer.from(session)]) await t.app.request(`/api/den/v1/handoff/blobs/${sha(content)}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: content })
    assert.equal((await t.den(`/v1/handoff/checkpoints/${begun.body.checkpointId}/commit`, token, { body: {} })).status, 200)

    t.clock.offset += ONLINE_WINDOW_MS + OFFLINE_MOVE_MS + 1_000
    await t.services.handoff.tick()
    await t.services.handoff.settle()
    const SessionList = z.object({ sessions: z.array(z.object({ sessionRef: z.string(), computerLabel: z.string().nullable(), state: z.string(), pending: z.object({ requestId: z.string() }).nullable() })) })
    const waiting = await until("the cloud session to ask the phone", async () => {
      await t.services.handoff.tick()
      await t.services.handoff.settle()
      const listed = SessionList.parse((await t.den("/v1/sessions", dev.key)).body)
      return listed.sessions.find((item) => item.computerLabel === "Cloud" && item.state === "waiting" && item.pending)
    })
    assert.ok(model.keys.some((key) => key.startsWith("Bearer sey_")), "the cloud engine calls the model with the member's console key")
    const answered = await t.den("/v1/remote-sessions/answer", dev.key, { body: { sessionRef: waiting.sessionRef, kind: "permission", requestId: waiting.pending?.requestId, decision: "once", waitMs: 15_000 } })
    assert.equal(answered.body.state, "answered", JSON.stringify(answered.body))
    await until("the cloud run to finish", async () => {
      await t.services.handoff.tick()
      await t.services.handoff.settle()
      const listed = SessionList.parse((await t.den("/v1/sessions", dev.key)).body)
      return listed.sessions.find((item) => item.computerLabel === "Cloud" && item.state === "idle")
    })

    const back = await t.den("/v1/handoff/returns?waitMs=20000", token)
    const ready = z.object({ items: z.array(z.object({ handoffId: z.string(), returnReady: z.boolean(), packagePath: z.string().nullable() })) }).parse(back.body).items[0]
    assert.ok(ready?.returnReady && ready.packagePath, JSON.stringify(back.body))
    const pack = await t.den(ready.packagePath, token)
    const changes = z.array(z.object({ path: z.string(), action: z.string(), sha256: z.string().nullish() })).parse(pack.body.changes)
    assert.deepEqual(changes.map((change) => [change.path, change.action]), [["out.txt", "write"]])
    const out = await t.app.request(`/api/den/v1/handoff/blobs/${changes[0]?.sha256}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal((await out.text()).trim(), "hi")
    const exported = JSON.parse(await (await t.app.request(`/api/den/v1/handoff/blobs/${pack.body.session.sha256}`, { headers: { authorization: `Bearer ${token}` } })).text())

    await mac.interrupt(sessionId)
    await writeFile(path.join(macDirs.work, "out.txt"), "hi\n")
    const macWorkDir = macDirs.work
    await until("the Mac session to stop", async () => (!(await macEngine.active()).has(sessionId) ? true : undefined))
    await mac.deleteSession(sessionId)
    await mac.importSession(exported, macWorkDir)
    const texts = JSON.stringify(await mac.messages(sessionId, 200))
    assert.match(texts, /All done\./, "the Mac now has the cloud's conversation")
    assert.match(texts, /Continue where you left off/)
    const acked = await t.den(`/v1/handoff/sessions/${ready.handoffId}/ack`, token, { body: { applied: true } })
    assert.equal(acked.body.handoff.state, "returned")
  } finally {
    await t.services.handoff.stop()
    await mac?.stop()
    await model.close()
    await rm(root, { recursive: true, force: true })
  }
})
