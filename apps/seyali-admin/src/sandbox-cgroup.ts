import { existsSync } from "node:fs"
import { readdir, readFile, rmdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"

export const CgroupProbe = z.object({
  mount: z.string().nullable(),
  self: z.string().nullable(),
  userManager: z.string().nullable(),
  controllers: z.array(z.string()),
  parent: z.string().nullable(),
  parentWritable: z.boolean(),
  parentControllers: z.array(z.string()),
})
export type CgroupProbe = z.infer<typeof CgroupProbe>

export type CgroupPlan =
  | { kind: "systemd"; run: string; root: string; controllers: string[]; env: Record<string, string> }
  | { kind: "parent"; root: string; controllers: string[] }
  | { kind: "none"; reason: string; controllers: string[] }

export type SandboxLimits = { memoryBytes: number; cpuPercent: number; tasks: number; ioWeight: number; diskBytes: number; diskFiles: number; diskCheckMs: number }

export type PortPlan = { base: number; size: number; slots: number }
export type PortRange = { from: number; to: number; slot: number; reserved: { from: number; to: number } }

export type Placement = { unit: string; path: string; create: boolean }
export type SessionCgroup = { path: string; owned: boolean }

const GB = 1024 ** 3
export const DEFAULT_LIMITS: SandboxLimits = { memoryBytes: 4 * GB, cpuPercent: 200, tasks: 512, ioWeight: 50, diskBytes: 20 * GB, diskFiles: 1_000_000, diskCheckMs: 5_000 }
export const DEFAULT_PORTS: PortPlan = { base: 20_000, size: 20, slots: 500 }
const SUPERVISOR_MEMORY = 256 * 1024 ** 2
const SUPERVISOR_TASKS = 32
const SUPERVISOR_CPU = 50
const UNIT = /^seyali-sbx-[0-9a-f]+(\.scope)?$/

export const SYSTEMD_RUN_CANDIDATES = ["/usr/bin/systemd-run", "/bin/systemd-run"]

export function findSystemdRun() {
  return SYSTEMD_RUN_CANDIDATES.find((file) => existsSync(file)) ?? null
}

export function cgroupPlan(probe: CgroupProbe | null, options: { parent: string | null; systemdRun: string | null; env: Record<string, string | undefined> }): CgroupPlan {
  const none = (reason: string): CgroupPlan => ({ kind: "none", reason, controllers: [] })
  if (!probe?.mount) return none("The cloud sandbox needs a cgroup v2 file system, and this host has none mounted.")
  if (options.parent) {
    if (probe.parent !== options.parent || !probe.parentWritable) return none(`SEYALI_SANDBOX_CGROUP_PARENT (${options.parent}) is not a cgroup v2 folder the console's user can write.`)
    return { kind: "parent", root: options.parent, controllers: probe.parentControllers }
  }
  const runtime = options.env.XDG_RUNTIME_DIR
  if (probe.userManager && options.systemdRun && runtime) {
    const bus = options.env.DBUS_SESSION_BUS_ADDRESS
    return { kind: "systemd", run: options.systemdRun, root: path.join(probe.mount, probe.userManager, "app.slice"), controllers: probe.controllers, env: { XDG_RUNTIME_DIR: runtime, ...(bus ? { DBUS_SESSION_BUS_ADDRESS: bus } : {}) } }
  }
  return none(
    "The cloud sandbox gives each run its own cgroup. Run the console as a systemd user service (systemd-run --user must work), or set SEYALI_SANDBOX_CGROUP_PARENT to a cgroup v2 folder the console's user can write.",
  )
}

export function placement(plan: CgroupPlan, unit: string): Placement | null {
  if (plan.kind === "systemd") return { unit, path: path.join(plan.root, `${unit}.scope`), create: false }
  if (plan.kind === "parent") return { unit, path: path.join(plan.root, unit), create: true }
  return null
}

export function systemdRunArgs(unit: string, limits: SandboxLimits) {
  return [
    "--user",
    "--scope",
    "--collect",
    "--quiet",
    `--unit=${unit}`,
    "--slice=app.slice",
    "-p",
    "Delegate=yes",
    "-p",
    `MemoryMax=${limits.memoryBytes + SUPERVISOR_MEMORY}`,
    "-p",
    "MemorySwapMax=0",
    "-p",
    `CPUQuota=${limits.cpuPercent + SUPERVISOR_CPU}%`,
    "-p",
    `TasksMax=${limits.tasks + SUPERVISOR_TASKS}`,
    "-p",
    `IOWeight=${limits.ioWeight}`,
  ]
}

export type Enforcement = { memory: string; tasks: string; cpu: string; io: string; disk: string }

export function enforcement(plan: CgroupPlan): Enforcement {
  const has = (name: string) => plan.kind !== "none" && plan.controllers.includes(name)
  return {
    memory: has("memory") ? "cgroup memory.max" : "the supervisor polls the run's memory and stops its largest process, because the memory controller is not delegated",
    tasks: has("pids") ? "cgroup pids.max" : "the supervisor counts the run's threads at each fork, because the pids controller is not delegated",
    cpu: has("cpu") ? "cgroup cpu.max" : "not limited, because the cpu controller is not delegated",
    io: has("io") ? "cgroup io.weight" : "not weighted, because the io controller is not delegated",
    disk: "the supervisor sums the run's folders every few seconds",
  }
}

const taken = new Set<number>()

export function allocatePorts(plan: PortPlan, avoid: readonly { from: number; to: number }[] = []): PortRange | null {
  const start = Math.floor(Math.random() * plan.slots)
  for (let i = 0; i < plan.slots; i++) {
    const slot = (start + i) % plan.slots
    const from = plan.base + slot * plan.size
    const to = from + plan.size - 1
    if (taken.has(slot) || avoid.some((span) => span.from <= to && from <= span.to)) continue
    taken.add(slot)
    return { from, to, slot, reserved: { from: plan.base, to: plan.base + plan.size * plan.slots - 1 } }
  }
  return null
}

export function releasePorts(range: PortRange | null) {
  if (range) taken.delete(range.slot)
}

async function populated(dir: string) {
  try {
    return /^populated 1$/m.test(await readFile(path.join(dir, "cgroup.events"), "utf8"))
  } catch {
    return false
  }
}

export async function killCgroup(cgroup: SessionCgroup, waitMs = 5_000) {
  if (!existsSync(cgroup.path)) return
  await writeFile(path.join(cgroup.path, "cgroup.kill"), "1").catch(() => undefined)
  const deadline = Date.now() + waitMs
  while ((await populated(cgroup.path)) && Date.now() < deadline) await sleep(20)
  for (const sub of ["sandbox", "supervisor"]) await rmdir(path.join(cgroup.path, sub)).catch(() => undefined)
  if (cgroup.owned) await rmdir(cgroup.path).catch(() => undefined)
}

export async function sweepCgroups(plan: CgroupPlan) {
  if (plan.kind === "none") return []
  const names = await readdir(plan.root).catch(() => [])
  const swept = names.filter((name) => UNIT.test(name))
  for (const name of swept) await killCgroup({ path: path.join(plan.root, name), owned: plan.kind === "parent" })
  return swept
}
