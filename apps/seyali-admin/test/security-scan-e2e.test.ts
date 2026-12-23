import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { serve } from "@hono/node-server"
import { z } from "zod"
import { createApp } from "../src/app.ts"
import { installBuiltinSkill } from "../src/builtin-skills.ts"
import { openDb } from "../src/db.ts"
import { createMember, issueKey } from "../src/identity.ts"
import { writePolicy } from "../src/policy.ts"
import { createProvider } from "../src/providers.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { createSandbox, defaultPython, LAUNCHER, prepareLayout, probeSandbox, sessionCommand, sessionLayout, toolboxState, type SandboxHost } from "../src/sandbox.ts"
import { EXPIRED } from "../src/security-scans.ts"
import { updateSettings } from "../src/settings.ts"

const CLIENT = fileURLToPath(new URL("../skills/security-scan/secscan.sh", import.meta.url))
const TOOLBOX = process.env.SEYALI_SANDBOX_TOOLBOX?.trim() ?? ""
const FAKE_KEY = ["AKIA", "FAKEFAKEFAKE0000"].join("")
const python = defaultPython()
const probe = await probeSandbox(python)
const scanners = TOOLBOX && ["osemgrep", "gitleaks", "osv-scanner"].every((name) => existsSync(path.join(TOOLBOX, "bin", name)))
const skip = !probe.ok
  ? `Landlock is not usable here: ${probe.reason ?? "unknown"}`
  : !TOOLBOX || !toolboxState(TOOLBOX).ready || !scanners
    ? "set SEYALI_SANDBOX_TOOLBOX to a toolbox prepared with --hook sandbox/hooks/security-scanners.sh"
    : false
const host = (): SandboxHost => ({ python, launcher: LAUNCHER, toolbox: TOOLBOX, probe, fileSizeBytes: 4 * 1024 ** 3 })

async function consoleHost(root: string) {
  const db = openDb(":memory:")
  updateSettings(db, { domains: ["paraframes.org"], zeroDataRetention: true, sandbox: { enabled: true } })
  createProvider(db, { name: "Local models", kind: "openai", baseURL: "http://models.invalid/v1", apiKey: "unused", models: ["seyali-cyber", "qwen-coder"] })
  const owner = createMember(db, { email: "owner@paraframes.org", role: "owner" }, [])
  installBuiltinSkill(db, owner, "security-scan", { orgWide: true, models: ["paraframes/seyali-cyber"], offered: new Set(["seyali-cyber", "qwen-coder"]) })
  const dev = createMember(db, { email: "dev@paraframes.org" }, ["paraframes.org"])
  const clock = { offset: 0 }
  const scanRoot = path.join(root, "scans")
  const services = createServices(db, { now: () => Date.now() + clock.offset, sandbox: createSandbox(db, host()), scans: { root: scanRoot, maxUploadBytes: 5_000_000 } })
  await services.scans.start()
  const app = createApp(db, { services })
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" })
  await new Promise<void>((resolve) => server.once("listening", () => resolve()))
  const address = server.address()
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
  const key = issueKey(db, { memberId: dev.id, kind: "personal", name: "desktop" }).secret
  await writeFile(path.join(root, "key"), key, { mode: 0o600 })
  const env = { PARAFRAMES_MODEL_BASE_URL: `${url}/v1`, PARAFRAMES_MODEL_API_KEY_FILE: path.join(root, "key") }
  return { db, url, key, env, clock, scanRoot, services, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function memberProject(root: string) {
  const dir = path.join(root, "project")
  await mkdir(path.join(dir, "app"), { recursive: true })
  await mkdir(path.join(dir, "node_modules", "left-out"), { recursive: true })
  await writeFile(path.join(dir, "app", "run.py"), ["import subprocess", "", "", "def run(command):", "    return subprocess.call(command, shell=True)", ""].join("\n"))
  await writeFile(path.join(dir, "requirements.txt"), "jinja2==2.10\n")
  await writeFile(path.join(dir, ".gitignore"), ".env\n")
  await writeFile(path.join(dir, ".env"), `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n`)
  await writeFile(path.join(dir, "node_modules", "left-out", "index.js"), "eval(process.argv[2])\n")
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  git("init", "-q")
  git("add", "app/run.py", ".gitignore")
  return dir
}

function client(cwd: string, args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn("sh", [CLIENT, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd, LANG: "C.UTF-8", ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => void (err += chunk.toString("utf8")))
    child.once("close", (code) => resolve({ code, out, err }))
  })
}

function everyRow(db: ReturnType<typeof openDb>) {
  const tables = z.array(z.object({ name: z.string() })).parse(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM "${table.name}"`).all())).join("\n")
}

const AuditRow = z.object({ action: z.string(), actor: z.string(), detail: z.string() })

test("a ZDR member's scan runs in the sandbox, comes back to the project, and leaves nothing on the console", { skip }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-scan-e2e-"))
  const consoleHost_ = await consoleHost(root)
  try {
    const project = await memberProject(root)
    writePolicy(consoleHost_.db, "models", { type: "org" }, { allow: ["qwen-coder"] })
    const refused = await client(project, ["scan"], consoleHost_.env)
    assert.equal(refused.code, 1)
    assert.match(refused.err, /Security scans are for people who may use seyali-cyber/)
    writePolicy(consoleHost_.db, "models", { type: "org" }, { allow: ["*"] })

    const scan = await client(project, ["scan"], consoleHost_.env)
    assert.equal(scan.code, 0, scan.err)
    assert.match(scan.out, /Sent 3 files/)
    assert.match(scan.out, /semgrep: ran\n {2}gitleaks: ran\n {2}osv-scanner: ran/)
    assert.equal(`${scan.out}${scan.err}`.includes(consoleHost_.key), false, "the key is never printed")
    const tsv = await readFile(path.join(project, ".seyali", "security", "findings.tsv"), "utf8")
    assert.match(tsv, /seyali\.python\.subprocess-shell-true\tapp\/run\.py\t5/)
    assert.match(tsv, /\tosv-scanner\t(PYSEC|GHSA)-/)
    assert.doesNotMatch(tsv, /node_modules|\.env/, "ignored files and node_modules stay on the computer")
    assert.match(await readFile(path.join(project, ".git", "info", "exclude"), "utf8"), /^\.seyali\/security\/$/m)
    assert.equal(spawnSync("git", ["-C", project, "status", "--porcelain", "--", ".seyali"], { encoding: "utf8" }).stdout, "", "findings are kept out of git")
    assert.match((await client(project, ["next", "1"], {})).out, /^\[f[0-9a-f]{8}\] /m)

    assert.deepEqual(await readdir(consoleHost_.scanRoot), [], "the upload, the unpacked copy and the scanner output are gone")
    assert.equal(consoleHost_.services.scans.held(), 0, "the fetched result is gone from memory")
    const rows = everyRow(consoleHost_.db)
    for (const content of ["run.py", "requirements.txt", "subprocess", "jinja2", FAKE_KEY]) assert.equal(rows.includes(content), false, `the database holds no ${content}`)
    const audits = z.array(AuditRow).parse(consoleHost_.db.prepare("SELECT action, actor, detail FROM audit WHERE action LIKE 'security_scan.%' ORDER BY seq").all())
    assert.deepEqual(audits.map((row) => row.action), ["security_scan.refused", "security_scan.finished"])
    const detail = z.object({ bytes: z.number(), files: z.number(), seconds: z.number(), severity: z.record(z.string(), z.number()), scanners: z.record(z.string(), z.object({ status: z.string(), findings: z.number() })) }).parse(JSON.parse(audits[1]?.detail ?? "{}"))
    assert.equal(detail.files, 3)
    assert.equal(audits[1]?.actor, "dev@paraframes.org")
  } finally {
    await consoleHost_.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("scan results are fetched once, expire after a day, and uploads are limited in size and to one scan at a time", { skip }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-scan-e2e-"))
  const consoleHost_ = await consoleHost(root)
  try {
    const project = await memberProject(root)
    const archive = path.join(root, "upload.tar.gz")
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", project, "app"]).status, 0)
    const auth = { authorization: `Bearer ${consoleHost_.key}` }
    const post = (body: Uint8Array) => fetch(`${consoleHost_.url}/v1/security-scans`, { method: "POST", headers: { ...auth, "content-type": "application/gzip" }, body })
    const state = (id: string) => fetch(`${consoleHost_.url}/v1/security-scans/${id}`, { headers: auth })
    const Created = z.object({ id: z.string(), status: z.string() })

    const first = Created.parse(await (await post(await readFile(archive))).json())
    assert.equal((await post(await readFile(archive))).status, 429, "one scan at a time per member")
    for (let waited = 0; waited < 300; waited++) {
      const status = z.object({ status: z.string() }).parse(await (await state(first.id)).json()).status
      if (status === "done" || status === "failed") break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    consoleHost_.clock.offset = 25 * 3_600_000
    const expired = await state(first.id)
    assert.equal(expired.status, 404)
    assert.equal(z.object({ error: z.string() }).parse(await expired.json()).error, EXPIRED)
    assert.equal(consoleHost_.services.scans.held(), 0)

    const big = await post(randomBytes(6_000_000))
    assert.equal(big.status, 413)
    assert.match(await big.text(), /over the 5 MB upload limit/)
    const local = await client(project, ["scan"], { ...consoleHost_.env, SEYALI_SCAN_MAX_UPLOAD_MB: "0" })
    assert.match(local.err, /over the 0 MB limit/)
    assert.equal((await fetch(`${consoleHost_.url}/v1/security-scans/${first.id}`)).status, 401)
    assert.deepEqual(await readdir(consoleHost_.scanRoot), [])
  } finally {
    await consoleHost_.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("a sandbox with no network refuses every new socket, and an open one does not", { skip: probe.ok ? false : `Landlock is not usable here: ${probe.reason ?? "unknown"}` }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-scan-net-"))
  try {
    const layout = sessionLayout(root)
    await prepareLayout(layout)
    const plan = { kind: "on" as const, host: { python, launcher: LAUNCHER, toolbox: path.join(root, "no-toolbox"), probe, fileSizeBytes: 1024 ** 3 }, toolbox: toolboxState(path.join(root, "no-toolbox")) }
    const attempt = async (network: "open" | "none") => {
      const command = await sessionCommand(plan, layout, [python, "-I", "-c", "import socket; socket.socket(socket.AF_INET, socket.SOCK_STREAM).close(); socket.socketpair(); print('made')"], {}, { network })
      return spawnSync(command.command, command.args, { cwd: layout.work, env: command.env, encoding: "utf8" })
    }
    const closed = await attempt("none")
    assert.notEqual(closed.status, 0)
    assert.match(closed.stderr, /PermissionError|Permission denied/)
    const open = await attempt("open")
    assert.equal(open.stdout.trim(), "made", open.stderr)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
