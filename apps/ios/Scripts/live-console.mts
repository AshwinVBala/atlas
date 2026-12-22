import { serve } from "../../seyali-admin/node_modules/@hono/node-server/dist/index.mjs"
import { automationSetup } from "../../seyali-admin/test/helpers.ts"

const port = Number.parseInt(process.env.PORT ?? "8797", 10)
const t = automationSetup()
const dev = t.member("dev@paraframes.org")
const MAC = "mac-live-7f3c2a1e-0b6d-4c9e-8a12-5e9d0c3b7f68"
const CAPS = ["remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1"]
const models = [{ providerId: "lpr_seyali", modelId: "qwen-coder", name: "Qwen Coder" }, { providerId: "lpr_seyali", modelId: "gpt-5", name: "GPT-5" }]
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Message = { id: string; role: "user" | "assistant"; createdAt: number; completedAt: number | null; text: string; truncated: boolean; toolCalls: unknown[]; error: null; parts: unknown[] }
type Session = { commandId: string; sessionId: string; workspaceId: string; messages: Message[]; observed: number; pending: string | null; status: string }
const sessions = new Map<string, Session>()

const minted = await t.den("/v1/session-runners/token", dev.key, {
  body: { runnerId: MAC, protocolVersion: 1, supportedExecutionTargets: ["desktop"], capabilities: CAPS, appVersion: "1.0.0", platform: "darwin", concurrency: 1 },
})
const token = String(minted.body.token)
await t.den("/v1/automation-runner/inventory", token, {
  method: "PUT",
  body: {
    computer: { label: "Live Mac", platform: "darwin", appVersion: "1.0.0" },
    workspaces: [
      { workspaceId: "ws_docs", name: "Launch docs", active: true, engine: "v2", defaultModel: { providerId: "lpr_seyali", modelId: "qwen-coder" }, models },
      { workspaceId: "ws_site", name: "Website", active: false, engine: "v2", defaultModel: null, models },
    ],
  },
})
await t.den("/v1/session-runners/sessions", token, {
  method: "PUT",
  body: { access: "all", chosen: true, sessions: [{ workspaceId: "ws_docs", sessionId: "ses_local1", title: "Quarterly numbers", engine: "v2", updatedAt: Date.now(), working: false }] },
})

const message = (role: "user" | "assistant", text: string, parts: unknown[] = [{ type: "text", text }]): Message => ({
  id: `msg_${role}${Date.now()}${Math.floor(Math.random() * 1000)}`,
  role,
  createdAt: Date.now(),
  completedAt: role === "assistant" ? Date.now() : null,
  text,
  truncated: false,
  toolCalls: [],
  error: null,
  parts,
})

const tail = (session: Session) => ({
  title: "Live task",
  status: session.status,
  waitingFor: session.pending ? "permission" : null,
  lastError: null,
  messageCount: session.messages.length,
  from: "end",
  messages: session.messages.slice(-20),
  nextCursor: null,
  historyScope: "full",
})

async function report(session: Session, status: string, extra: Record<string, unknown> = {}) {
  session.status = status
  session.observed = Math.max(Date.now(), session.observed + 1)
  await t.den(`/v1/remote-session-commands/${session.commandId}/session`, token, {
    body: { status, engine: "v2", messageCount: session.messages.length, tail: tail(session), observedAt: session.observed, ...extra },
  })
}

async function start(session: Session, prompt: string) {
  session.messages.push(message("user", prompt))
  session.messages.push({
    ...message("assistant", "", [{ type: "tool", id: `call_${session.messages.length}`, name: "read", status: "completed", input: "{\"filePath\":\"/Users/dev/launch/notes.md\"}", output: "Launch notes", error: null, truncated: false }]),
    completedAt: null,
  })
  await report(session, "running", { latestStep: "Read notes.md" })
  await sleep(300)
  session.pending = `per_${session.commandId.slice(-6)}`
  await report(session, "waiting", {
    waitingFor: "permission",
    latestStep: "Run a command",
    pending: { kind: "permission", requestId: session.pending, title: "Run a command", detail: "In Launch docs", command: "npm test" },
  })
}

async function finish(session: Session, reply: string) {
  session.pending = null
  await report(session, "running", { latestStep: "Run tests" })
  await sleep(300)
  session.messages.push(message("assistant", reply))
  await report(session, "idle", { finalText: reply })
}

async function handleCommand(commandId: string) {
  const claimed = await t.den(`/v1/remote-session-commands/${commandId}/claim`, token, { body: {} })
  if (claimed.status !== 200) return
  const assignment = claimed.body.assignment
  const sessionId = assignment.kind === "remote_session_attach" ? String(assignment.sessionId) : `ses_live${sessions.size + 1}`
  const workspaceId = String(assignment.workspaceId ?? "ws_docs")
  await t.den(`/v1/remote-session-commands/${commandId}/complete`, token, { body: { status: "delivered", sessionId, workspaceId } })
  const session: Session = { commandId, sessionId, workspaceId, messages: [], observed: 0, pending: null, status: "idle" }
  sessions.set(commandId, session)
  if (assignment.kind === "remote_session_create") void start(session, String(assignment.prompt ?? ""))
  else await report(session, "idle")
}

async function handleRequest(requestId: string) {
  const claimed = await t.den(`/v1/remote-session-requests/${requestId}/claim`, token, { body: {} })
  if (claimed.status !== 200) return
  const assignment = claimed.body.assignment
  const session = sessions.get(String(assignment.commandId))
  const complete = (outcome: unknown) => t.den(`/v1/remote-session-requests/${requestId}/complete`, token, { body: { status: "done", outcome } })
  if (!session) {
    await t.den(`/v1/remote-session-requests/${requestId}/complete`, token, { body: { status: "failed", error: { code: "unknown_receipt", message: "No such session here." } } })
    return
  }
  const input = assignment.input
  if (assignment.action === "read") await complete({ action: "read", result: tail(session) })
  if (assignment.action === "stop") {
    await complete({ action: "stop", result: { stopped: true, reason: null } })
    await report(session, "idle")
  }
  if (assignment.action === "send") {
    await complete({ action: "send", result: { messageId: input.messageId, alreadyPresent: false } })
    session.messages.push({ ...message("user", String(input.prompt)), id: String(input.messageId) })
    void finish(session, `Added: ${String(input.prompt)}`)
  }
  if (assignment.action === "answer") {
    if (input.kind !== "permission" || input.requestId !== session.pending) {
      await t.den(`/v1/remote-session-requests/${requestId}/complete`, token, { body: { status: "failed", error: { code: "stale_request", message: "That request was already answered on the computer." } } })
      return
    }
    await complete({ action: "answer", result: { requestId: input.requestId, alreadyAnswered: false } })
    void finish(session, input.decision === "once" ? "Done. The tests pass." : "Understood, I did not run the tests.")
  }
}

serve({ fetch: t.app.fetch, port, hostname: "127.0.0.1" })
process.stdout.write(`SEYALI_TEST_PHONE_CONSOLE_URL=http://127.0.0.1:${port}\nSEYALI_TEST_PHONE_CONSOLE_KEY=${dev.key}\n`)

for (;;) {
  const work = await t.den("/v1/automation-runner/work", token)
  for (const item of work.body.items ?? []) {
    if (item.kind === "remote_session_create" || item.kind === "remote_session_attach") await handleCommand(String(item.commandId))
    if (item.kind === "remote_session_request") await handleRequest(String(item.requestId))
  }
  await sleep(200)
}
