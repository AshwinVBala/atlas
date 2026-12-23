import { spawn } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { userInfo } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import type { Db } from "./db.ts"
import { audit } from "./events.ts"
import { parseJson } from "./json.ts"
import { readSettings, updateSettings } from "./settings.ts"

export const LAUNCHER = fileURLToPath(new URL("../sandbox/landlock-run.py", import.meta.url))
export const DEFAULT_FILE_SIZE_BYTES = 16 * 1024 ** 3
const PROBE_TIMEOUT_MS = 15_000
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"

export const SandboxProbe = z.object({
  ok: z.boolean(),
  landlock: z.boolean(),
  abi: z.number().int().nullable(),
  seccomp: z.boolean(),
  reason: z.string().nullable(),
  ptraceScope: z.number().int().nullable(),
  kernel: z.string().default(""),
  arch: z.string().default(""),
  python: z.string().default(""),
})
export type SandboxProbe = z.infer<typeof SandboxProbe>

export const ToolboxManifest = z.object({
  version: z.literal(1),
  preparedAt: z.number(),
  python: z.object({ version: z.string() }),
  node: z.object({ version: z.string() }),
  uv: z.object({ version: z.string() }),
  hooks: z.array(z.string()).default([]),
})
export type ToolboxManifest = z.infer<typeof ToolboxManifest>

export type ToolboxState = { path: string; ready: boolean; manifest: ToolboxManifest | null; reason: string | null }

export type SandboxHost = { python: string; launcher: string; toolbox: string; probe: SandboxProbe; fileSizeBytes: number; maxAbi?: number }

export type SandboxPlan = { kind: "off" } | { kind: "on"; host: SandboxHost; toolbox: ToolboxState } | { kind: "blocked"; reason: string }

export type SandboxRule = { path: string; access: "read" | "exec" | "write" | "device"; optional?: boolean; publicChildren?: boolean }
export type SandboxPolicy = { version: 1; rules: SandboxRule[]; env: Record<string, string>; cwd: string; command: string[]; limits: { fileSizeBytes: number }; maxAbi?: number; network?: "none" }

export type SessionOptions = { network?: "open" | "none"; readable?: readonly string[] }

export type SessionLayout = { root: string; work: string; home: string; tmp: string; secrets: string; policy: string; writable: string[]; env: Record<string, string> }

export type SessionCommand = { command: string; args: string[]; env: Record<string, string> }

export const toolboxPython = (toolbox: string) => path.join(toolbox, "python", "bin", "python3")
export const toolboxNode = (toolbox: string) => path.join(toolbox, "node", "bin", "node")
export const toolboxUv = (toolbox: string) => path.join(toolbox, "uv", "uv")

export function defaultPython() {
  const configured = process.env.SEYALI_SANDBOX_PYTHON?.trim()
  if (configured) return configured
  return existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3"
}

export function defaultToolbox(dbPath: string) {
  const configured = process.env.SEYALI_SANDBOX_TOOLBOX?.trim()
  if (configured) return path.resolve(configured)
  return path.join(path.dirname(path.resolve(dbPath === ":memory:" ? "seyali-admin.db" : dbPath)), "seyali-toolbox")
}

export function probeSandbox(python: string, launcher = LAUNCHER): Promise<SandboxProbe> {
  const failed = (reason: string): SandboxProbe => ({ ok: false, landlock: false, abi: null, seccomp: false, reason, ptraceScope: null, kernel: "", arch: "", python: "" })
  if (process.platform !== "linux") return Promise.resolve(failed(`The cloud sandbox needs Linux; this console runs on ${process.platform}.`))
  return new Promise((resolve) => {
    const child = spawn(python, ["-I", "-S", launcher, "--probe"], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: SYSTEM_PATH, LANG: "C.UTF-8" } })
    let out = ""
    let err = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS)
    child.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => void (err = `${err}${chunk.toString("utf8")}`.slice(-2_000)))
    child.once("error", (error) => {
      clearTimeout(timer)
      resolve(failed(`The sandbox launcher could not start with ${python}: ${error.message}`))
    })
    child.once("close", () => {
      clearTimeout(timer)
      try {
        resolve(SandboxProbe.parse(parseJson(out.trim())))
      } catch {
        resolve(failed(`The sandbox launcher did not answer: ${err.trim() || "no output"}`))
      }
    })
  })
}

export function toolboxState(toolbox: string): ToolboxState {
  const missing = (reason: string): ToolboxState => ({ path: toolbox, ready: false, manifest: null, reason })
  let manifest: ToolboxManifest
  try {
    manifest = ToolboxManifest.parse(parseJson(readFileSync(path.join(toolbox, "manifest.json"), "utf8")))
  } catch {
    return missing("The toolbox is not prepared. Run seyali-admin sandbox prepare on the console's host.")
  }
  const absent = [toolboxPython(toolbox), toolboxNode(toolbox), toolboxUv(toolbox)].filter((file) => !existsSync(file))
  if (absent.length) return { path: toolbox, ready: false, manifest, reason: `The toolbox is incomplete (${absent.join(", ")} missing). Run seyali-admin sandbox prepare again.` }
  return { path: toolbox, ready: true, manifest, reason: null }
}

export const TOOLBOX_SCANNERS = ["semgrep", "gitleaks", "osv-scanner"] as const

export function toolboxScanners(toolbox: string) {
  const found: string[] = TOOLBOX_SCANNERS.filter((name) => existsSync(path.join(toolbox, "bin", name)))
  const stamp = path.join(toolbox, "share", "osv-scanner", "downloaded-at")
  if (found.includes("osv-scanner") && existsSync(stamp)) found.push(`OSV databases from ${readFileSync(stamp, "utf8").trim()}`)
  return found
}

export function createSandbox(db: Db, host: SandboxHost | null) {
  const plan = (): SandboxPlan => {
    const enabled = readSettings(db).sandbox.enabled
    if (enabled === false) return { kind: "off" }
    if (!host) return enabled ? { kind: "blocked", reason: "The cloud sandbox is on, but this console was started without it." } : { kind: "off" }
    if (!host.probe.ok) return enabled ? { kind: "blocked", reason: `The cloud sandbox is on, but this host cannot run it: ${host.probe.reason ?? "unknown reason"}` } : { kind: "off" }
    return { kind: "on", host, toolbox: toolboxState(host.toolbox) }
  }
  const adopt = () => {
    if (!host?.probe.ok || readSettings(db).sandbox.enabled !== null) return
    updateSettings(db, { sandbox: { enabled: true } })
    audit(db, { actor: "system", action: "sandbox.enabled", target: "", detail: { abi: host.probe.abi } })
  }
  const status = () => {
    const current = plan()
    const probe = host?.probe ?? null
    const warnings: string[] = []
    if (probe?.ptraceScope === 0) warnings.push("kernel.yama.ptrace_scope is 0, so any process of the console's user may trace another. Landlock still keeps sandboxes from tracing processes outside their own sandbox; set it to 1 or more.")
    return {
      setting: readSettings(db).sandbox.enabled,
      state: current.kind,
      reason: current.kind === "blocked" ? current.reason : current.kind === "off" && probe && !probe.ok ? probe.reason : null,
      landlock: probe ? { available: probe.landlock, abi: probe.abi, reason: probe.landlock ? null : probe.reason } : null,
      seccomp: probe?.seccomp ?? false,
      ptraceScope: probe?.ptraceScope ?? null,
      kernel: probe?.kernel ?? null,
      warnings,
      toolbox: host ? toolboxState(host.toolbox) : null,
    }
  }
  return { plan, adopt, status }
}

export type Sandbox = ReturnType<typeof createSandbox>

export function sessionLayout(root: string): SessionLayout {
  const sub = (...parts: string[]) => path.join(root, ...parts)
  const env = {
    HOME: sub("home"),
    TMPDIR: sub("tmp"),
    XDG_CONFIG_HOME: sub("xdg/config"),
    XDG_DATA_HOME: sub("xdg/data"),
    XDG_STATE_HOME: sub("xdg/state"),
    XDG_CACHE_HOME: sub("xdg/cache"),
    XDG_RUNTIME_DIR: sub("xdg/runtime"),
  }
  return {
    root,
    work: sub("work"),
    home: env.HOME,
    tmp: env.TMPDIR,
    secrets: sub("secrets"),
    policy: sub("sandbox.json"),
    writable: [sub("work"), ...Object.values(env)],
    env,
  }
}

export async function prepareLayout(layout: SessionLayout) {
  for (const dir of [layout.root, layout.secrets, ...layout.writable]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  }
}

export async function writeSecret(layout: SessionLayout, name: string, value: string) {
  const file = path.join(layout.secrets, name)
  await writeFile(file, value, { mode: 0o600 })
  await chmod(file, 0o600)
  return file
}

function resolveBinary(bin: string) {
  if (bin.includes("/")) return realpathSync(path.resolve(bin))
  for (const dir of (process.env.PATH ?? SYSTEM_PATH).split(":")) {
    const candidate = path.join(dir, bin)
    if (dir && existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate)
  }
  throw new Error(`Cannot find ${bin} on PATH`)
}

const SYSTEM_RULES: SandboxRule[] = [
  { path: "/usr", access: "exec" },
  ...["/bin", "/sbin", "/lib", "/lib64", "/lib32", "/libx32"].map((dir): SandboxRule => ({ path: dir, access: "exec", optional: true })),
  { path: "/etc", access: "read", publicChildren: true },
  { path: "/opt", access: "exec", optional: true, publicChildren: true },
  { path: "/run/systemd/resolve", access: "read", optional: true },
  { path: "/proc", access: "read" },
  { path: "/sys", access: "read", optional: true },
  ...["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx", "/dev/pts"].map((dev): SandboxRule => ({ path: dev, access: "device", optional: true })),
]

const VENV_INIT = [
  'v="$HOME/.venv"',
  'if [ -n "$SEYALI_TOOLBOX" ] && [ ! -x "$v/bin/python" ] && "$SEYALI_TOOLBOX/python/bin/python3" -m venv --system-site-packages --without-pip "$v" >/dev/null 2>&1; then',
  'for n in pip pip3; do printf \'#!/bin/sh\\nexec "%s/bin/python" -m pip "$@"\\n\' "$v" > "$v/bin/$n"; chmod 755 "$v/bin/$n"; done',
  "fi",
  'exec "$@"',
].join("\n")

const CERTIFICATES = ["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"]
const PASSED_THROUGH = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", ...CERTIFICATES]
const certificateRules = () =>
  CERTIFICATES.flatMap((name): SandboxRule[] => {
    const value = process.env[name]?.trim()
    return value && path.isAbsolute(value) ? [{ path: value, access: "read", optional: true }] : []
  })

export function sandboxEnv(layout: SessionLayout, toolbox: ToolboxState) {
  const tools = toolbox.ready ? [path.join(toolbox.path, "python", "bin"), path.join(toolbox.path, "node", "bin"), path.join(toolbox.path, "bin")] : []
  const venv = path.join(layout.home, ".venv")
  const local = path.join(layout.home, ".local")
  return {
    ...Object.fromEntries(PASSED_THROUGH.flatMap((name) => (process.env[name] ? [[name, process.env[name] ?? ""]] : []))),
    ...layout.env,
    PATH: [...(toolbox.ready ? [path.join(venv, "bin")] : []), path.join(local, "bin"), ...tools, SYSTEM_PATH].join(":"),
    LANG: "C.UTF-8",
    SHELL: existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh",
    USER: userInfo().username,
    LOGNAME: userInfo().username,
    NPM_CONFIG_PREFIX: local,
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    SEYALI_SANDBOX: "landlock",
    ...(toolbox.ready ? { SEYALI_TOOLBOX: toolbox.path, VIRTUAL_ENV: venv } : {}),
  }
}

export function sessionPolicy(host: SandboxHost, toolbox: ToolboxState, layout: SessionLayout, argv: readonly string[], env: Record<string, string>, options: SessionOptions = {}): SandboxPolicy {
  const [bin, ...args] = argv
  if (!bin) throw new Error("No command to sandbox")
  const binary = resolveBinary(bin)
  const secrets = Object.values(env).filter((value) => path.dirname(value) === layout.secrets)
  return {
    version: 1,
    rules: [
      ...SYSTEM_RULES,
      ...certificateRules(),
      { path: binary, access: "exec" },
      ...(toolbox.ready ? [{ path: toolbox.path, access: "exec" as const }] : []),
      ...secrets.map((file): SandboxRule => ({ path: file, access: "read" })),
      ...(options.readable ?? []).map((file): SandboxRule => ({ path: file, access: "read" })),
      ...layout.writable.map((dir): SandboxRule => ({ path: dir, access: "write" })),
    ],
    env: { ...sandboxEnv(layout, toolbox), ...env },
    cwd: layout.work,
    command: toolbox.ready ? ["/bin/sh", "-c", VENV_INIT, "seyali-sandbox", binary, ...args] : [binary, ...args],
    limits: { fileSizeBytes: host.fileSizeBytes },
    ...(host.maxAbi ? { maxAbi: host.maxAbi } : {}),
    ...(options.network === "none" ? { network: "none" as const } : {}),
  }
}

export async function sessionCommand(plan: SandboxPlan, layout: SessionLayout, argv: readonly string[], env: Record<string, string>, options: SessionOptions = {}): Promise<SessionCommand> {
  if (plan.kind === "blocked") throw new SandboxUnavailable(plan.reason)
  if (plan.kind === "off") {
    const [bin, ...args] = argv
    if (!bin) throw new Error("No command to run")
    return { command: bin, args, env: { PATH: process.env.PATH ?? SYSTEM_PATH, LANG: "C.UTF-8", ...layout.env, ...env } }
  }
  const policy = sessionPolicy(plan.host, plan.toolbox, layout, argv, env, options)
  await writeFile(layout.policy, JSON.stringify(policy, null, 2), { mode: 0o600 })
  return { command: plan.host.python, args: ["-I", "-S", plan.host.launcher, "--policy", layout.policy], env: { PATH: SYSTEM_PATH, LANG: "C.UTF-8" } }
}

export class SandboxUnavailable extends Error {}
