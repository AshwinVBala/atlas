import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { memberSessionListResponseSchema } from "@openwork/types/den/remote-sessions"
import { z } from "zod"
import {
  createRemoteSessionTransport,
  createSessionRunner,
  emptyJournal,
  type HarnessAdapter,
  type Journal,
  type Progress,
  type ReadResult,
} from "../../../packages/remote-sessions/src/index.ts"
import { isRecord, record } from "../src/json.ts"
import { STREAM_GRACE_MS, ONLINE_WINDOW_MS, sessionRefFor } from "../src/remote-sessions.ts"
import { issueKey } from "../src/identity.ts"
import { automationSetup, PUBLIC_URL } from "./helpers.ts"

const CAPABILITIES = [
  "model_attention_v1",
  "remote_session_v1",
  "remote_session_control_v1",
  "remote_session_recovery_v1",
  "remote_session_answer_v1",
  "remote_session_access_v1",
  "remote_session_choice_v1",
]
const SECRET_PROMPT = "Draft the launch email for Project Bluebird"
const SECRET_REPLY = "Bluebird ships on the ninth"
const APNS_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()

type Setup = ReturnType<typeof automationSetup>
const AuditList = z.object({ data: z.array(z.object({ action: z.string(), actor: z.string(), target: z.string(), detail: z.record(z.string(), z.unknown()) })) })
const ComputerList = z.object({ computers: z.array(z.object({ computerId: z.string(), email: z.string(), online: z.boolean(), label: z.string() })), devices: z.array(z.unknown()) })
type StreamEvent = { event: string; data: Record<string, unknown> }

function sessionsOf(value: unknown) {
  return memberSessionListResponseSchema.parse(value)
}

async function computer(t: Setup, key: string, runnerId = "runner-dev-mac") {
  const minted = await t.den("/v1/session-runners/token", key, { body: { ...t.registration(runnerId), capabilities: CAPABILITIES } })
  assert.equal(minted.status, 200, JSON.stringify(minted.body))
  const token = String(minted.body.token)
  const inventory = {
    computer: { label: "Dev's MacBook", platform: "darwin", appVersion: "0.2.0" },
    workspaces: [{ workspaceId: "ws_docs", name: "Launch docs", active: true, engine: "v2", defaultModel: null, models: [] }],
  }
  assert.equal((await t.den("/v1/automation-runner/inventory", token, { method: "PUT", body: inventory })).body.ok, true)
  return { token, runnerId }
}

async function openStream(t: Setup, path: string, token: string, headers: Record<string, string> = {}) {
  const response = await t.app.request(`/api/den${path}`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", ...headers } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/)
  const body = response.body
  if (!body) throw new Error("no stream body")
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const events: StreamEvent[] = []
  let buffer = ""
  let ended = false
  const pump = (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (chunk.done || !chunk.value) break
      buffer += decoder.decode(chunk.value, { stream: true })
      for (let boundary = buffer.indexOf("\n\n"); boundary >= 0; boundary = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim()
        const data = block.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim()
        if (event && data) events.push({ event, data: record(JSON.parse(data)) })
      }
    }
    ended = true
  })()
  const next = async (event: string, match: (data: Record<string, unknown>) => boolean = () => true, from = 0) => {
    const deadline = Date.now() + 2_000
    for (;;) {
      const found = events.slice(from).find((item) => item.event === event && match(item.data))
      if (found) return found.data
      assert.ok(Date.now() < deadline, `no ${event} event; saw ${events.map((item) => item.event).join(", ")}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const closed = async () => {
    const deadline = Date.now() + 2_000
    while (!ended) {
      assert.ok(Date.now() < deadline, "the stream stayed open")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  return { events, next, closed, close: () => reader.cancel().catch(() => undefined), pump }
}

function routeTo(t: Setup): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return t.app.request(`${url.pathname}${url.search}`, init)
  }
}

function harness() {
  let observed = 0
  let observation: Omit<Progress, "observedAt"> = { status: "running" }
  const calls: string[] = []
  const answers: unknown[] = []
  const page: ReadResult = {
    title: "Launch email",
    status: "idle",
    waitingFor: null,
    lastError: null,
    messageCount: 2,
    from: "end",
    messages: [
      { id: "msg_user1", role: "user", createdAt: 1, text: SECRET_PROMPT, truncated: false, toolCalls: [], error: null },
      { id: "msg_reply1", role: "assistant", createdAt: 2, text: SECRET_REPLY, truncated: false, toolCalls: [], error: null },
    ],
    nextCursor: null,
  }
  const adapter: HarnessAdapter = {
    creation: "at_most_once",
    sendReplay: "idempotent",
    async create(command) {
      calls.push(`create:${command.workspaceId ?? ""}`)
      return { sessionId: "ses_launch", workspaceId: command.workspaceId ?? "ws_docs" }
    },
    async send(_receipt, input) {
      calls.push(`send:${input.prompt}`)
      return { messageId: input.messageId, alreadyPresent: false }
    },
    async read() {
      calls.push("read")
      return page
    },
    async stop() {
      calls.push("stop")
      return { stopped: true, reason: null }
    },
    async observe() {
      observed += 1
      return { ...observation, observedAt: 1_000 + observed }
    },
    async answer(_receipt, input) {
      answers.push(input)
    },
  }
  let journal: Journal = emptyJournal()
  const store = { load: async () => structuredClone(journal), save: async (next: Journal) => void (journal = structuredClone(next)) }
  return { adapter, store, calls, answers, set: (next: Omit<Progress, "observedAt">) => void (observation = next) }
}

test("a computer registers, publishes its folders and sessions, and only its owner sees them", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const other = t.member("other@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  const [payload] = token.split(".")
  assert.deepEqual(JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")).c, CAPABILITIES, "the session capabilities are signed into the credential")

  const work = await t.den("/v1/automation-runner/work", token)
  assert.deepEqual(work.body, { items: [], sessionAccess: { ceiling: "all", optIn: false } })
  const report = {
    access: "all",
    chosen: true,
    sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local", title: "Quarterly numbers", engine: "v2", updatedAt: Date.now(), working: true }],
  }
  const reported = await t.den("/v1/session-runners/sessions", token, { method: "PUT", body: report })
  assert.equal(reported.status, 200)
  assert.deepEqual(reported.body.sessionAccess, { ceiling: "all", optIn: false })

  const mine = sessionsOf((await t.den("/v1/sessions", dev.key)).body)
  assert.equal(mine.computers.length, 1)
  assert.deepEqual([mine.computers[0]?.computerId, mine.computers[0]?.label, mine.computers[0]?.platform, mine.computers[0]?.online], [runnerId, "Dev's MacBook", "darwin", true])
  assert.equal(mine.computers[0]?.effectiveAccess, "all")
  assert.equal(mine.sessions.length, 1)
  const local = mine.sessions[0]
  assert.deepEqual([local?.title, local?.workspaceName, local?.state, local?.reach, local?.origin], ["Quarterly numbers", "Launch docs", "running", "attachable", "local"])
  const ref = sessionRefFor(runnerId, "ws_docs", "ses_local")
  assert.equal(local?.key, ref)

  const theirs = sessionsOf((await t.den("/v1/sessions", other.key)).body)
  assert.deepEqual([theirs.computers, theirs.sessions], [[], []], "another member sees none of it")
  for (const [path, init] of [
    ["/v1/remote-sessions/create", { body: { computerId: runnerId, prompt: "hello" } }],
    ["/v1/remote-sessions/attach", { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } }],
    ["/v1/remote-sessions/read", { body: { sessionRef: ref } }],
    [`/v1/remote-sessions/tail/${ref}`, {}],
    [`/v1/remote-sessions/computers/${runnerId}`, {}],
  ] as const) {
    const refused = await t.den(path, other.key, init)
    assert.equal(refused.status, 404, path)
    assert.match(String(refused.body.error), /^unknown_/)
  }
  const stolen = await t.den("/v1/session-runners/token", other.key, { body: { ...t.registration(runnerId), capabilities: CAPABILITIES } })
  assert.deepEqual([stolen.status, stolen.body.error], [409, "automation_runner_identity_conflict"], "nobody else can take over the computer's identity")
  assert.equal((await t.den("/v1/automation-runner/work", token)).status, 200)
})

test("a phone prompt reaches the computer through the shared runner core, and approvals and results come back", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  await t.den("/v1/push/devices", dev.key, { body: { token: "ab".repeat(32), environment: "sandbox", name: "Dev's iPhone" } })
  await t.admin("PATCH", "/settings", { mobileApp: { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: APNS_KEY } })

  const transport = createRemoteSessionTransport({ baseUrl: `${PUBLIC_URL}/api/den`, token: () => token, fetch: routeTo(t) })
  const native = harness()
  const runner = createSessionRunner({ adapter: native.adapter, store: native.store, transport, sessionAccess: () => "all" })
  const signal = new AbortController().signal

  const phone = await openStream(t, "/v1/remote-sessions/stream", dev.key)
  const announcements = await openStream(t, "/v1/automation-runners/events", token, { "x-openwork-remote-session-push": "1" })
  await phone.next("snapshot")

  const created = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", prompt: SECRET_PROMPT } })
  assert.equal(created.status, 200)
  assert.deepEqual([created.body.state, created.body.kind, created.body.computerId], ["queued", "create", runnerId])
  const commandId = String(created.body.commandId)
  await announcements.next("remote_session_work_available", (data) => data.type === "remote_session_work_available")
  const listed = sessionsOf((await t.den("/v1/sessions", dev.key)).body)
  assert.deepEqual(listed.sessions.map((session) => [session.state, session.commandId]), [["starting", commandId]])

  const work = await t.den("/v1/automation-runner/work", token)
  assert.deepEqual(work.body.items, [{ kind: "remote_session_create", commandId }])
  const command = await transport.claimCommand(commandId, signal)
  assert.deepEqual([command.kind, command.prompt, command.workspaceId], ["remote_session_create", SECRET_PROMPT, "ws_docs"])
  const complete = await runner.accept(command, signal)
  assert.deepEqual(complete, { status: "delivered", sessionId: "ses_launch", workspaceId: "ws_docs" })
  assert.deepEqual(native.calls, ["create:ws_docs", `send:${SECRET_PROMPT}`])
  const ref = sessionRefFor(runnerId, "ws_docs", "ses_launch")
  const started = await phone.next("command", (data) => data.commandId === commandId && data.state === "started")
  assert.equal(started.sessionRef, ref)

  await runner.reconcile(signal)
  const running = await phone.next("session", (data) => record(data.session).state === "running")
  assert.deepEqual([record(running.session).sessionRef, record(running.session).origin, record(running.session).reach], [ref, "remote", "reachable"])

  native.set({ status: "waiting", waitingFor: "permission", latestStep: "Run a command", pending: { kind: "permission", requestId: "per_rm", title: "Run a command", detail: "", command: "rm -rf build" } })
  await runner.reconcile(signal)
  const waiting = record((await phone.next("session", (data) => record(data.session).state === "waiting")).session)
  assert.deepEqual(waiting.pending, { kind: "permission", requestId: "per_rm", title: "Run a command" })
  assert.equal(record(waiting.pendingDetail).command, "rm -rf build")
  await t.services.push.settled()
  assert.equal(t.pushed.length, 1)
  const alert = JSON.parse(t.pushed[0]?.body ?? "{}")
  assert.deepEqual(alert, {
    aps: { alert: { title: "Seyali Agent", body: "A session needs your approval" }, sound: "default", "thread-id": ref },
    sessionRef: ref,
    computerId: runnerId,
    kind: "permission",
  })
  assert.equal(t.pushed[0]?.host, "api.sandbox.push.apple.com")
  assert.doesNotMatch(JSON.stringify(t.pushed), /Bluebird|rm -rf|Run a command/, "the notification carries no task content")

  const always = await t.den("/v1/remote-sessions/answer", dev.key, { body: { sessionRef: ref, kind: "permission", requestId: "per_rm", decision: "always" } })
  assert.deepEqual([always.status, always.body.error], [400, "always_not_supported"])
  const answered = await t.den("/v1/remote-sessions/answer", dev.key, { body: { sessionRef: ref, kind: "permission", requestId: "per_rm", decision: "once" } })
  assert.deepEqual([answered.body.state, answered.body.commandId], ["pending", commandId])
  const pending = await transport.pendingRequests(signal)
  assert.equal(pending.length, 1)
  const request = await transport.claimRequest(pending[0]?.requestId ?? "", signal)
  assert.deepEqual([request.action, request.commandId, request.sessionId, request.workspaceId], ["answer", commandId, "ses_launch", "ws_docs"])
  assert.equal((await runner.execute(request, signal)).status, "done")
  assert.deepEqual(native.answers, [{ kind: "permission", requestId: "per_rm", decision: "once" }])
  const answer = await t.den(`/v1/remote-sessions/requests/${answered.body.requestId}`, dev.key)
  assert.deepEqual([answer.body.state, answer.body.answeredRequestId, answer.body.alreadyAnswered], ["answered", "per_rm", false])

  native.set({ status: "running", latestStep: "Write files" })
  await runner.reconcile(signal)
  const followUp = t.den("/v1/remote-sessions/send", dev.key, { body: { commandId, prompt: "Add a short PS", waitMs: 2_000 } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [sendRequest] = await transport.pendingRequests(signal)
  await runner.execute(await transport.claimRequest(sendRequest?.requestId ?? "", signal), signal)
  const sent = await followUp
  assert.deepEqual([sent.body.state, sent.body.alreadyPresent], ["sent", false])
  assert.match(String(sent.body.messageId), /^msg_/)
  assert.equal(native.calls.at(-1), "send:Add a short PS")
  native.set({ status: "running", latestStep: "Edit files" })
  await runner.reconcile(signal)

  const read = t.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: ref, limit: 20, waitMs: 2_000 } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [readRequest] = await transport.pendingRequests(signal)
  await runner.execute(await transport.claimRequest(readRequest?.requestId ?? "", signal), signal)
  const transcript = await read
  assert.equal(transcript.body.state, "done")
  assert.deepEqual(transcript.body.messages.map((message: { text: string }) => message.text), [SECRET_PROMPT, SECRET_REPLY])

  native.set({ status: "idle", finalText: SECRET_REPLY })
  await runner.reconcile(signal)
  const idle = record((await phone.next("session", (data) => record(data.session).state === "idle")).session)
  assert.equal(idle.preview, SECRET_REPLY)
  await t.services.push.settled()
  assert.deepEqual(t.pushed.map((push) => JSON.parse(push.body).kind), ["permission", "finished"])
  assert.equal(JSON.parse(t.pushed[1]?.body ?? "{}").aps.alert.body, "A session finished")

  const stopped = t.den("/v1/remote-sessions/stop", dev.key, { body: { sessionRef: ref, waitMs: 2_000 } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [stopRequest] = await transport.pendingRequests(signal)
  await runner.execute(await transport.claimRequest(stopRequest?.requestId ?? "", signal), signal)
  assert.equal((await stopped).body.state, "stopped")

  const audit = AuditList.parse(await (await t.admin("GET", "/audit")).json())
  const commands = audit.data.filter((entry) => entry.action.startsWith("remote_session."))
  assert.deepEqual(commands.map((entry) => entry.action), ["remote_session.create", "remote_session.answer", "remote_session.send", "remote_session.stop"])
  assert.ok(commands.every((entry) => entry.actor === "dev@paraframes.org" && entry.target === runnerId))
  assert.equal(commands[1]?.detail.decision, "once")
  assert.doesNotMatch(JSON.stringify(audit.data), /Bluebird|short PS/, "the audit log names the command, never its text")
  await phone.close()
  await announcements.close()
})

test("a computer that goes offline shows as offline and refuses new commands with a clear error", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  const announcements = await openStream(t, "/v1/automation-runners/events", token, { "x-openwork-remote-session-push": "1" })
  assert.equal(t.services.hub.runnerStreams(runnerId), 1)
  t.clock.offset += ONLINE_WINDOW_MS * 2
  assert.equal(sessionsOf((await t.den("/v1/sessions", dev.key)).body).computers[0]?.online, true, "an open announcement stream keeps the computer online")
  await announcements.close()
  await announcements.closed()
  assert.equal(t.services.hub.runnerStreams(runnerId), 0)
  assert.equal(sessionsOf((await t.den("/v1/sessions", dev.key)).body).computers[0]?.online, true, "a dropped stream gets a moment to reconnect")
  t.clock.offset += STREAM_GRACE_MS + 1
  const offline = sessionsOf((await t.den("/v1/sessions", dev.key)).body).computers[0]
  assert.equal(offline?.online, false)
  assert.ok(offline?.lastSeenAt)
  const refused = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, prompt: "Anything" } })
  assert.deepEqual([refused.status, refused.body.error, refused.body.retryable], [409, "desktop_offline", true])

  await t.den("/v1/automation-runner/work", token)
  assert.equal(sessionsOf((await t.den("/v1/sessions", dev.key)).body).computers[0]?.online, true, "polling again brings it back")
  const queued = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, prompt: "Anything" } })
  t.clock.offset += 11 * 60_000
  const expired = await t.den(`/v1/remote-sessions/commands/${queued.body.commandId}`, dev.key)
  assert.deepEqual([expired.body.state, expired.body.error.code, expired.body.error.retryable], ["failed", "command_expired", true])
  const claim = await t.den(`/v1/remote-session-commands/${queued.body.commandId}/claim`, token, { body: {} })
  assert.deepEqual([claim.status, claim.body.error], [409, "command_expired"])
})

test("commands are claimed once and acknowledged idempotently, and the access the owner chose is enforced", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  const laptop = await computer(t, dev.key, "runner-dev-other-laptop")
  await t.den("/v1/session-runners/sessions", token, {
    method: "PUT",
    body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local", title: "Numbers", engine: "v2", updatedAt: Date.now() }] },
  })
  const first = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  assert.deepEqual([first.body.state, first.body.kind], ["queued", "attach"])
  const again = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  assert.equal(again.body.commandId, first.body.commandId, "a second attach while the first is queued reuses it")
  const id = String(first.body.commandId)

  assert.equal((await t.den(`/v1/remote-session-commands/${id}/claim`, laptop.token, { body: {} })).status, 404, "only the chosen computer can claim it")
  const claimed = await t.den(`/v1/remote-session-commands/${id}/claim`, token, { body: {} })
  assert.deepEqual(claimed.body.assignment, { commandId: id, kind: "remote_session_attach", title: "Numbers", prompt: null, model: null, expiresAt: claimed.body.assignment.expiresAt, workspaceId: "ws_docs", sessionId: "ses_local" })
  assert.deepEqual((await t.den(`/v1/remote-session-commands/${id}/claim`, token, { body: {} })).body, claimed.body, "claiming again returns the same assignment")
  const done = { status: "delivered", sessionId: "ses_local", workspaceId: "ws_docs" }
  const acknowledged = await t.den(`/v1/remote-session-commands/${id}/complete`, token, { body: done })
  assert.deepEqual(acknowledged.body, { command: { id, ...done } })
  assert.deepEqual((await t.den(`/v1/remote-session-commands/${id}/complete`, token, { body: done })).body, acknowledged.body, "a repeated acknowledgement is accepted")
  assert.deepEqual((await t.den(`/v1/remote-session-commands/cmd_forgotten/complete`, token, { body: done })).body.command.id, "cmd_forgotten", "an unknown command is acknowledged so the computer stops retrying")

  const report = (commandId: string, observedAt: number) => t.den(`/v1/remote-session-commands/${commandId}/session`, token, { body: { status: "running", observedAt } })
  assert.equal((await report(id, 10)).body.ok, true)
  const stale = await report(id, 5)
  assert.deepEqual([stale.status, stale.body.error, stale.body.lastObservedAt], [409, "command_session_stale", 10])
  assert.deepEqual([(await report("cmd_unknown", 11)).status, (await report("cmd_unknown", 11)).body.error], [404, "command_not_found"])

  const held = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  assert.deepEqual([held.body.state, held.body.commandId], ["attached", id], "an attached session is not attached twice")
  const listed = sessionsOf((await t.den("/v1/sessions", dev.key)).body).sessions
  assert.deepEqual(listed.map((session) => [session.reach, session.commandId]), [["reachable", id]])

  await t.den("/v1/session-runners/sessions", token, { method: "PUT", body: { access: "created", chosen: true, sessions: [] } })
  const narrowed = await t.den("/v1/remote-sessions/read", dev.key, { body: { commandId: id } })
  assert.deepEqual([narrowed.status, narrowed.body.error], [409, "session_access_denied"], "an attached session is out of reach once the owner allows only sessions their phone started")
  await t.den("/v1/session-runners/sessions", token, { method: "PUT", body: { access: "off", chosen: true, sessions: [] } })
  const off = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, prompt: "Anything" } })
  assert.deepEqual([off.status, off.body.error], [409, "remote_access_off"])
})

test("a console restart keeps which command holds each session, so the phone reads and steers them without attaching again", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  await t.den("/v1/session-runners/sessions", token, {
    method: "PUT",
    body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local", title: "Model training", engine: "v2", updatedAt: Date.now() }] },
  })
  const created = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", prompt: SECRET_PROMPT } })
  const createId = String(created.body.commandId)
  await t.den(`/v1/remote-session-commands/${createId}/claim`, token, { body: {} })
  await t.den(`/v1/remote-session-commands/${createId}/complete`, token, { body: { status: "delivered", sessionId: "ses_launch", workspaceId: "ws_docs" } })
  const attached = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  const attachId = String(attached.body.commandId)
  await t.den(`/v1/remote-session-commands/${attachId}/claim`, token, { body: {} })
  await t.den(`/v1/remote-session-commands/${attachId}/complete`, token, { body: { status: "delivered", sessionId: "ses_local", workspaceId: "ws_docs" } })
  const dump = JSON.stringify(t.db.prepare("SELECT * FROM remote_session_holders").all())
  assert.doesNotMatch(dump, /Bluebird|Model training/, "only ids are kept")

  const after = t.restart()
  const listed = sessionsOf((await after.den("/v1/sessions", dev.key)).body).sessions
  const reach = new Map(listed.map((session) => [session.sessionId, [session.reach, session.commandId]]))
  assert.deepEqual(reach.get("ses_launch"), ["reachable", createId], "the phone's session is reachable through the same command")
  assert.deepEqual(reach.get("ses_local"), ["reachable", attachId], "the attached session too")

  const read = await after.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: sessionRefFor(runnerId, "ws_docs", "ses_launch") } })
  const requestId = String(read.body.requestId)
  const claimed = await after.den(`/v1/remote-session-requests/${requestId}/claim`, token, { body: {} })
  assert.equal(claimed.body.assignment.commandId, createId, "the computer's journal still knows this command")
  const tail = { title: "Launch email", status: "idle", waitingFor: null, lastError: null, messageCount: 0, from: "end", messages: [], nextCursor: null }
  await after.den(`/v1/remote-session-requests/${requestId}/complete`, token, { body: { status: "done", outcome: { action: "read", result: tail } } })
  assert.equal((await after.den("/v1/remote-sessions/read", dev.key, { body: { requestId } })).body.state, "done")

  assert.equal((await after.den(`/v1/remote-session-commands/${createId}/session`, token, { body: { status: "idle", observedAt: 1, tail } })).status, 200, "progress for a kept command is accepted")
  const titled = sessionsOf((await after.den("/v1/sessions", dev.key)).body).sessions.find((session) => session.sessionId === "ses_launch")
  assert.equal(titled?.title, "Launch email", "the title comes back from the computer's report")

  const local = await after.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: sessionRefFor(runnerId, "ws_docs", "ses_local") } })
  const localId = String(local.body.requestId)
  await after.den(`/v1/remote-session-requests/${localId}/claim`, token, { body: {} })
  await after.den(`/v1/remote-session-requests/${localId}/complete`, token, { body: { status: "failed", error: { code: "unknown_receipt", message: "Connect to this session again." } } })
  await after.den("/v1/session-runners/sessions", token, {
    method: "PUT",
    body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local", title: "Model training", engine: "v2", updatedAt: Date.now() }] },
  })
  const released = sessionsOf((await after.den("/v1/sessions", dev.key)).body).sessions.find((session) => session.sessionId === "ses_local")
  assert.equal(released?.reach, "attachable", "a command the computer no longer knows lets the phone attach again")
  assert.equal(record(t.db.prepare("SELECT count(*) AS n FROM remote_session_holders").get()).n, 1)

  after.services.hub.disconnect(runnerId)
  assert.equal(record(t.db.prepare("SELECT count(*) AS n FROM remote_session_holders").get()).n, 0, "a disconnected computer's sessions are forgotten")
  const again = t.restart()
  assert.deepEqual(sessionsOf((await again.den("/v1/sessions", dev.key)).body).sessions, [])
})

test("the phone's stream follows an attach: connecting while the computer opens it, attachable again when it refuses", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  await t.den("/v1/session-runners/sessions", token, {
    method: "PUT",
    body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local", title: "Numbers", engine: "v2", updatedAt: Date.now() }] },
  })
  const phone = await openStream(t, "/v1/remote-sessions/stream", dev.key)
  await phone.next("snapshot")
  const ref = sessionRefFor(runnerId, "ws_docs", "ses_local")
  const reachOf = (data: Record<string, unknown>) => (record(data.session).sessionRef === ref ? record(data.session).reach : null)

  const first = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  const id = String(first.body.commandId)
  await phone.next("session", (data) => reachOf(data) === "connecting")
  await t.den(`/v1/remote-session-commands/${id}/claim`, token, { body: {} })
  const from = phone.events.length
  const error = { code: "session_unavailable", message: "That session is not in this folder on this computer." }
  await t.den(`/v1/remote-session-commands/${id}/complete`, token, { body: { status: "failed", error } })
  await phone.next("session", (data) => reachOf(data) === "attachable", from)
  const failed = await t.den(`/v1/remote-sessions/commands/${id}`, dev.key)
  assert.deepEqual([failed.body.state, failed.body.error.message], ["failed", error.message])

  const second = await t.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", sessionId: "ses_local" } })
  assert.notEqual(second.body.commandId, id, "a refused attach can be tried again")
  t.clock.offset += 11 * 60_000
  const expiredFrom = phone.events.length
  const expired = await t.den(`/v1/remote-sessions/commands/${second.body.commandId}`, dev.key)
  assert.equal(expired.body.error.code, "command_expired")
  await phone.next("session", (data) => reachOf(data) === "attachable", expiredFrom)
  phone.close()
})

test("signing out and an admin disconnect end the computer's credential and the phone's devices", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  await t.den("/v1/push/devices", dev.key, { body: { token: "cd".repeat(32) } })
  const phone = await openStream(t, "/v1/remote-sessions/stream", dev.key)
  await phone.next("snapshot")

  const computers = ComputerList.parse(await (await t.admin("GET", "/computers")).json())
  assert.deepEqual(computers.computers.map((item) => [item.computerId, item.email, item.online, item.label]), [[runnerId, "dev@paraframes.org", true, "Dev's MacBook"]])
  assert.equal(computers.devices.length, 1)
  const disconnected = await t.admin("POST", `/computers/${runnerId}/disconnect`)
  assert.equal(disconnected.status, 200)
  const refused = await t.den("/v1/automation-runner/work", token)
  assert.deepEqual([refused.status, refused.body.error], [403, "computer_disconnected"], "the desktop learns it was disconnected")
  const remint = await t.den("/v1/session-runners/token", dev.key, { body: { ...t.registration(runnerId), capabilities: CAPABILITIES } })
  assert.deepEqual([remint.status, remint.body.error], [403, "computer_disconnected"], "the old sign-in cannot reconnect it")
  assert.deepEqual(sessionsOf((await t.den("/v1/sessions", dev.key)).body).computers, [])
  await new Promise((resolve) => setTimeout(resolve, 2))
  const fresh = issueKey(t.db, { memberId: dev.record.id, kind: "personal", name: "Seyali Agent desktop" }).secret
  const reconnected = await t.den("/v1/session-runners/token", fresh, { body: { ...t.registration(runnerId), capabilities: CAPABILITIES } })
  assert.equal(reconnected.status, 200, "signing in again on the computer connects it again")
  const audit = AuditList.parse(await (await t.admin("GET", "/audit")).json())
  assert.ok(audit.data.some((entry) => entry.action === "computer.disconnected" && entry.target === runnerId))

  const freshToken = String(reconnected.body.token)
  assert.equal((await t.den("/api/auth/sign-out", fresh, { method: "POST" })).status, 200)
  assert.equal((await t.den("/v1/automation-runner/work", freshToken)).status, 401, "signing out on the computer ends its runner credential")
  assert.equal((await t.den("/v1/push/devices", dev.key)).body.devices.length, 1, "devices of another sign-in stay")

  await t.admin("POST", `/members/${dev.record.id}/sign-out`)
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM push_devices").get()?.n, 0, "signing out everywhere removes the member's phones")
  await t.admin("POST", `/computers/${runnerId}/disconnect`)
  await phone.closed()
  assert.ok(phone.events.every((event) => event.event !== "snapshot" || record(event.data).computers !== undefined))
})

test("a phone that signs out loses its stream and its registered devices", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token } = await computer(t, dev.key)
  const phoneKey = issueKey(t.db, { memberId: dev.record.id, kind: "personal", name: "Seyali Agent iPhone" }).secret
  await t.den("/v1/push/devices", phoneKey, { body: { token: "ef".repeat(32) } })
  const phone = await openStream(t, "/v1/remote-sessions/stream", phoneKey)
  await phone.next("snapshot")
  assert.equal((await t.den("/api/auth/sign-out", phoneKey, { method: "POST" })).status, 200)
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM push_devices").get()?.n, 0)
  await t.den("/v1/automation-runner/inventory", token, { method: "PUT", body: { computer: { label: "Renamed", platform: "darwin", appVersion: "0.2.0" }, workspaces: [] } })
  await phone.closed()
  assert.ok(!phone.events.some((event) => event.event === "snapshot" && JSON.stringify(event.data).includes("Renamed")), "nothing reaches a signed-out phone")
})

test("zero data retention relays transcripts without keeping them, and nothing is written to the database", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const { token, runnerId } = await computer(t, dev.key)
  const created = await t.den("/v1/remote-sessions/create", dev.key, { body: { computerId: runnerId, workspaceId: "ws_docs", prompt: SECRET_PROMPT } })
  const id = String(created.body.commandId)
  await t.den(`/v1/remote-session-commands/${id}/claim`, token, { body: {} })
  await t.den(`/v1/remote-session-commands/${id}/complete`, token, { body: { status: "delivered", sessionId: "ses_launch", workspaceId: "ws_docs" } })
  const ref = sessionRefFor(runnerId, "ws_docs", "ses_launch")
  const tail = {
    title: "Launch email",
    status: "idle",
    waitingFor: null,
    lastError: null,
    messageCount: 1,
    from: "end",
    messages: [{ id: "msg_reply1", role: "assistant", createdAt: 2, text: SECRET_REPLY, truncated: false, toolCalls: [], error: null }],
    nextCursor: null,
  }
  const report = (observedAt: number) => t.den(`/v1/remote-session-commands/${id}/session`, token, { body: { status: "idle", finalText: SECRET_REPLY, tail, observedAt } })

  const watcher = await openStream(t, `/v1/remote-sessions/stream?sessionRef=${ref}`, dev.key)
  await watcher.next("snapshot")
  assert.equal((await report(1)).status, 200)
  const relayed = await watcher.next("session", (data) => isRecord(data.tail))
  assert.equal(record(relayed.tail).messageCount, 1, "the tail is relayed live")
  assert.equal(record((await t.den(`/v1/remote-sessions/tail/${ref}`, dev.key)).body.tail).title, "Launch email", "without zero data retention the tail is cached in memory")

  await t.admin("PATCH", "/settings", { zeroDataRetention: true })
  assert.equal((await report(2)).status, 200)
  assert.equal((await t.den(`/v1/remote-sessions/tail/${ref}`, dev.key)).body.tail, null, "with zero data retention the tail is not kept, even in memory")
  const raw = (await t.den("/v1/sessions", dev.key)).body
  assert.equal(sessionsOf(raw).sessions[0]?.state, "idle")
  assert.equal(raw.sessions[0].preview, null, "nor is the final answer")

  const read = await t.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: ref } })
  const requestId = String(read.body.requestId)
  await t.den(`/v1/remote-session-requests/${requestId}/claim`, token, { body: {} })
  await t.den(`/v1/remote-session-requests/${requestId}/complete`, token, { body: { status: "done", outcome: { action: "read", result: tail } } })
  const answer = await t.den("/v1/remote-sessions/read", dev.key, { body: { requestId } })
  assert.deepEqual([answer.body.state, answer.body.messages[0].text], ["done", SECRET_REPLY])
  assert.equal((await t.den("/v1/remote-sessions/read", dev.key, { body: { requestId } })).status, 404, "a relayed transcript is gone once the phone has it")

  const tables = t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(record(row).name))
  const dump = tables.map((table) => JSON.stringify(t.db.prepare(`SELECT * FROM "${table}"`).all())).join("\n")
  assert.doesNotMatch(dump, /Bluebird/, "no prompt, title, transcript or reply text is written to the database")
  await watcher.close()
})
