import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { chmod, mkdir, readFile, rename, rm } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"

export const LAUNCHER_SOURCE = fileURLToPath(new URL("../sandbox/seyali-sandbox.c", import.meta.url))
export const LAUNCHER_NAME = "seyali-sandbox"
export const COMPILE_FLAGS = ["-O2", "-Wall", "-Wextra", "-Werror", "-fstack-protector-strong", "-D_FORTIFY_SOURCE=2", "-fPIE", "-pie"] as const
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"

export const LauncherDigest = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), source: z.string().regex(/^[0-9a-f]{64}$/) })
export type LauncherDigest = z.infer<typeof LauncherDigest>

export type LauncherRef = { path: string; digest: LauncherDigest | null }

export class LauncherBuildError extends Error {}

export const toolboxLauncher = (toolbox: string) => path.join(toolbox, "libexec", LAUNCHER_NAME)

const hashes = new Map<string, { stamp: string; sha256: string }>()

function fileSha256(file: string) {
  const info = statSync(file)
  const stamp = `${info.size}:${info.mtimeMs}:${info.ino}`
  const cached = hashes.get(file)
  if (cached?.stamp === stamp) return cached.sha256
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex")
  hashes.set(file, { stamp, sha256 })
  return sha256
}

export const sourceSha256 = () => fileSha256(LAUNCHER_SOURCE)

export function launcherProblem(ref: LauncherRef, expected: LauncherDigest | null) {
  if (!existsSync(ref.path)) return `The sandbox launcher ${ref.path} is missing. Run seyali-admin sandbox prepare on the console's host.`
  if (!expected) return "The toolbox manifest has no checksum for the sandbox launcher. Run seyali-admin sandbox prepare on the console's host."
  if (fileSha256(ref.path) !== expected.sha256) return `The sandbox launcher ${ref.path} does not match the checksum recorded when it was built. Run seyali-admin sandbox prepare again.`
  if (sourceSha256() !== expected.source) return "The sandbox launcher was built from an older seyali-sandbox.c than this console has. Run seyali-admin sandbox prepare again."
  return null
}

function compile(cc: string, args: readonly string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cc, [...args], { env: { PATH: SYSTEM_PATH, LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "pipe"] })
    let err = ""
    child.stderr.on("data", (chunk: Buffer) => void (err = `${err}${chunk.toString("utf8")}`.slice(-4_000)))
    child.once("error", (error) => reject(new LauncherBuildError(`${cc} could not start: ${error.message}. The sandbox launcher needs gcc on the console's host.`)))
    child.once("close", (code) => (code === 0 ? resolve() : reject(new LauncherBuildError(`${cc} could not build the sandbox launcher: ${err.trim()}`))))
  })
}

export async function buildLauncher(dir: string, cc = process.env.SEYALI_SANDBOX_CC?.trim() || "gcc"): Promise<LauncherRef & { digest: LauncherDigest }> {
  await mkdir(dir, { recursive: true, mode: 0o755 })
  const target = path.join(dir, LAUNCHER_NAME)
  const staged = path.join(dir, `.${LAUNCHER_NAME}-${randomBytes(6).toString("hex")}`)
  const source = createHash("sha256").update(await readFile(LAUNCHER_SOURCE)).digest("hex")
  try {
    await compile(cc, [...COMPILE_FLAGS, "-o", staged, LAUNCHER_SOURCE, "-lpthread"])
    await chmod(staged, 0o755)
    await rename(staged, target)
  } finally {
    await rm(staged, { force: true })
  }
  const sha256 = createHash("sha256").update(await readFile(target)).digest("hex")
  return { path: target, digest: { sha256, source } }
}
