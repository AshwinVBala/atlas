import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { memberSessionListResponseSchema } from "@openwork/types/den/remote-sessions"
import { isRecord, record } from "../src/json.ts"
import { sessionRefFor } from "../src/remote-sessions.ts"
import { automationSetup, PUBLIC_URL } from "./helpers.ts"

const ELECTRON_RUNNER = new URL("../../desktop/electron/automation-runner.mjs", import.meta.url).href
const BUILT = ["../../../packages/headless-threads/dist/index.js", "../../../packages/remote-sessions/dist/index.js"].every((path) => existsSync(new URL(path, import.meta.url)))
const UNBUILT = "the desktop's runner packages are not built: run npm run test:electron-runner"
const CAPABILITIES = [
  "model_attention_v1",
  "remote_session_v1",
  "remote_session_control_v1",
  "remote_session_recovery_v1",
  "remote_session_answer_v1",
  "remote_session_access_v1",
  "remote_session_choice_v1",
]
const LOCAL = "https://native.invalid"
const WORKSPACE = "ws_docs"
const SESSION = "ses_local"

function nativeOpenWork() {
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: `msg_native${6 - index}`, role: index % 2 ? "user" : "assistant", text: `step ${6 - index}` }))
  const native = `/workspace/${WORKSPACE}/opencode2/api/session`
  const json = (body: unknown, status = 200) => Response.json(body, { status })
  return async (url: URL) => {
    const path = url.pathname
    if (path === "/workspaces") return json({ items: [{ id: WORKSPACE, name: "Launch docs" }], activeId: WORKSPACE })
    if (path === "/experimental/engine-v2-preview/status") return json({ enabled: true, chatRouting: true })
    if (path === `${native}/active`) return json({ data: {} })
    if (path === native && url.searchParams.has("parentID")) return json({ data: [] })
    if (path === native) return json({ data: [{ id: SESSION, title: "Quarterly numbers", time: { created: 1, updated: Date.now() } }], cursor: { next: null } })
    if (!path.startsWith(`${native}/`)) return json({ error: "not_found" }, 404)
    const [sessionId, action] = path.slice(native.length + 1).split("/")
    if (sessionId !== SESSION) return json({ error: "not_found" }, 404)
    if (!action) return json({ data: { id: SESSION, title: "Quarterly numbers" } })
    if (action === "permission" || action === "form") return json([])
    if (action !== "message") return json({ error: "not_found" }, 404)
    const cursor = Number(url.searchParams.get("cursor") ?? 0)
    const limit = Number(url.searchParams.get("limit") ?? 50)
    return json({ data: rows.slice(cursor, cursor + limit), cursor: { next: cursor + limit < rows.length ? String(cursor + limit) : null } })
  }
}

async function until<T>(check: () => Promise<T | undefined> | T | undefined, message: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    assert.ok(Date.now() < deadline, message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("the released Electron runner connects to the console, lists its sessions and opens one for the phone", { skip: BUILT ? false : UNBUILT }, async (t) => {
  const setup = automationSetup()
  const dev = setup.member("dev@paraframes.org")
  const runnerId = "runner-electron-laptop"
  const minted = await setup.den("/v1/automation-runners/token", dev.key, { body: { ...setup.registration(runnerId), capabilities: CAPABILITIES } })
  assert.equal(minted.status, 200)
  const root = await mkdtemp(join(tmpdir(), "seyali-electron-runner-"))
  const local = nativeOpenWork()
  const logs: string[] = []
  const loaded: unknown = await import(ELECTRON_RUNNER)
  const create = isRecord(loaded) ? loaded.createDesktopAutomationRunner : undefined
  if (typeof create !== "function") throw new Error("the Electron runner module has no createDesktopAutomationRunner")
  const runner = record(
    create({
      getJournalRoot: () => root,
      getLocalRuntime: () => ({ baseUrl: LOCAL, token: "local-token" }),
      describeComputer: async () => ({ label: "Dev's MacBook Pro", platform: "darwin", appVersion: "0.18.80" }),
      remoteSessionRequestPoll: { pollMs: 15 },
      sessionReportMinIntervalMs: 0,
      inventoryMinIntervalMs: 0,
      log: (message: string) => logs.push(message),
      fetchImpl: async (input: unknown, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.origin === LOCAL) return local(url)
        assert.equal(url.origin, PUBLIC_URL)
        return setup.app.request(`${url.pathname}${url.search}`, init)
      },
    }),
  )
  const call = (name: string, ...args: unknown[]): unknown => {
    const method = runner[name]
    if (typeof method !== "function") throw new Error(`the Electron runner has no ${name}`)
    return Reflect.apply(method, runner, args)
  }
  t.after(async () => {
    call("stop")
    await rm(root, { recursive: true, force: true })
  })
  call("configure", { baseUrl: `${PUBLIC_URL}/api/den`, runnerId, token: String(minted.body.token) })

  const sessions = async () => memberSessionListResponseSchema.parse((await setup.den("/v1/sessions", dev.key)).body)
  await until(async () => ((await sessions()).computers[0]?.label === "Dev's MacBook Pro" ? true : undefined), "the desktop reports its inventory")
  await until(() => (setup.services.hub.runnerStreams(runnerId) > 0 ? true : undefined), "the desktop opens the announcement stream")
  await until(() => {
    const access = record(call("getSessionAccess"))
    return access.supported === true && access.ceiling === "all" ? true : undefined
  }, "the desktop reads the organization's policy from the work poll")
  await call("setSessionAccess", "all")
  const listed = await until(async () => (await sessions()).sessions.find((session) => session.sessionId === SESSION), "the desktop reports its sessions")
  const computer = (await sessions()).computers[0]
  assert.deepEqual([computer?.online, computer?.effectiveAccess, computer?.chosen], [true, "all", true])
  assert.deepEqual([listed.title, listed.reach, listed.workspaceName], ["Quarterly numbers", "attachable", "Launch docs"])

  const attach = await setup.den("/v1/remote-sessions/attach", dev.key, { body: { computerId: runnerId, workspaceId: WORKSPACE, sessionId: SESSION, waitMs: 5_000 } })
  assert.equal(attach.body.state, "attached", JSON.stringify({ body: attach.body, logs }))
  const ref = sessionRefFor(runnerId, WORKSPACE, SESSION)
  assert.equal(attach.body.sessionRef, ref)

  const tail = await until(async () => {
    const cached = (await setup.den(`/v1/remote-sessions/tail/${ref}`, dev.key)).body
    return isRecord(cached.tail) ? cached.tail : undefined
  }, "the desktop reports progress with the latest messages")
  assert.ok(Array.isArray(tail.messages) && tail.messages.length > 0)

  const read = await setup.den("/v1/remote-sessions/read", dev.key, { body: { sessionRef: ref, limit: 4, waitMs: 5_000 } })
  assert.equal(read.body.state, "done", JSON.stringify({ body: read.body, logs }))
  assert.deepEqual(read.body.messages.map((message: { id: string }) => message.id), ["msg_native3", "msg_native4", "msg_native5", "msg_native6"], "the four newest messages, oldest first")
  assert.deepEqual(logs.filter((line) => /failed|rejected/.test(line)), [])
})
