import { writeFileSync, mkdirSync } from "node:fs"
import { generateKeyPairSync } from "node:crypto"
import { automationSetup } from "../../seyali-admin/test/helpers.ts"
import { ONLINE_WINDOW_MS } from "../../seyali-admin/src/remote-sessions.ts"

const out = process.argv[2] ?? new URL("../../macos/SeyaliCore/Tests/SeyaliCoreTests/Fixtures", import.meta.url).pathname
mkdirSync(out, { recursive: true })
const save = (name: string, value: unknown) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2) + "\n")
const CAPS = ["remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1"]
const APNS_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const t = automationSetup()
const dev = t.member("dev@paraframes.org")
const MAC = "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1"
const PC = "win-0b6d2a51-7c4e-4f3a-8a12-5e9d0c3b7f68"
const models = [{ providerId: "lpr_seyali", modelId: "qwen-coder", name: "Qwen Coder" }, { providerId: "lpr_seyali", modelId: "gpt-5", name: "GPT-5" }]

async function register(runnerId: string, platform: string, label: string, workspaces: unknown[]) {
  const minted = await t.den("/v1/session-runners/token", dev.key, { body: { runnerId, protocolVersion: 1, supportedExecutionTargets: ["desktop"], capabilities: CAPS, appVersion: "1.0.0", platform, concurrency: 1 } })
  if (minted.status !== 200) throw new Error(JSON.stringify(minted.body))
  const token = String(minted.body.token)
  await t.den("/v1/automation-runner/inventory", token, { method: "PUT", body: { computer: { label, platform, appVersion: "1.0.0" }, workspaces } })
  return token
}

const pcToken = await register(PC, "win32", "Dev's PC", [{ workspaceId: "ws_books", name: "Books", active: true, engine: "v2", defaultModel: null, models }])
await t.den("/v1/session-runners/sessions", pcToken, { method: "PUT", body: { access: "created", chosen: true, sessions: [] } })
t.clock.offset += ONLINE_WINDOW_MS * 2
const mac = await register(MAC, "darwin", "Dev's MacBook Pro", [
  { workspaceId: "ws_docs", name: "Launch docs", active: true, engine: "v2", defaultModel: { providerId: "lpr_seyali", modelId: "qwen-coder" }, models },
  { workspaceId: "ws_site", name: "Website", active: false, engine: "v2", defaultModel: null, models },
])
await t.den("/v1/session-runners/sessions", mac, {
  method: "PUT",
  body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local1", title: "Quarterly numbers", engine: "v2", updatedAt: t.clock.now() - 60_000, working: false }] },
})
await t.den("/v1/push/devices", dev.key, { body: { token: "ab".repeat(32), environment: "sandbox", name: "Dev's iPhone" } })
await t.admin("PATCH", "/settings", { mobileApp: { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: APNS_KEY } })

const streamResponse = await t.app.request("/api/den/v1/remote-sessions/stream", { headers: { authorization: `Bearer ${dev.key}`, accept: "text/event-stream" } })
const body = streamResponse.body
if (!body) throw new Error("the stream has no body")
const reader = body.getReader()
const decoder = new TextDecoder()
let raw = ""
const pump = (async () => {
  for (;;) {
    const chunk = await reader.read().catch(() => ({ done: true, value: undefined }))
    if (chunk.done || !chunk.value) break
    raw += decoder.decode(chunk.value, { stream: true })
  }
})()
await sleep(20)

const created = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: MAC, workspaceId: "ws_docs", prompt: "Draft the launch email\nKeep it short", model: { providerId: "lpr_seyali", modelId: "qwen-coder" } } })
save("controller-create.json", created.body)
const commandId = String(created.body.commandId)
const claimed = await t.den(`/v1/remote-session-commands/${commandId}/claim`, mac, { body: {} })
if (claimed.status !== 200) throw new Error(JSON.stringify(claimed.body))
await t.den(`/v1/remote-session-commands/${commandId}/complete`, mac, { body: { status: "delivered", sessionId: "ses_launch", workspaceId: "ws_docs" } })
save("controller-command-started.json", (await t.den(`/v1/remote-sessions/commands/${commandId}?waitMs=100`, dev.key)).body)

const base = 1797969540000
const tail = {
  title: "Draft the launch email",
  status: "waiting",
  waitingFor: "permission",
  lastError: null,
  messageCount: 3,
  from: "end",
  messages: [
    { id: "msg_user1", role: "user", createdAt: base, text: "Draft the launch email\nKeep it short", truncated: false, toolCalls: [], error: null, parts: [{ type: "text", text: "Draft the launch email\nKeep it short" }] },
    {
      id: "msg_reply1", role: "assistant", createdAt: base + 1000, completedAt: base + 9000, text: "I read the notes. Here is a **draft**:\n\n- Ships on the ninth\n- Free for teams", truncated: false,
      toolCalls: [{ id: "call_1", name: "read", status: "completed", input: "{\"filePath\":\"/Users/dev/launch/notes.md\"}", output: "Launch notes", error: null, truncated: false }],
      error: null,
      parts: [
        { type: "reasoning", text: "The notes are in notes.md.", durationMs: 1200 },
        { type: "tool", id: "call_1", name: "read", status: "completed", title: "notes.md", input: "{\"filePath\":\"/Users/dev/launch/notes.md\"}", output: "Launch notes", error: null, truncated: false, startedAt: base + 2000, endedAt: base + 2500 },
        { type: "text", text: "I read the notes. Here is a **draft**:\n\n- Ships on the ninth\n- Free for teams" },
      ],
    },
    {
      id: "msg_reply2", role: "assistant", createdAt: base + 10000, completedAt: null, text: "", truncated: false,
      toolCalls: [{ id: "call_2", name: "bash", status: "running", input: "npm test", output: null, error: null, truncated: false }],
      error: null,
      parts: [{ type: "tool", id: "call_2", name: "bash", status: "running", input: "npm test", output: null, error: null, truncated: false, startedAt: base + 10500 }],
    },
  ],
  nextCursor: "c_3",
  historyScope: "full",
  pending: { kind: "permission", requestId: "per_1", title: "Run a command", detail: "In Launch docs", command: "npm test" },
  pendingItems: [{ kind: "permission", requestId: "per_1", title: "Run a command", detail: "In Launch docs", command: "npm test" }],
}
let observed = 1
const report = (id: string, body: Record<string, unknown>) => t.den(`/v1/remote-session-commands/${id}/session`, mac, { body: { observedAt: base + observed++ * 1000, ...body } })
await report(commandId, { status: "running", latestStep: "Read notes.md", engine: "v2", model: { providerId: "lpr_seyali", modelId: "qwen-coder", variant: null } })
const waiting = await report(commandId, {
  status: "waiting", waitingFor: "permission", engine: "v2", latestStep: "Run a command", messageCount: 3, tail,
  pending: { kind: "permission", requestId: "per_1", title: "Run a command", detail: "In Launch docs", command: "npm test" },
})
if (waiting.status !== 200) throw new Error(JSON.stringify(waiting.body))

const second = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: MAC, workspaceId: "ws_site", prompt: "Pick a tone for the homepage" } })
const secondId = String(second.body.commandId)
await t.den(`/v1/remote-session-commands/${secondId}/claim`, mac, { body: {} })
await t.den(`/v1/remote-session-commands/${secondId}/complete`, mac, { body: { status: "delivered", sessionId: "ses_tone", workspaceId: "ws_site" } })
await report(secondId, {
  status: "waiting", waitingFor: "question", latestStep: "Ask a question",
  pending: { kind: "question", requestId: "q_1", questions: [{ header: "Tone", question: "Which tone should the homepage use?", options: [{ label: "Formal", description: "Plain and exact" }, { label: "Friendly", description: "" }], multiple: false, custom: true }] },
})
await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: MAC, workspaceId: "ws_site", prompt: "Fix the broken links", title: "Broken links" } })
const fourth = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: MAC, workspaceId: "ws_docs", prompt: "Summarize the changelog" } })
const fourthId = String(fourth.body.commandId)
await t.den(`/v1/remote-session-commands/${fourthId}/claim`, mac, { body: {} })
await t.den(`/v1/remote-session-commands/${fourthId}/complete`, mac, { body: { status: "delivered", sessionId: "ses_log", workspaceId: "ws_docs" } })
await report(fourthId, { status: "error", error: { code: "execution_failed", message: "The model provider is unavailable." } })

await sleep(20)
const sessions = await t.den("/v1/sessions", dev.key)
save("controller-sessions.json", sessions.body)
save("controller-computer.json", (await t.den(`/v1/remote-sessions/computers/${MAC}`, dev.key)).body)
const ref = String((await t.den(`/v1/remote-sessions/commands/${commandId}`, dev.key)).body.sessionRef)
save("controller-tail.json", (await t.den(`/v1/remote-sessions/tail/${ref}`, dev.key)).body)

async function answered(path: string, body: Record<string, unknown>, complete: (requestId: string) => Record<string, unknown>) {
  const pending = t.den(path, dev.key, { body: { ...body, waitMs: 2000 } })
  await sleep(20)
  const work = await t.den("/v1/remote-session-requests/pending", mac)
  const requestId = String(work.body.items[0].requestId)
  await t.den(`/v1/remote-session-requests/${requestId}/claim`, mac, { body: {} })
  const done = await t.den(`/v1/remote-session-requests/${requestId}/complete`, mac, { body: complete(requestId) })
  if (done.status !== 200) throw new Error(JSON.stringify(done.body))
  return (await pending).body
}

save("controller-read.json", await answered("/v1/remote-sessions/read", { sessionRef: ref, limit: 30 }, () => ({ status: "done", outcome: { action: "read", result: tail } })))
save("controller-error-always.json", (await t.den("/v1/remote-sessions/answer", dev.key, { body: { sessionRef: ref, kind: "permission", requestId: "per_1", decision: "always" } })).body)
save("controller-answer.json", await answered("/v1/remote-sessions/answer", { sessionRef: ref, kind: "permission", requestId: "per_1", decision: "once" }, () => ({ status: "done", outcome: { action: "answer", result: { requestId: "per_1", alreadyAnswered: false } } })))
await report(commandId, { status: "running", latestStep: "Run tests", engine: "v2" })
save("controller-send.json", await answered("/v1/remote-sessions/send", { sessionRef: ref, prompt: "Add a short PS", messageId: "msg_k3j2h1" }, () => ({ status: "done", outcome: { action: "send", result: { messageId: "msg_k3j2h1", alreadyPresent: false } } })))
save("controller-stop.json", await answered("/v1/remote-sessions/stop", { sessionRef: ref, messageId: null }, () => ({ status: "done", outcome: { action: "stop", result: { stopped: true, reason: null } } })))
save("controller-request-failed.json", await answered("/v1/remote-sessions/send", { sessionRef: ref, prompt: "And a subject line" }, () => ({ status: "failed", error: { code: "ambiguous_send", message: "The computer couldn't confirm the message was sent. Check the session before sending it again." } })))
const queued = await t.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: ref } })
save("controller-request-pending.json", queued.body)
save("controller-error-offline.json", (await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: PC, prompt: "Anything" } })).body)
save("controller-error-unknown-session.json", (await t.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: "srf_nothing" } })).body)
const attach = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: MAC, workspaceId: "ws_docs", sessionId: "ses_local1" } })
save("controller-attach.json", attach.body)

await report(commandId, { status: "idle", finalText: "Here is the final draft with a short PS." })
await t.services.push.settled()
save("controller-push.json", t.pushed.map((push) => ({ host: push.host, topic: push.headers["apns-topic"], collapseId: push.headers["apns-collapse-id"], payload: JSON.parse(push.body) })))

const device = await t.den("/v1/push/devices", dev.key, { body: { token: "cd".repeat(32), platform: "ios", environment: "production", name: "Dev's iPhone", enabled: true } })
save("controller-device.json", device.body)
save("controller-device-muted.json", (await t.den(`/v1/push/devices/${device.body.device.id}`, dev.key, { method: "PATCH", body: { enabled: false } })).body)
save("controller-devices.json", (await t.den("/v1/push/devices", dev.key)).body)
await sleep(20)
await reader.cancel().catch(() => undefined)
await pump
writeFileSync(`${out}/controller-stream.sse`, raw)
console.error(`Recorded ${raw.length} bytes of the event stream into ${out}`)
process.exit(0)
