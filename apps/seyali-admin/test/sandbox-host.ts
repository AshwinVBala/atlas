import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { probeSandbox, type SandboxHost, type SandboxProbe } from "../src/sandbox.ts"
import { DEFAULT_LIMITS, DEFAULT_PORTS, type CgroupPlan, type SandboxLimits } from "../src/sandbox-cgroup.ts"
import { buildLauncher, sourceSha256, type LauncherRef } from "../src/sandbox-launcher.ts"

const builds = path.join(tmpdir(), `seyali-sandbox-test-${sourceSha256().slice(0, 16)}`)

export const launcher: LauncherRef = await (async () => {
  try {
    return await buildLauncher(builds)
  } catch {
    return { path: path.join(builds, "missing"), digest: null }
  }
})()

function cgroup2Mount() {
  for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const [left, right] = line.split(" - ")
    if (right?.startsWith("cgroup2 ")) return left?.split(" ")[4] ?? null
  }
  return null
}

function findParent() {
  const configured = process.env.SEYALI_SANDBOX_TEST_CGROUP_PARENT?.trim()
  if (configured) return configured
  if (process.platform !== "linux") return null
  const mount = cgroup2Mount()
  const own = readFileSync("/proc/self/cgroup", "utf8")
    .split("\n")
    .find((line) => line.startsWith("0::"))
    ?.slice(3)
  if (!mount || own === undefined) return null
  const dir = path.join(mount, own, `seyali-test-${process.pid}-${randomBytes(3).toString("hex")}`)
  try {
    mkdirSync(dir)
    process.once("exit", () => {
      try {
        rmdirSync(dir)
      } catch {
        return
      }
    })
    return dir
  } catch {
    return null
  }
}

export const cgroupParent = findParent()
export const probe: SandboxProbe = await probeSandbox(launcher.path, cgroupParent)

export const cgroup: CgroupPlan = cgroupParent
  ? { kind: "parent", root: cgroupParent, controllers: probe.cgroup?.parentControllers ?? [] }
  : { kind: "none", reason: "no writable cgroup v2 folder for tests", controllers: [] }

export const skipReason = !existsSync(launcher.path)
  ? "the sandbox launcher could not be built here (gcc missing?)"
  : !probe.ok
    ? `Landlock or the supervisor is not usable here: ${probe.reason ?? "unknown"}`
    : !cgroupParent
      ? "set SEYALI_SANDBOX_TEST_CGROUP_PARENT to a cgroup v2 folder this user can write"
      : false

export function testHost(options: { toolbox: string; fileSizeBytes?: number; maxAbi?: number; limits?: Partial<SandboxLimits> }): SandboxHost {
  return {
    launcher,
    toolbox: options.toolbox,
    probe,
    fileSizeBytes: options.fileSizeBytes ?? 4 * 1024 ** 3,
    ...(options.maxAbi ? { maxAbi: options.maxAbi } : {}),
    cgroup,
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    ports: process.env.TMP_NO_PORTS ? null : DEFAULT_PORTS,
  }
}

export function fakeLauncher(): LauncherRef {
  const dir = path.join(tmpdir(), `seyali-sandbox-fake-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "seyali-sandbox")
  writeFileSync(file, "not a real launcher\n", { mode: 0o755 })
  return { path: file, digest: { sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), source: sourceSha256() } }
}

export function fakeHost(probeResult: SandboxProbe, plan: CgroupPlan = { kind: "parent", root: "/nonexistent-cgroup", controllers: [] }): SandboxHost {
  return { launcher: fakeLauncher(), toolbox: "/nonexistent", probe: probeResult, fileSizeBytes: 1024, cgroup: plan, limits: DEFAULT_LIMITS, ports: DEFAULT_PORTS }
}
