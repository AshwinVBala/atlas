import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CloudEngine, EngineLaunch } from "../../seyali-admin/src/handoff-engine.ts"
import { isRecord, record } from "../../seyali-admin/src/json.ts"
import { automationSetup, PUBLIC_URL } from "../../seyali-admin/test/helpers.ts"

const out = process.argv[2] ?? new URL("../SeyaliCore/Tests/SeyaliCoreTests/Fixtures", import.meta.url).pathname
mkdirSync(out, { recursive: true })
const save = (name: string, value: unknown) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2) + "\n")
const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex")
const CAPS = ["remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1"]
const MAC = "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1"
const SESSION = "ses_handofffixture1"
const WORKSPACE = "ws_8f2c0a9d1e3b4c5d6e7f8091"

const FILES: Record<string, { content: string; mode: number }> = {
  "src/app.ts": { content: "export const version = 1\n", mode: 0o644 },
  "notes.md": { content: "Launch notes\n", mode: 0o644 },
  "scripts/run.sh": { content: "#!/bin/sh\necho hi\n", mode: 0o755 },
}
const LINK = { path: "current", target: "src/app.ts" }
const exported = JSON.stringify({
  info: { id: SESSION, title: "Write the output", location: { directory: "/Users/dev/launch" }, time: { created: 1797969540000, updated: 1797969541000 } },
  messages: [{ id: "msg_user1", type: "user", text: "Write hi to out.txt", time: { created: 1797969540000 } }],
})
writeFileSync(`${out}/handoff-session-export.json`, exported)

class StandInEngine implements CloudEngine {
  readonly launch: EngineLaunch
  readonly sessions = new Map<string, { info: Record<string, unknown>; messages: Record<string, unknown>[] }>()
  readonly running = new Set<string>()

  constructor(launch: EngineLaunch) {
    this.launch = launch
  }

  private stored(sessionId: string) {
    const found = this.sessions.get(sessionId)
    if (!found) throw new Error(`no session ${sessionId}`)
    return found
  }

  async importSession(data: unknown, directory: string) {
    const value = record(data)
    const info = record(value.info)
    this.sessions.set(String(info.id), { info: { ...info, location: { directory } }, messages: Array.isArray(value.messages) ? value.messages.filter(isRecord) : [] })
  }

  async exportSession(sessionId: string) {
    return this.stored(sessionId)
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
    stored.messages.push({ id: messageId, type: "user", text, time: { created: 1797969600000 } })
    this.running.add(sessionId)
    const work = this.launch.cwd
    await writeFile(path.join(work, "out.txt"), "hi\n")
    await writeFile(path.join(work, "src/app.ts"), "export const version = 2\n")
    await writeFile(path.join(work, "README.md"), "Cloud readme\n")
    await rm(path.join(work, "notes.md"))
    await mkdir(path.join(work, "node_modules/left-pad"), { recursive: true })
    await writeFile(path.join(work, "node_modules/left-pad/index.js"), "module.exports = 1\n")
    stored.messages.push({ id: "msg_cloud1", type: "assistant", time: { created: 1797969601000, completed: 1797969602000 }, content: [{ type: "text", text: "Wrote out.txt." }] })
  }

  async setModel() {}

  async interrupt(sessionId: string) {
    return this.running.delete(sessionId)
  }

  async permissions() {
    return []
  }

  async replyPermission() {}

  async forms() {
    return []
  }

  async replyForm() {}

  async cancelForm() {}

  async stop() {
    this.running.clear()
  }
}

const root = mkdtempSync(path.join(tmpdir(), "seyali-handoff-fixtures-"))
const t = automationSetup({
  handoff: { root, bin: "/opt/seyali/bin/seyali", consoleUrl: PUBLIC_URL, concurrency: 2, observeMs: 0, pollMs: 2, stepWaitMs: 30, settleWaitMs: 30, launch: async (input) => new StandInEngine(input) },
})
try {
  const dev = t.member("dev@paraframes.org")
  const mint = async () => {
    const minted = await t.den("/v1/session-runners/token", dev.key, { body: { runnerId: MAC, protocolVersion: 1, supportedExecutionTargets: ["desktop"], capabilities: CAPS, appVersion: "1.0.0", platform: "darwin", concurrency: 1 } })
    if (minted.status !== 200) throw new Error(JSON.stringify(minted.body))
    return String(minted.body.token)
  }
  const expect = (what: string, response: { status: number; body: unknown }, status: number) => {
    if (response.status !== status) throw new Error(`${what}: ${response.status} ${JSON.stringify(response.body)}`)
    return response.body
  }
  const token = await mint()
  save("handoff-settings-off.json", expect("settings", await t.den("/v1/handoff/settings", token), 200))
  save("handoff-error-off-here.json", expect("leave while off", await t.den("/v1/handoff/leave", token, { body: { sessions: [{ workspaceId: WORKSPACE, sessionId: SESSION }] } }), 409))
  save("handoff-settings.json", expect("enable", await t.den("/v1/handoff/settings", token, { method: "PUT", body: { enabled: true } }), 200))
  const at = t.clock.now()
  save("handoff-status.json", expect("status", await t.den("/v1/handoff/status", token, { method: "PUT", body: { workspaceId: WORKSPACE, sessionId: SESSION, folderName: "launch", status: "running", lastStepAt: null } }), 200))

  const files = [
    ...Object.entries(FILES).map(([file, entry]) => ({ path: file, kind: "file", sha256: sha(entry.content), size: Buffer.byteLength(entry.content), mode: entry.mode })),
    { path: LINK.path, kind: "symlink", target: LINK.target },
  ].sort((left, right) => (left.path < right.path ? -1 : 1))
  const begin = { workspaceId: WORKSPACE, sessionId: SESSION, folderName: "launch", sessionStatus: "running", stepAt: at, baseCheckpointId: null, git: false, ignores: [], session: { sha256: sha(exported), size: Buffer.byteLength(exported) }, files, deleted: [] }
  const begun = record(expect("begin", await t.den("/v1/handoff/checkpoints", token, { body: begin }), 201))
  save("handoff-begin.json", begun)
  const contents = new Map([...Object.values(FILES).map((entry) => entry.content), exported].map((content) => [sha(content), content]))
  const missing = Array.isArray(begun.missing) ? begun.missing.map(String) : []
  save("handoff-error-blobs-missing.json", expect("early commit", await t.den(`/v1/handoff/checkpoints/${begun.checkpointId}/commit`, token, { body: {} }), 409))
  for (const [index, hash] of missing.entries()) {
    const response = await t.app.request(`/api/den/v1/handoff/blobs/${hash}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: contents.get(hash) ?? "" })
    const body = await response.json()
    if (response.status !== 201) throw new Error(JSON.stringify(body))
    if (index === 0) save("handoff-upload.json", body)
  }
  save("handoff-commit.json", expect("commit", await t.den(`/v1/handoff/checkpoints/${begun.checkpointId}/commit`, token, { body: {} }), 200))
  save("handoff-error-base-mismatch.json", expect("stale base", await t.den("/v1/handoff/checkpoints", token, { body: { ...begin, baseCheckpointId: "chk_gone" } }), 409))
  await t.admin("PATCH", "/settings", { handoff: { maxFileBytes: 1024 * 1024 } })
  save("handoff-error-file-too-large.json", expect("big file", await t.den("/v1/handoff/checkpoints", token, { body: { ...begin, sessionId: "ses_big", files: [{ path: "video.mov", kind: "file", sha256: sha("v"), size: 5 * 1024 * 1024, mode: 0o644 }] } }), 413))
  await t.admin("PATCH", "/settings", { handoff: { maxFileBytes: 100 * 1024 * 1024 } })
  save("handoff-sessions.json", expect("sessions", await t.den("/v1/handoff/sessions", token), 200))

  save("handoff-leave.json", expect("leave", await t.den("/v1/handoff/leave", token, { body: { sessions: [{ workspaceId: WORKSPACE, sessionId: SESSION, lastStepAt: at }, { workspaceId: WORKSPACE, sessionId: "ses_neversaved", lastStepAt: null }] } }), 200))
  await t.services.handoff.settle()
  save("handoff-phone-sessions.json", expect("phone", await t.den("/v1/sessions", dev.key), 200))
  save("handoff-error-session-in-cloud.json", expect("checkpoint in the cloud", await t.den("/v1/handoff/checkpoints", token, { body: begin }), 409))

  t.clock.offset += 1_000
  const reopened = await mint()
  const returns = record(expect("returns", await t.den("/v1/handoff/returns?waitMs=5000", reopened), 200))
  save("handoff-returns.json", returns)
  const item = Array.isArray(returns.items) ? record(returns.items[0]) : {}
  const pack = record(expect("package", await t.den(String(item.packagePath), reopened), 200))
  save("handoff-return.json", pack)
  const blobs: Record<string, string> = {}
  const wanted = [record(pack.session).sha256, ...(Array.isArray(pack.changes) ? pack.changes.map((change) => record(change).sha256) : [])].filter((hash) => typeof hash === "string")
  for (const hash of wanted) {
    const response = await t.app.request(`/api/den/v1/handoff/blobs/${hash}`, { headers: { authorization: `Bearer ${reopened}` } })
    blobs[String(hash)] = Buffer.from(await response.arrayBuffer()).toString("base64")
  }
  save("handoff-return-blobs.json", blobs)
  save("handoff-ack.json", expect("ack", await t.den(`/v1/handoff/sessions/${item.handoffId}/ack`, reopened, { body: { applied: true, conflicts: 1 } }), 200))
  save("handoff-discard.json", expect("discard", await t.den("/v1/handoff/discard", reopened, { body: { workspaceId: WORKSPACE, sessionId: SESSION } }), 200))
} finally {
  await t.services.handoff.stop()
  rmSync(root, { recursive: true, force: true })
}
