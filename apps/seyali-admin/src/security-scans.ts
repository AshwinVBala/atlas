import { spawn } from "node:child_process"
import { admitScan, refundScan } from "./credits.ts"
import { randomBytes } from "node:crypto"
import { lstat, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import type { Member } from "./identity.ts"
import { parseJson } from "./json.ts"
import { skillsFor } from "./library.ts"
import { effectiveModelAccess } from "./policy.ts"
import { requestBodyCeiling } from "./tenant.ts"
import { endSession, prepareLayout, sessionCommand, sessionLayout, toolboxPython, type Sandbox, type SessionCommand } from "./sandbox.ts"

export const SCAN_SCRIPT = fileURLToPath(new URL("../sandbox/security-scan/scan.py", import.meta.url))
export const SCAN_SKILL = "security-scan"
export const SCAN_SWEEP_MS = 7 * 86_400_000
const MB = 1_000_000
const RESULT_LIMIT_BYTES = 50 * MB
const RESULT_FILES_MAX = 20_000

export type ScanOptions = {
  root: string | null
  sandbox: Sandbox
  maxUploadBytes?: number
  maxUnpackedBytes?: number
  maxFiles?: number
  concurrency?: number
  timeoutMs?: number
  resultTtlMs?: number
  now?: () => number
  onError?: (error: unknown) => void
}

export class ScanError extends Error {
  readonly status: 402 | 403 | 404 | 409 | 413 | 429 | 503
  constructor(status: 402 | 403 | 404 | 409 | 413 | 429 | 503, message: string) {
    super(message)
    this.status = status
  }
}

type Job = {
  id: string
  memberId: string
  actor: string
  status: "queued" | "running" | "done" | "failed"
  message: string | null
  bytes: number
  upload: Uint8Array | null
  result: Buffer | null
  expiresAt: number
}

const RunStatus = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  message: z.string().optional(),
  seconds: z.number().optional(),
  files: z.number().optional(),
  severity: z.record(z.string(), z.number()).optional(),
  scanners: z.record(z.string(), z.object({ status: z.string().optional(), findings: z.number().optional() })).optional(),
})

function lastJson(stdout: string): unknown {
  try {
    return parseJson(stdout.trim().split("\n").at(-1) ?? "")
  } catch {
    return null
  }
}

export const EXPIRED = "Scan results expired or were already fetched. Run the scan again."

export function defaultScanRoot(dbPath: string) {
  const configured = process.env.SEYALI_SCAN_ROOT?.trim()
  if (configured) return path.resolve(configured)
  const worker = process.env.SEYALI_WORKER_ROOT?.trim()
  if (worker) return path.join(path.resolve(worker), "scans")
  return dbPath === ":memory:" ? null : path.join(path.dirname(path.resolve(dbPath)), "seyali-scans")
}

export function scanAccess(db: Db, member: Member): { ok: true } | { ok: false; reason: string } {
  const skill = skillsFor(db, member).find((entry) => entry.name === SCAN_SKILL)
  if (!skill) return { ok: false, reason: "The security scan skill is not shared with you" }
  if (skill.models.length === 0) return { ok: true }
  const access = effectiveModelAccess(db, member)
  return skill.models.some((model) => access.allowed(model).ok) ? { ok: true } : { ok: false, reason: `Security scans are for people who may use ${skill.models.join(" or ")}` }
}

async function regularFiles(root: string, relative = ""): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => [])) {
    const next = relative ? `${relative}/${entry.name}` : entry.name
    const info = await lstat(path.join(root, next))
    if (info.isDirectory()) found.push(...(await regularFiles(root, next)))
    else if (info.isFile()) found.push(next)
  }
  return found
}

async function packResults(out: string) {
  const files = await regularFiles(out)
  if (files.length > RESULT_FILES_MAX) throw new Error("the scan produced too many result files")
  let total = 0
  for (const file of files) total += (await stat(path.join(out, file))).size
  if (total > RESULT_LIMIT_BYTES) throw new Error("the scan results are too large")
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn("tar", ["-czf", "-", "-C", out, "--no-recursion", "--null", "-T", "-"], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } })
    const chunks: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar failed with code ${code ?? "unknown"}`))))
    child.stdin.end(files.map((file) => `${file}\0`).join(""))
  })
}

function runSandboxed(command: SessionCommand, cwd: string, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; timedOut: boolean }>((resolve) => {
    const child = spawn(command.command, command.args, { cwd, env: command.env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let timedOut = false
    const killGroup = () => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        return
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => void (stdout = `${stdout}${chunk.toString("utf8")}`.slice(-20_000)))
    child.stderr.resume()
    const ended = new Promise<void>((done) => {
      child.once("exit", () => done())
      child.once("error", () => done())
    }).then(() => endSession(command))
    child.once("error", () => {
      clearTimeout(timer)
      void ended.then(() => resolve({ code: null, stdout, timedOut }))
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      killGroup()
      void ended.then(() => resolve({ code, stdout, timedOut }))
    })
  })
}

export function createSecurityScans(db: Db, options: ScanOptions) {
  const now = options.now ?? Date.now
  const maxUpload = Math.min(options.maxUploadBytes ?? Number(process.env.SEYALI_SCAN_MAX_UPLOAD_MB ?? 50) * MB, requestBodyCeiling(db))
  const maxUnpacked = options.maxUnpackedBytes ?? Number(process.env.SEYALI_SCAN_MAX_UNPACKED_MB ?? 500) * MB
  const maxFiles = options.maxFiles ?? Number(process.env.SEYALI_SCAN_MAX_FILES ?? 50_000)
  const concurrency = options.concurrency ?? Math.max(1, Number(process.env.SEYALI_SCAN_CONCURRENCY ?? 2) || 2)
  const timeoutMs = options.timeoutMs ?? 20 * 60_000
  const resultTtl = options.resultTtlMs ?? 24 * 3_600_000
  const onError = options.onError ?? (() => undefined)
  const jobs = new Map<string, Job>()
  const queue: Job[] = []
  let running = 0

  const forget = () => {
    for (const [id, job] of jobs) if ((job.status === "done" || job.status === "failed") && job.expiresAt <= now()) jobs.delete(id)
  }

  const finish = (job: Job, status: "done" | "failed", message: string | null, result: Buffer | null) => {
    job.status = status
    if (status === "failed") refundScan(db, job.id)
    job.message = message
    job.result = result
    job.upload = null
    job.expiresAt = now() + resultTtl
  }

  const run = async (job: Job) => {
    const root = options.root
    const plan = options.sandbox.plan()
    if (!root || plan.kind !== "on" || !plan.toolbox.ready) {
      finish(job, "failed", "Scans run only in the cloud sandbox with its toolbox, which this console does not have ready.", null)
      return
    }
    const dir = path.join(root, job.id)
    const started = now()
    let outcome: z.infer<typeof RunStatus> = { ok: false, error: "failed" }
    try {
      const layout = sessionLayout(dir)
      await prepareLayout(layout)
      const upload = job.upload ?? new Uint8Array()
      job.upload = null
      await writeFile(path.join(layout.work, "upload.tar.gz"), upload, { mode: 0o600 })
      const command = await sessionCommand(
        plan,
        layout,
        [toolboxPython(plan.toolbox.path), "-I", SCAN_SCRIPT, "upload.tar.gz", "project", "out"],
        { SEYALI_SCAN_MAX_BYTES: String(maxUnpacked), SEYALI_SCAN_MAX_FILES: String(maxFiles), SEYALI_SCAN_TIMEOUT: String(Math.floor(timeoutMs / 3_000)) },
        { network: "none", readable: [path.dirname(SCAN_SCRIPT)] },
      )
      const result = await runSandboxed(command, layout.work, timeoutMs)
      const parsed = RunStatus.safeParse(lastJson(result.stdout))
      outcome = parsed.success ? parsed.data : { ok: false, error: result.timedOut ? "timeout" : "failed" }
      await rm(path.join(layout.work, "project"), { recursive: true, force: true })
      await rm(path.join(layout.work, "upload.tar.gz"), { force: true })
      if (outcome.ok) finish(job, "done", null, await packResults(path.join(layout.work, "out")))
      else finish(job, "failed", outcome.error === "limit" ? `The project is over the scan limits: ${outcome.message ?? ""}` : result.timedOut ? "The scan took too long." : "The scan could not finish.", null)
    } catch (error) {
      onError(error)
      finish(job, "failed", "The scan could not finish.", null)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(onError)
      audit(db, {
        actor: job.actor,
        action: job.status === "done" ? "security_scan.finished" : "security_scan.failed",
        target: job.id,
        detail: {
          bytes: job.bytes,
          files: outcome.files ?? 0,
          seconds: Math.round((now() - started) / 1_000),
          severity: outcome.severity ?? {},
          scanners: outcome.scanners ?? {},
          ...(outcome.error ? { error: outcome.error } : {}),
        },
      })
    }
  }

  const pump = () => {
    while (running < concurrency && queue.length) {
      const job = queue.shift()
      if (!job) break
      running++
      job.status = "running"
      void run(job)
        .catch(onError)
        .finally(() => {
          running--
          pump()
        })
    }
  }

  return {
    maxUploadBytes: maxUpload,
    access: (member: Member) => scanAccess(db, member),
    submit(member: Member, upload: Uint8Array) {
      forget()
      const access = scanAccess(db, member)
      if (!access.ok) throw new ScanError(403, access.reason)
      if (!options.root) throw new ScanError(503, "This console has no folder for scans.")
      if (upload.byteLength > maxUpload) throw new ScanError(413, `The project is over the ${Math.round(maxUpload / MB)} MB upload limit.`)
      if ([...jobs.values()].some((job) => job.memberId === member.id && (job.status === "queued" || job.status === "running")))
        throw new ScanError(429, "You already have a scan running. Wait for it to finish.")
      const job: Job = { id: `scn_${randomBytes(12).toString("hex")}`, memberId: member.id, actor: member.email, status: "queued", message: null, bytes: upload.byteLength, upload, result: null, expiresAt: Number.POSITIVE_INFINITY }
      const counted = admitScan(db, member, job.id)
      if (!counted.ok) throw new ScanError(402, counted.message)
      jobs.set(job.id, job)
      queue.push(job)
      pump()
      return { id: job.id, status: job.status }
    },
    state(member: Member, id: string) {
      forget()
      const job = jobs.get(id)
      if (!job || job.memberId !== member.id || (job.status === "done" && !job.result)) throw new ScanError(404, EXPIRED)
      return { id: job.id, status: job.status, ...(job.message ? { message: job.message } : {}) }
    },
    take(member: Member, id: string) {
      forget()
      const job = jobs.get(id)
      if (!job || job.memberId !== member.id) throw new ScanError(404, EXPIRED)
      if (job.status === "queued" || job.status === "running") throw new ScanError(409, "The scan is still running.")
      if (job.status === "failed" || !job.result) throw new ScanError(404, job.message ?? EXPIRED)
      const result = job.result
      jobs.delete(id)
      return result
    },
    async start() {
      if (!options.root) return
      await rm(options.root, { recursive: true, force: true })
      await mkdir(options.root, { recursive: true, mode: 0o700 })
    },
    async sweep() {
      forget()
      if (!options.root) return
      const active = new Set([...jobs.values()].filter((job) => job.status === "running").map((job) => job.id))
      for (const entry of await readdir(options.root, { withFileTypes: true }).catch(() => [])) {
        if (active.has(entry.name)) continue
        const info = await stat(path.join(options.root, entry.name)).catch(() => null)
        if (info && now() - info.mtimeMs > SCAN_SWEEP_MS) await rm(path.join(options.root, entry.name), { recursive: true, force: true })
      }
    },
    held: () => [...jobs.values()].filter((job) => job.result !== null).length,
  }
}

export type SecurityScans = ReturnType<typeof createSecurityScans>
