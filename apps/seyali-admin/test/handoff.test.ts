import assert from "node:assert/strict"
import { createHash, generateKeyPairSync } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memberSessionListResponseSchema } from "@openwork/types/den/remote-sessions"
import { z } from "zod"
import type { CloudEngine, EngineLaunch, EngineModel } from "../src/handoff-engine.ts"
import { CHECKPOINT_TOLERANCE_MS, CONTACT_WINDOW_MS, OFFLINE_MOVE_MS, RETENTION_MS, type HandoffOptions } from "../src/handoff.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { compileRule, ignoredBy } from "../src/handoff-files.ts"
import { isRecord, record } from "../src/json.ts"
import { ONLINE_WINDOW_MS } from "../src/remote-sessions.ts"
import { updateSettings } from "../src/settings.ts"
import { automationSetup, PUBLIC_URL } from "./helpers.ts"

const CAPABILITIES = ["model_attention_v1", "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1"]
const SECRET_PROMPT = "Draft the launch email for Project Bluebird"
const SECRET_FILE = "bluebird-plan.md"
const APNS_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const MAC_FOLDER = "/Users/dev/launch"

type Message = Record<string, unknown>
type Stored = { info: Record<string, unknown>; messages: Message[]; directory: string }
const disks = new Map<string, Map<string, Stored>>()

class FakeEngine implements CloudEngine {
  readonly launch: EngineLaunch
  readonly sessions: Map<string, Stored>
  readonly running = new Set<string>()
  asks: { id: string; sessionID: string; action: string; resources: string[]; metadata: Record<string, unknown> }[] = []
  readonly prompts: { sessionId: string; messageId: string; text: string }[] = []
  readonly replies: { requestId: string; decision: string }[] = []
  interrupts = 0
  stopped = false
  private sequence = 0

  constructor(launch: EngineLaunch) {
    this.launch = launch
    this.sessions = disks.get(launch.cwd) ?? new Map<string, Stored>()
    disks.set(launch.cwd, this.sessions)
  }

  private next(prefix: string) {
    this.sequence += 1
    return `${prefix}_${this.sequence}`
  }

  private stored(sessionId: string) {
    const found = this.sessions.get(sessionId)
    if (!found) throw new Error(`no session ${sessionId}`)
    return found
  }

  async importSession(data: unknown, directory: string) {
    const value = record(data)
    const info = record(value.info)
    const messages = Array.isArray(value.messages) ? value.messages.filter(isRecord) : []
    this.sessions.set(String(info.id), { info: { ...info, location: { directory } }, messages: [...messages], directory })
  }

  async exportSession(sessionId: string) {
    const stored = this.stored(sessionId)
    return { info: stored.info, messages: stored.messages.filter((message) => message.type !== "assistant" || record(message.time).completed !== undefined) }
  }

  async deleteSession(sessionId: string) {
    this.sessions.delete(sessionId)
  }

  async session(sessionId: string) {
    return this.stored(sessionId).info
  }

  async messages(sessionId: string) {
    return this.stored(sessionId).messages
  }

  async active() {
    return new Set(this.running)
  }

  async prompt(sessionId: string, messageId: string, text: string) {
    const stored = this.stored(sessionId)
    stored.messages.push({ id: messageId, type: "user", text, time: { created: Date.now() } })
    this.prompts.push({ sessionId, messageId, text })
    this.running.add(sessionId)
    if (text.startsWith("Continue where you left off")) this.asks.push({ id: this.next("per"), sessionID: sessionId, action: "shell", resources: ["echo hi > out.txt"], metadata: {} })
  }

  async setModel(_sessionId: string, _model: EngineModel) {}

  async interrupt(sessionId: string) {
    this.interrupts += 1
    const stored = this.stored(sessionId)
    for (const message of stored.messages) {
      const time = record(message.time)
      if (message.type === "assistant" && time.completed === undefined) {
        message.time = { ...time, completed: Date.now() }
        message.error = { type: "aborted", message: "Step interrupted" }
      }
    }
    const was = this.running.delete(sessionId)
    if (was) stored.messages.push({ id: this.next("msg_idle"), type: "idle", outcome: "interrupted", time: { created: Date.now() } })
    this.asks = this.asks.filter((permission) => permission.sessionID !== sessionId)
    return was
  }

  async permissions(sessionId: string) {
    return this.asks.filter((permission) => permission.sessionID === sessionId)
  }

  async replyPermission(sessionId: string, requestId: string, decision: "once" | "reject") {
    this.replies.push({ requestId, decision })
    this.asks = this.asks.filter((permission) => permission.id !== requestId)
    const stored = this.stored(sessionId)
    if (decision === "reject") {
      this.running.delete(sessionId)
      stored.messages.push({ id: this.next("msg_idle"), type: "idle", outcome: "failed", error: { message: "Refused" }, time: { created: Date.now() } })
      return
    }
    await writeFile(path.join(stored.directory, "out.txt"), "hi\n")
    await writeFile(path.join(stored.directory, "src/app.ts"), "export const version = 2\n")
    await rm(path.join(stored.directory, "notes.md"))
    await mkdir(path.join(stored.directory, "node_modules/left-pad"), { recursive: true })
    await writeFile(path.join(stored.directory, "node_modules/left-pad/index.js"), "module.exports = 1\n")
    stored.messages.push({ id: this.next("msg_a"), type: "assistant", time: { created: Date.now(), completed: Date.now() }, content: [{ type: "tool", id: "call_1", name: "shell", state: { status: "completed", input: { command: "echo hi > out.txt", description: "write the output" }, content: [{ type: "text", text: "(no output)" }] } }] })
    stored.messages.push({ id: this.next("msg_a"), type: "assistant", time: { created: Date.now() }, content: [{ type: "text", text: "Now checking the tests" }] })
  }

  async forms() {
    return []
  }

  async replyForm() {}

  async cancelForm() {}

  async stop() {
    this.stopped = true
    this.running.clear()
  }
}

const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex")

async function world(extra: { zeroRetention?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-handoff-"))
  const engines: FakeEngine[] = []
  const errors: unknown[] = []
  const options: HandoffOptions = {
      root,
      bin: "/opt/seyali/bin/seyali",
      consoleUrl: PUBLIC_URL,
      concurrency: 2,
      observeMs: 0,
      pollMs: 2,
      stepWaitMs: 30,
      settleWaitMs: 30,
      onError: (error) => errors.push(error),
      launch: async (input) => {
        const engine = new FakeEngine(input)
        engines.push(engine)
        return engine
      },
  }
  const t = automationSetup({ handoff: options })
  if (extra.zeroRetention) updateSettings(t.db, { zeroDataRetention: true })
  const dev = t.member("dev@paraframes.org")
  const mac = async (runnerId = "runner-dev-mac", key = dev.key) => {
    const minted = await t.den("/v1/session-runners/token", key, { body: { ...t.registration(runnerId), capabilities: CAPABILITIES } })
    assert.equal(minted.status, 200, JSON.stringify(minted.body))
    return String(minted.body.token)
  }
  const advance = (ms: number) => {
    t.clock.offset += ms
  }
  const tick = async () => {
    await t.services.handoff.tick()
    await t.services.handoff.settle()
  }
  return { ...t, root, options, engines, errors, dev, mac, advance, tick, cleanup: () => rm(root, { recursive: true, force: true }) }
}
type World = Awaited<ReturnType<typeof world>>

const FILES: Record<string, string> = {
  "src/app.ts": "export const version = 1\n",
  "notes.md": "notes\n",
  "copy.md": "notes\n",
  [SECRET_FILE]: "Bluebird ships on the ninth\n",
}

function exportOf(sessionId: string, extra: Message[] = []) {
  return JSON.stringify({
    info: { id: sessionId, title: "Launch email", location: { directory: MAC_FOLDER }, time: { created: 1 } },
    messages: [{ id: "msg_user1", type: "user", text: SECRET_PROMPT, time: { created: 1 } }, ...extra],
  })
}

function manifest(files: Record<string, string>) {
  return Object.entries(files).map(([file, content]) => ({ path: file, kind: "file", sha256: sha(content), size: Buffer.byteLength(content), mode: 0o644 }))
}

async function upload(w: World, token: string, content: string | Buffer) {
  const response = await w.app.request(`/api/den/v1/handoff/blobs/${sha(content)}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: content })
  return { status: response.status, body: record(await response.json()) }
}

async function checkpoint(w: World, token: string, input: { sessionId?: string; status?: "running" | "waiting" | "idle"; files?: Record<string, string>; session?: string; base?: string | null; deleted?: string[]; links?: { path: string; target: string }[] } = {}) {
  const sessionId = input.sessionId ?? "ses_launch"
  const files = input.files ?? FILES
  const session = input.session ?? exportOf(sessionId)
  const begun = await w.den("/v1/handoff/checkpoints", token, {
    body: {
      workspaceId: "ws_launch",
      sessionId,
      folderName: "launch",
      sessionStatus: input.status ?? "running",
      stepAt: w.clock.now(),
      baseCheckpointId: input.base ?? null,
      git: false,
      session: { sha256: sha(session), size: Buffer.byteLength(session) },
      files: [...manifest(files), ...(input.links ?? []).map((link) => ({ path: link.path, kind: "symlink", target: link.target }))],
      deleted: input.deleted ?? [],
    },
  })
  assert.equal(begun.status, 201, JSON.stringify(begun.body))
  const missing = z.array(z.string()).parse(begun.body.missing)
  const contents = new Map([...Object.values(files), session].map((content) => [sha(content), content]))
  for (const hash of missing) {
    const content = contents.get(hash)
    assert.ok(content !== undefined, `missing lists ${hash}, which the checkpoint does not have`)
    assert.equal((await upload(w, token, content)).status, 201)
  }
  const committed = await w.den(`/v1/handoff/checkpoints/${begun.body.checkpointId}/commit`, token, { body: {} })
  assert.equal(committed.status, 200, JSON.stringify(committed.body))
  return { checkpointId: String(begun.body.checkpointId), handoffId: String(begun.body.handoffId), missing }
}

async function enabled(w: World, token: string) {
  const settings = await w.den("/v1/handoff/settings", token, { method: "PUT", body: { enabled: true } })
  assert.equal(settings.status, 200, JSON.stringify(settings.body))
  return settings.body
}

async function blobFiles(root: string) {
  const found: string[] = []
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(full)
      else found.push(entry.name)
    }
  }
  await visit(path.join(root, "blobs"))
  return found
}

async function goOffline(w: World) {
  w.advance(ONLINE_WINDOW_MS + OFFLINE_MOVE_MS + 1_000)
  await w.tick()
}

async function moved(w: World) {
  const token = await w.mac()
  await enabled(w, token)
  const saved = await checkpoint(w, token, { links: [{ path: "link-to-app", target: "src/app.ts" }, { path: "passwords", target: "/etc/passwd" }] })
  await goOffline(w)
  const row = z.object({ state: z.string(), moved_at: z.number().nullable() }).parse(w.db.prepare("SELECT state, moved_at FROM handoffs WHERE id = ?").get(saved.handoffId))
  assert.equal(row.state, "cloud", JSON.stringify(w.errors.map(String)))
  const engine = w.engines.at(-1)
  assert.ok(engine)
  return { token, saved, engine }
}

const SessionView = z.object({ sessionRef: z.string(), computerId: z.string(), computerLabel: z.string().nullable(), sessionId: z.string().nullable(), state: z.string(), pending: z.unknown() })

async function phoneSessions(w: World, key: string) {
  const listed = await w.den("/v1/sessions", key)
  assert.equal(listed.status, 200, JSON.stringify(listed.body))
  memberSessionListResponseSchema.parse(listed.body)
  return {
    computers: z.array(z.object({ computerId: z.string(), label: z.string(), platform: z.string().nullable(), kind: z.string(), online: z.boolean() })).parse(listed.body.computers),
    sessions: z.array(SessionView).parse(listed.body.sessions),
  }
}

test("gitignore rules: anchored, nested, directory-only, double star and negation", () => {
  const rules = ["*.log", "/build", "docs/**/draft.md", "cache/", "!keep.log"].flatMap((pattern) => {
    const rule = compileRule(pattern)
    return rule ? [rule] : []
  })
  const nested = compileRule("*.tmp", "pkg")
  assert.ok(nested)
  const all = [...rules, nested]
  assert.equal(ignoredBy(all, "a/b/c.log", false), true)
  assert.equal(ignoredBy(all, "a/keep.log", false), false)
  assert.equal(ignoredBy(all, "build", true), true)
  assert.equal(ignoredBy(all, "src/build", true), false)
  assert.equal(ignoredBy(all, "docs/a/b/draft.md", false), true)
  assert.equal(ignoredBy(all, "docs/draft.md", false), true)
  assert.equal(ignoredBy(all, "x/cache", true), true)
  assert.equal(ignoredBy(all, "x/cache", false), false)
  assert.equal(ignoredBy(all, "pkg/a.tmp", false), true)
  assert.equal(ignoredBy(all, "other/a.tmp", false), false)
})

test("a checkpoint uploads only blobs the console lacks, verifies each one, and a delta keeps the rest", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    const off = await w.den("/v1/handoff/settings", token)
    assert.equal(off.body.computer.enabled, false)
    assert.equal(off.body.cloud.available, true)
    const refused = await w.den("/v1/handoff/checkpoints", token, { body: { workspaceId: "ws", sessionId: "ses", folderName: "f", sessionStatus: "running", stepAt: 1, git: false, session: { sha256: sha("{}"), size: 2 }, files: [] } })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error, "handoff_off_here")
    await enabled(w, token)

    const session = exportOf("ses_launch")
    const begun = await w.den("/v1/handoff/checkpoints", token, {
      body: { workspaceId: "ws_launch", sessionId: "ses_launch", folderName: "launch", sessionStatus: "running", stepAt: w.clock.now(), git: false, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: manifest(FILES) },
    })
    assert.equal(begun.status, 201, JSON.stringify(begun.body))
    const missing = z.array(z.string()).parse(begun.body.missing)
    assert.equal(missing.length, 4, "two files with the same content upload once, plus the session")
    assert.deepEqual(new Set(missing), new Set([sha(FILES["src/app.ts"] ?? ""), sha("notes\n"), sha(FILES[SECRET_FILE] ?? ""), sha(session)]))

    const early = await w.den(`/v1/handoff/checkpoints/${begun.body.checkpointId}/commit`, token, { body: {} })
    assert.equal(early.status, 409)
    assert.equal(early.body.error, "blobs_missing")

    const forged = await w.app.request(`/api/den/v1/handoff/blobs/${sha("notes\n")}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: "NOTES\n" })
    assert.equal(forged.status, 400)
    assert.equal(record(await forged.json()).error, "hash_mismatch")
    const longer = await w.app.request(`/api/den/v1/handoff/blobs/${sha("notes\n")}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: "notes\nand more" })
    assert.equal(longer.status, 400)
    assert.equal(record(await longer.json()).error, "size_mismatch")
    assert.equal((await upload(w, token, "never listed")).status, 404)

    for (const content of [FILES["src/app.ts"] ?? "", "notes\n", FILES[SECRET_FILE] ?? "", session]) assert.equal((await upload(w, token, content)).status, 201)
    assert.equal((await upload(w, token, "notes\n")).status, 200, "uploading again is a no-op")
    const committed = await w.den(`/v1/handoff/checkpoints/${begun.body.checkpointId}/commit`, token, { body: {} })
    assert.equal(committed.status, 200)
    assert.equal(committed.body.handoff.state, "checkpointed")
    assert.equal(committed.body.handoff.checkpoint.files, 4)

    const changed = { "src/app.ts": "export const version = 3\n" }
    const next = await checkpoint(w, token, { files: changed, base: String(begun.body.checkpointId), deleted: ["copy.md"] })
    assert.deepEqual(next.missing, [sha(changed["src/app.ts"])], "the delta uploads only the new content; the session export is unchanged")
    const files = z.array(z.object({ path: z.string() })).parse(w.db.prepare("SELECT path FROM handoff_files WHERE checkpoint_id = ? ORDER BY path").all(next.checkpointId))
    assert.deepEqual(files.map((file) => file.path), [SECRET_FILE, "notes.md", "src/app.ts"])
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM handoff_checkpoints").get()).count, 1, "only the newest checkpoint is kept")
    const stored = await blobFiles(w.root)
    assert.ok(!stored.includes(sha(FILES["src/app.ts"] ?? "")), "the replaced version is deleted")
    assert.ok(stored.includes(sha("notes\n")), "content still referenced stays")

    const stale = await w.den("/v1/handoff/checkpoints", token, { body: { workspaceId: "ws_launch", sessionId: "ses_launch", folderName: "launch", sessionStatus: "running", stepAt: 1, git: false, baseCheckpointId: String(begun.body.checkpointId), session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: [] } })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error, "base_mismatch")
    const nested = await w.den("/v1/handoff/checkpoints", token, { body: { workspaceId: "ws_launch", sessionId: "ses_other", folderName: "launch", sessionStatus: "running", stepAt: 1, git: false, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: [{ path: "here", kind: "symlink", target: "." }, { path: "here/here/out", kind: "symlink", target: "../../x" }, { path: "here/out/passwd", kind: "file", sha256: sha("x"), size: 1, mode: 0o644 }] } })
    assert.equal(nested.status, 400, "nothing may sit under a symbolic link, so a restore never writes through one")
    const escape = await w.den("/v1/handoff/checkpoints", token, { body: { workspaceId: "ws_launch", sessionId: "ses_launch", folderName: "launch", sessionStatus: "running", stepAt: 1, git: false, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files: [{ path: "../etc/passwd", kind: "file", sha256: sha("x"), size: 1, mode: 0o644 }] } })
    assert.equal(escape.status, 400)
  } finally {
    await w.cleanup()
  }
})

test("checkpoints over the size limits, or with handoff off, are refused with a message the Mac can show", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    await enabled(w, token)
    await w.admin("PATCH", "/settings", { handoff: { maxFileBytes: 1024 * 1024, maxFolderBytes: 1024 * 1024 } })
    const session = exportOf("ses_big")
    const body = (files: unknown[]) => ({ workspaceId: "ws", sessionId: "ses_big", folderName: "big", sessionStatus: "running", stepAt: 1, git: true, session: { sha256: sha(session), size: Buffer.byteLength(session) }, files })
    const file = await w.den("/v1/handoff/checkpoints", token, { body: body([{ path: "video.mov", kind: "file", sha256: sha("v"), size: 5 * 1024 * 1024, mode: 0o644 }]) })
    assert.equal(file.status, 413)
    assert.equal(file.body.error, "file_too_large")
    assert.match(String(file.body.message), /video\.mov/)
    assert.match(String(file.body.message), /1\.0 MB/)
    const folder = await w.den("/v1/handoff/checkpoints", token, { body: body([1, 2, 3].map((index) => ({ path: `part${index}.bin`, kind: "file", sha256: sha(`p${index}`), size: 400 * 1024, mode: 0o644 }))) })
    assert.equal(folder.status, 413)
    assert.equal(folder.body.error, "checkpoint_too_large")
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM handoff_checkpoints").get()).count, 0)
    await w.admin("PATCH", "/settings", { handoff: { enabled: false } })
    const off = await w.den("/v1/handoff/checkpoints", token, { body: body([]) })
    assert.equal(off.status, 403)
    assert.equal(off.body.error, "handoff_off")
  } finally {
    await w.cleanup()
  }
})

test("two minutes offline moves only running sessions that have a checkpoint, from computers that allow it", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    await enabled(w, token)
    const running = await checkpoint(w, token, { sessionId: "ses_running" })
    const idle = await checkpoint(w, token, { sessionId: "ses_idle", status: "idle" })
    const unsaved = await w.den("/v1/handoff/status", token, { method: "PUT", body: { workspaceId: "ws_launch", sessionId: "ses_unsaved", folderName: "launch", status: "running", lastStepAt: w.clock.now() } })
    assert.equal(unsaved.body.handoff.state, "local")
    const other = await w.mac("runner-dev-imac")
    const elsewhere = await checkpoint(w, other, { sessionId: "ses_elsewhere" }).catch((error: unknown) => error)
    assert.ok(elsewhere instanceof Error, "a computer that never turned handoff on can't save checkpoints")

    w.advance(CONTACT_WINDOW_MS + OFFLINE_MOVE_MS - 5_000)
    await w.tick()
    const state = (id: string) => z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(id)).state
    assert.equal(state(running.handoffId), "checkpointed", "a minute without a heartbeat, then two minutes offline: not yet")
    w.advance(10_000)
    await w.tick()
    assert.equal(state(running.handoffId), "cloud", JSON.stringify(w.errors.map(String)))
    assert.equal(state(idle.handoffId), "checkpointed")
    assert.equal(z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE session_id = 'ses_unsaved'").get()).state, "local")
    assert.equal(w.engines.length, 1)
    const engine = w.engines[0]
    assert.ok(engine)
    assert.equal(engine.launch.env.PARAFRAMES_MODEL_BASE_URL, `${PUBLIC_URL}/v1`)
    assert.match(readFileSync(engine.launch.env.PARAFRAMES_MODEL_API_KEY_FILE ?? "", "utf8"), /^sey_/)
    assert.equal(engine.launch.env.PARAFRAMES_MODEL_API_KEY, undefined, "the key is in a file, never in the environment")
    assert.ok(engine.launch.cwd.startsWith(path.join(w.root, running.handoffId)))
    assert.equal((await stat(path.join(w.root, running.handoffId))).mode & 0o777, 0o700)
    assert.deepEqual(Object.keys(engine.launch.env).sort(), ["PARAFRAMES_MODEL_API_KEY_FILE", "PARAFRAMES_MODEL_BASE_URL"])
    assert.equal(engine.launch.session?.layout.env.HOME, path.join(w.root, running.handoffId, "home"))
    assert.deepEqual(engine.launch.session?.plan, { kind: "off" }, "without a sandbox setting or host, the engine runs as before")
    assert.equal(await readFile(path.join(engine.launch.cwd, "src/app.ts"), "utf8"), FILES["src/app.ts"])
    const continued = engine.prompts.at(-1)
    assert.ok(continued)
    assert.equal(continued.sessionId, "ses_running")
    assert.match(continued.text, /^Continue where you left off/)
    assert.match(continued.text, new RegExp(MAC_FOLDER))
    const audit = z.array(z.object({ action: z.string(), detail: z.string() })).parse(w.db.prepare("SELECT action, detail FROM audit WHERE action LIKE 'handoff.%'").all())
    assert.ok(audit.some((row) => row.action === "handoff.moved"))
  } finally {
    await w.cleanup()
  }
})

test("a Mac whose event stream is left half open still moves after a minute without heartbeats, and the stream closing late does not bring it back", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    await enabled(w, token)
    const saved = await checkpoint(w, token)
    const closeStream = w.services.hub.openRunnerStream({ member: w.dev.record, runnerId: "runner-dev-mac", capabilities: CAPABILITIES }, { wake: () => undefined, valid: () => true, close: () => undefined })
    const state = () => z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(saved.handoffId)).state
    w.advance(CONTACT_WINDOW_MS + OFFLINE_MOVE_MS + 1_000)
    await w.tick()
    assert.equal(state(), "cloud", "the open stream alone does not keep the session on the Mac")
    closeStream()
    await w.tick()
    assert.equal(state(), "cloud", "a stale stream closing is not the Mac coming back")
    const back = await w.den("/v1/handoff/returns?waitMs=5000", token)
    assert.equal(back.body.items[0].returnReady, true)
  } finally {
    await w.cleanup()
  }
})

test("the phone sees the moved session under Cloud and its approval reaches the cloud engine", async () => {
  const w = await world()
  try {
    await w.den("/v1/push/devices", w.dev.key, { body: { token: "ab".repeat(32), environment: "sandbox", name: "Dev's iPhone" } })
    await w.admin("PATCH", "/settings", { mobileApp: { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: APNS_KEY } })
    const { saved, engine } = await moved(w)
    assert.ok(saved)
    const phone = await phoneSessions(w, w.dev.key)
    const cloud = phone.computers.find((computer) => computer.label === "Cloud")
    assert.ok(cloud, JSON.stringify(phone.computers))
    assert.equal(cloud.platform, null)
    assert.equal(cloud.kind, "cloud")
    assert.equal(cloud.online, true)
    const session = phone.sessions.find((item) => item.computerId === cloud.computerId)
    assert.ok(session, JSON.stringify(phone.sessions))
    assert.equal(session.computerLabel, "Cloud")
    assert.equal(session.sessionId, "ses_launch")
    assert.equal(session.state, "waiting")
    const pending = z.object({ kind: z.literal("permission"), requestId: z.string(), title: z.string() }).parse(session.pending)
    assert.equal(pending.title, "Run a command")
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(w.pushed.length, 1)
    assert.equal(JSON.parse(w.pushed[0]?.body ?? "{}").kind, "permission")
    assert.doesNotMatch(JSON.stringify(w.pushed), /Bluebird|echo hi|launch/, "the notification carries no content")

    const read = await w.den("/v1/remote-sessions/read", w.dev.key, { body: { sessionRef: session.sessionRef, waitMs: 2_000 } })
    assert.equal(read.status, 200, JSON.stringify(read.body))
    assert.equal(read.body.state, "done")
    assert.equal(read.body.messages[0].text, SECRET_PROMPT)

    const always = await w.den("/v1/remote-sessions/answer", w.dev.key, { body: { sessionRef: session.sessionRef, kind: "permission", requestId: pending.requestId, decision: "always" } })
    assert.equal(always.status, 400)
    const answered = await w.den("/v1/remote-sessions/answer", w.dev.key, { body: { sessionRef: session.sessionRef, kind: "permission", requestId: pending.requestId, decision: "once", waitMs: 2_000 } })
    assert.equal(answered.status, 200, JSON.stringify(answered.body))
    assert.equal(answered.body.state, "answered", JSON.stringify(answered.body))
    assert.deepEqual(engine.replies, [{ requestId: pending.requestId, decision: "once" }])
    await w.services.handoff.settle()
    const after = (await phoneSessions(w, w.dev.key)).sessions.find((item) => item.computerId === cloud.computerId)
    assert.equal(after?.state, "running")

    const followUp = await w.den("/v1/remote-sessions/send", w.dev.key, { body: { sessionRef: session.sessionRef, prompt: "Also add a test", waitMs: 2_000 } })
    assert.equal(followUp.body.state, "sent", JSON.stringify(followUp.body))
    assert.equal(engine.prompts.at(-1)?.text, "Also add a test")
    const created = await w.den("/v1/remote-sessions/create", w.dev.key, { body: { computerId: cloud.computerId, prompt: "New task", waitMs: 2_000 } })
    assert.equal(created.body.state, "failed")
    assert.equal(created.body.error.code, "cloud_continues_only")
  } finally {
    await w.cleanup()
  }
})

test("an approval nobody answers is denied after 30 minutes", async () => {
  const w = await world()
  try {
    const { engine } = await moved(w)
    assert.equal((await engine.permissions("ses_launch")).length, 1)
    w.advance(29 * 60_000)
    await w.tick()
    assert.equal(engine.replies.length, 0)
    w.advance(2 * 60_000)
    await w.tick()
    assert.equal(engine.replies[0]?.decision, "reject")
  } finally {
    await w.cleanup()
  }
})

test("when the Mac returns the cloud run pauses, packages its changes, and the acknowledgement deletes the cloud copy", async () => {
  const w = await world()
  try {
    const { token, saved, engine } = await moved(w)
    const phone = await phoneSessions(w, w.dev.key)
    const session = phone.sessions.find((item) => item.computerLabel === "Cloud")
    assert.ok(session)
    const pending = z.object({ requestId: z.string() }).parse(session.pending)
    await w.den("/v1/remote-sessions/answer", w.dev.key, { body: { sessionRef: session.sessionRef, kind: "permission", requestId: pending.requestId, decision: "once", waitMs: 2_000 } })
    await w.services.handoff.settle()
    assert.equal(engine.running.has("ses_launch"), true)

    const checkpointWhileAway = await w.den("/v1/handoff/checkpoints", token, { body: { workspaceId: "ws_launch", sessionId: "ses_launch", folderName: "launch", sessionStatus: "running", stepAt: 1, git: false, session: { sha256: sha("{}"), size: 2 }, files: [] } })
    assert.equal(checkpointWhileAway.status, 409)
    assert.equal(checkpointWhileAway.body.error, "session_in_cloud")

    const back = await w.den("/v1/handoff/returns?waitMs=5000", token)
    assert.equal(back.status, 200, JSON.stringify(back.body))
    const item = back.body.items[0]
    assert.equal(item.handoffId, saved.handoffId)
    assert.equal(item.returnReady, true, JSON.stringify(w.errors.map(String)))
    assert.equal(engine.interrupts > 0, true, "the cloud run was paused")
    assert.equal(engine.stopped, true, "its engine stopped once the package was ready")

    const pack = await w.den(item.packagePath, token)
    assert.equal(pack.status, 200, JSON.stringify(pack.body))
    assert.equal(pack.body.resume, true)
    assert.equal(pack.body.baseCheckpointId, saved.checkpointId)
    assert.match(String(pack.body.continuePrompt), /^Continue where you left off/)
    const changes = z.array(z.object({ path: z.string(), action: z.enum(["write", "delete"]), sha256: z.string().nullish(), kind: z.string().nullish(), base: z.object({ sha256: z.string().nullable() }).nullable() })).parse(pack.body.changes)
    const byPath = new Map(changes.map((change) => [change.path, change]))
    assert.deepEqual([...byPath.keys()].sort(), ["notes.md", "out.txt", "src/app.ts"], "node_modules stays out, the unsafe link is never touched, untouched files are not listed")
    assert.equal(byPath.get("out.txt")?.action, "write")
    assert.equal(byPath.get("out.txt")?.base, null)
    assert.equal(byPath.get("src/app.ts")?.sha256, sha("export const version = 2\n"))
    assert.equal(byPath.get("src/app.ts")?.base?.sha256, sha(FILES["src/app.ts"] ?? ""))
    assert.equal(byPath.get("notes.md")?.action, "delete")
    assert.equal(byPath.get("notes.md")?.base?.sha256, sha("notes\n"))

    const out = await w.app.request(`/api/den/v1/handoff/blobs/${sha("hi\n")}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(out.status, 200)
    assert.equal(await out.text(), "hi\n")
    const exported = await w.app.request(`/api/den/v1/handoff/blobs/${pack.body.session.sha256}`, { headers: { authorization: `Bearer ${token}` } })
    const exportedBody = record(JSON.parse(await exported.text()))
    assert.equal(record(exportedBody.info).id, "ses_launch")
    const messages = Array.isArray(exportedBody.messages) ? exportedBody.messages.filter(isRecord) : []
    assert.ok(messages.some((message) => message.type === "user" && String(message.text).startsWith("Continue where you left off")))
    assert.ok(messages.every((message) => message.type !== "assistant" || record(message.time).completed !== undefined), "only finished steps travel")
    const notInPackage = await w.app.request(`/api/den/v1/handoff/blobs/${sha(FILES[SECRET_FILE] ?? "")}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(notInPackage.status, 404, "only return-package blobs download")

    const cloudGone = (await phoneSessions(w, w.dev.key)).computers.some((computer) => computer.label === "Cloud")
    assert.equal(cloudGone, false, "the Cloud computer leaves the phone once nothing runs there")

    const acked = await w.den(`/v1/handoff/sessions/${saved.handoffId}/ack`, token, { body: { applied: true, conflicts: 1 } })
    assert.equal(acked.status, 200, JSON.stringify(acked.body))
    assert.equal(acked.body.handoff.state, "returned")
    await assert.rejects(stat(path.join(w.root, saved.handoffId)), "the cloud folder is gone")
    assert.deepEqual(await blobFiles(w.root), [], "every blob is gone")
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM handoff_blobs").get()).count, 0)
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM handoff_checkpoints").get()).count, 0)
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM handoff_changes").get()).count, 0)
    const keys = z.array(z.object({ revoked_at: z.number().nullable() })).parse(w.db.prepare("SELECT revoked_at FROM keys WHERE name = 'Seyali cloud handoff'").all())
    assert.ok(keys.length > 0 && keys.every((key) => key.revoked_at !== null), "the cloud key is revoked")
    const audit = z.array(z.object({ action: z.string(), detail: z.string() })).parse(w.db.prepare("SELECT action, detail FROM audit WHERE action = 'handoff.returned'").all())
    assert.equal(JSON.parse(audit[0]?.detail ?? "{}").conflicts, 1)
    const again = await w.den(`/v1/handoff/sessions/${saved.handoffId}/return`, token)
    assert.equal(again.status, 409)
  } finally {
    await w.cleanup()
  }
})

test("a Mac that quits moves its working sessions at once, says why others stay, and brings them back when it reopens", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    await enabled(w, token)
    const running = await checkpoint(w, token, { sessionId: "ses_launch" })
    await checkpoint(w, token, { sessionId: "ses_idle", status: "idle" })
    await w.den("/v1/handoff/status", token, { method: "PUT", body: { workspaceId: "ws_launch", sessionId: "ses_unsaved", folderName: "launch", status: "running", lastStepAt: w.clock.now() } })
    const sessions = ["ses_launch", "ses_idle", "ses_unsaved", "ses_unknown"].map((sessionId) => ({ workspaceId: "ws_launch", sessionId, lastStepAt: w.clock.now() }))
    const left = await w.den("/v1/handoff/leave", token, { body: { sessions } })
    assert.equal(left.status, 200, JSON.stringify(left.body))
    const Item = z.object({ sessionId: z.string(), moving: z.boolean(), handoff: z.object({ handoffId: z.string() }).nullable(), reason: z.object({ code: z.string(), message: z.string() }).nullable() })
    const items = new Map(z.array(Item).parse(left.body.items).map((item) => [item.sessionId, item]))
    assert.equal(items.get("ses_launch")?.moving, true)
    assert.equal(items.get("ses_launch")?.reason, null)
    assert.equal(items.get("ses_idle")?.reason?.code, "session_idle")
    assert.equal(items.get("ses_unsaved")?.reason?.code, "no_checkpoint")
    assert.equal(items.get("ses_unknown")?.handoff, null)
    assert.equal(items.get("ses_unknown")?.reason?.code, "no_checkpoint")
    await w.services.handoff.settle()
    const state = () => z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(running.handoffId)).state
    assert.equal(state(), "cloud", "the move starts without the two-minute wait")
    assert.equal(w.engines.length, 1)

    const again = await w.den("/v1/handoff/leave", token, { body: { sessions: sessions.slice(0, 1) } })
    assert.equal(again.status, 200)
    assert.equal(again.body.items[0].moving, true, "asking twice is harmless")
    assert.equal(again.body.items[0].handoff.state, "cloud")
    assert.equal(w.engines.length, 1)
    const audit = z.array(z.object({ detail: z.string() })).parse(w.db.prepare("SELECT detail FROM audit WHERE action = 'handoff.leave'").all())
    assert.deepEqual(JSON.parse(audit[0]?.detail ?? "{}"), { sessions: 4, moving: 1 }, "counts only, never ids or names")

    w.advance(1_000)
    const reopened = await w.mac()
    assert.notEqual(reopened, token)
    await w.tick()
    assert.equal(state(), "returning", "a new runner token for the same Mac starts the return")
    const back = await w.den("/v1/handoff/returns?waitMs=5000", reopened)
    assert.equal(back.body.items[0].returnReady, true, JSON.stringify(back.body))
  } finally {
    await w.cleanup()
  }
})

test("a leaving Mac keeps a session whose checkpoint is stale, and counts as back with its next call", async () => {
  const w = await world()
  try {
    const token = await w.mac()
    const off = await w.den("/v1/handoff/leave", token, { body: { sessions: [{ workspaceId: "ws_launch", sessionId: "ses_launch" }] } })
    assert.equal(off.status, 409)
    assert.equal(off.body.error, "handoff_off_here")
    await enabled(w, token)
    const empty = await w.den("/v1/handoff/leave", token, { body: { sessions: [] } })
    assert.equal(empty.status, 400)
    const saved = await checkpoint(w, token)
    w.advance(CHECKPOINT_TOLERANCE_MS + 60_000)
    const stale = await w.den("/v1/handoff/leave", token, { body: { sessions: [{ workspaceId: "ws_launch", sessionId: "ses_launch", lastStepAt: w.clock.now() }] } })
    assert.equal(stale.status, 200, JSON.stringify(stale.body))
    assert.equal(stale.body.items[0].moving, false)
    assert.equal(stale.body.items[0].reason.code, "checkpoint_stale")
    await w.services.handoff.settle()
    const state = () => z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(saved.handoffId)).state
    assert.equal(state(), "checkpointed")
    w.advance(1_000)
    await checkpoint(w, token, { base: saved.checkpointId, files: {} })
    await w.tick()
    assert.equal(state(), "checkpointed", "the Mac called again, so it is no longer leaving")
    assert.equal(w.engines.length, 0)
  } finally {
    await w.cleanup()
  }
})

test("a cloud copy is deleted after 7 days, and its record a week later", async () => {
  const w = await world()
  try {
    const { saved, engine } = await moved(w)
    w.advance(RETENTION_MS - OFFLINE_MOVE_MS)
    await w.tick()
    assert.equal(z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(saved.handoffId)).state, "cloud")
    w.advance(OFFLINE_MOVE_MS + 60_000)
    await w.tick()
    const row = z.object({ state: z.string(), error_code: z.string().nullable() }).parse(w.db.prepare("SELECT state, error_code FROM handoffs WHERE id = ?").get(saved.handoffId))
    assert.deepEqual(row, { state: "discarded", error_code: "expired" })
    assert.equal(engine.stopped, true)
    await assert.rejects(stat(path.join(w.root, saved.handoffId)))
    assert.deepEqual(await blobFiles(w.root), [])
    w.advance(RETENTION_MS + 1_000)
    await w.tick()
    assert.equal(w.db.prepare("SELECT id FROM handoffs WHERE id = ?").get(saved.handoffId), undefined)
  } finally {
    await w.cleanup()
  }
})

test("under zero data retention a handoff still works and no content lands in transcripts or the audit log", async () => {
  const w = await world({ zeroRetention: true })
  try {
    const { token, saved } = await moved(w)
    const phone = await phoneSessions(w, w.dev.key)
    const session = phone.sessions.find((item) => item.computerLabel === "Cloud")
    assert.ok(session)
    const tail = await w.den(`/v1/remote-sessions/tail/${session.sessionRef}`, w.dev.key)
    assert.equal(tail.body.tail, null, "the console keeps no tail for a zero-retention member")
    const back = await w.den("/v1/handoff/returns?waitMs=5000", token)
    assert.equal(back.body.items[0].returnReady, true)
    await w.den(`/v1/handoff/sessions/${saved.handoffId}/ack`, token, { body: { applied: true } })
    assert.equal(z.object({ count: z.number() }).parse(w.db.prepare("SELECT count(*) AS count FROM transcripts").get()).count, 0)
    const audit = JSON.stringify(w.db.prepare("SELECT * FROM audit").all())
    assert.match(audit, /handoff\.moved/)
    assert.match(audit, /handoff\.returned/)
    assert.doesNotMatch(audit, /Bluebird|bluebird-plan|launch email|echo hi|src\/app\.ts|out\.txt/i)
  } finally {
    await w.cleanup()
  }
})

test("another member can't read, acknowledge, discard or download someone's handoff", async () => {
  const w = await world()
  try {
    const { saved } = await moved(w)
    const ops = w.member("ops@paraframes.org")
    const intruder = await w.mac("runner-ops-mac", ops.key)
    assert.equal((await w.den(`/v1/handoff/sessions/${saved.handoffId}/return`, intruder)).status, 404)
    assert.equal((await w.den(`/v1/handoff/sessions/${saved.handoffId}/ack`, intruder, { body: { applied: true } })).status, 404)
    assert.equal((await w.den("/v1/handoff/discard", intruder, { body: { handoffId: saved.handoffId } })).status, 404)
    const blob = await w.app.request(`/api/den/v1/handoff/blobs/${sha("notes\n")}`, { headers: { authorization: `Bearer ${intruder}` } })
    assert.equal(blob.status, 404)
    assert.deepEqual((await w.den("/v1/handoff/sessions", intruder)).body.items, [])
    const phone = await phoneSessions(w, ops.key)
    assert.equal(phone.sessions.length, 0)
    assert.equal(phone.computers.some((computer) => computer.label === "Cloud"), false)
    const stolen = await w.den("/v1/session-runners/token", ops.key, { body: { ...w.registration(`seyali-cloud-${w.dev.record.id}`), capabilities: CAPABILITIES } })
    assert.equal(stolen.status, 409, "nobody can sign in as someone's Cloud computer")
    const mine = await w.mac()
    const discarded = await w.den("/v1/handoff/discard", mine, { body: { handoffId: saved.handoffId } })
    assert.equal(discarded.body.discarded, true)
    await assert.rejects(stat(path.join(w.root, saved.handoffId)))
  } finally {
    await w.cleanup()
  }
})

test("admins see handoffs without content and can discard one", async () => {
  const w = await world()
  try {
    const { saved } = await moved(w)
    const listed = await w.admin("GET", "/handoffs")
    assert.equal(listed.status, 200)
    const body = await listed.text()
    assert.doesNotMatch(body, /Bluebird|launch|ses_launch|ws_launch/)
    const parsed = z.object({ handoffs: z.array(z.object({ handoffId: z.string(), email: z.string(), state: z.string(), bytes: z.number() })) }).parse(JSON.parse(body))
    assert.equal(parsed.handoffs[0]?.state, "cloud")
    assert.equal(parsed.handoffs[0]?.email, "dev@paraframes.org")
    const computers = await w.admin("GET", "/computers")
    assert.doesNotMatch(await computers.text(), /seyali-cloud-/, "the Cloud computer is listed with handoffs, not with computers")
    const discarded = await w.admin("POST", `/handoffs/${saved.handoffId}/discard`)
    assert.equal(discarded.status, 200)
    assert.equal(z.object({ state: z.string() }).parse(w.db.prepare("SELECT state FROM handoffs WHERE id = ?").get(saved.handoffId)).state, "discarded")
    await assert.rejects(stat(path.join(w.root, saved.handoffId)))
  } finally {
    await w.cleanup()
  }
})

test("cloud sessions start again after the console restarts", async () => {
  const w = await world()
  try {
    const { saved, engine } = await moved(w)
    const before = z.object({ key_id: z.string() }).parse(w.db.prepare("SELECT key_id FROM handoffs WHERE id = ?").get(saved.handoffId))
    await w.services.handoff.stop()
    assert.equal(engine.stopped, true)
    const restarted = createServices(w.db, { now: w.clock.now, handoff: w.options })
    await restarted.handoff.start()
    await restarted.handoff.settle()
    const relaunched = w.engines.at(-1)
    assert.ok(relaunched && relaunched !== engine)
    assert.equal(relaunched.launch.cwd, engine.launch.cwd)
    assert.match(relaunched.prompts.at(-1)?.text ?? "", /^Continue where you left off/)
    const after = z.object({ state: z.string(), key_id: z.string() }).parse(w.db.prepare("SELECT state, key_id FROM handoffs WHERE id = ?").get(saved.handoffId))
    assert.equal(after.state, "cloud")
    assert.notEqual(after.key_id, before.key_id)
    assert.notEqual(z.object({ revoked_at: z.number().nullable() }).parse(w.db.prepare("SELECT revoked_at FROM keys WHERE id = ?").get(before.key_id)).revoked_at, null)
    const listed = restarted.hub.list(w.dev.record)
    assert.ok(listed.sessions.some((session) => session.computerLabel === "Cloud" && session.sessionId === "ses_launch"))
    await restarted.handoff.stop()
  } finally {
    await w.cleanup()
  }
})
