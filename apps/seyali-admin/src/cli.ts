import { warmCatalog } from "./providers.ts"
import { serve } from "@hono/node-server"
import path from "node:path"
import { parseArgs } from "node:util"
import { createApp } from "./app.ts"
import { tickAutomations } from "./automations.ts"
import { applyRetention } from "./compliance.ts"
import { openDb, type Db } from "./db.ts"
import { audit, flushSiem } from "./events.ts"
import type { HandoffOptions } from "./handoff.ts"
import { BUILTIN_SKILLS, BuiltinName, installBuiltinSkill } from "./builtin-skills.ts"
import { CYBER_USAGE, cyberCommand } from "./cyber-cli.ts"
import { createMember, findMemberByEmail, issueKey, listMembers } from "./identity.ts"
import { createServices } from "./remote-sessions-api.ts"
import { createSandbox, DEFAULT_FILE_SIZE_BYTES, defaultPython, defaultToolbox, hostLauncherProblem, probeSandbox, toolboxScanners, toolboxState, type Sandbox, type SandboxHost } from "./sandbox.ts"
import { cgroupPlan, DEFAULT_LIMITS, DEFAULT_PORTS, enforcement, findSystemdRun, sweepCgroups, type PortPlan, type SandboxLimits } from "./sandbox-cgroup.ts"
import { launcherProblem, toolboxLauncher } from "./sandbox-launcher.ts"
import { prepareToolbox } from "./sandbox-toolbox.ts"
import { catalog } from "./providers.ts"
import { defaultScanRoot } from "./security-scans.ts"
import { readSettings } from "./settings.ts"
import { startCloudWorker } from "./worker.ts"
import { startSlackBot } from "./slack.ts"

const SHUTDOWN_GRACE_MS = 2_000

const USAGE = `seyali-admin: Seyali Admin Console and Seyali Guard

  seyali-admin bootstrap --owner you@paraframes.org   create the first owner and print an admin API key
  seyali-admin serve                                   run the console, the admin API, and Seyali Guard
  seyali-admin sandbox status                          show whether this host can sandbox cloud sessions
  seyali-admin sandbox prepare [--hook script]...      download the toolbox cloud sessions use (Python, pytest, uv, Node.js)
  seyali-admin library add-builtin <name> --models id[,id] [--everyone] [--owner email]
                                                       add or update a ready-made skill in the Library (${BUILTIN_SKILLS.join(", ")})
${CYBER_USAGE}

Environment: SEYALI_ADMIN_DB (default ./seyali-admin.db), HOST (default 127.0.0.1), PORT (default 8787)
Cloud worker (optional): SEYALI_WORKER_BIN (the seyali CLI), SEYALI_WORKER_ROOT (a private, writable folder),
  SEYALI_WORKER_CONCURRENCY (default 2), SEYALI_WORKER_CONSOLE_URL (default: the console's public address)
Cloud handoff: SEYALI_HANDOFF_ROOT (default <SEYALI_WORKER_ROOT>/handoff, else seyali-handoff next to the database),
  SEYALI_HANDOFF_CONCURRENCY (default: SEYALI_WORKER_CONCURRENCY)
Cloud sandbox: SEYALI_SANDBOX_TOOLBOX (default seyali-toolbox next to the database), SEYALI_SANDBOX_PYTHON (Python for prepare, default /usr/bin/python3),
  SEYALI_SANDBOX_FILE_SIZE_GB (largest file a sandboxed command may write, default 16), SEYALI_SANDBOX_MEMORY_GB (default 4),
  SEYALI_SANDBOX_CPU_PERCENT (default 200), SEYALI_SANDBOX_TASKS (default 512), SEYALI_SANDBOX_IO_WEIGHT (default 50),
  SEYALI_SANDBOX_DISK_GB (default 20), SEYALI_SANDBOX_DISK_FILES (default 1000000), SEYALI_SANDBOX_PORT_BASE (default 20000),
  SEYALI_SANDBOX_CGROUP_PARENT (a cgroup v2 folder for runs when there is no systemd user manager)`

export async function main(argv: string[]) {
  const [command, ...rest] = argv
  const db = () => openDb(process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "bootstrap") return bootstrap(db(), rest)
  if (command === "serve") return run(db(), process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "sandbox") return sandboxCommand(rest, process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "library") return libraryCommand(db(), rest)
  if (command === "cyber") return cyberCommand(db(), rest)
  console.log(USAGE)
  return command === undefined || command === "help" || command === "--help" ? 0 : 1
}

function bootstrap(db: Db, argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { owner: { type: "string" } } })
  if (!values.owner) {
    console.error("Pass --owner with the first owner's email address")
    return 1
  }
  if (listMembers(db).some((member) => member.role === "owner")) {
    console.error("This organization already has an owner. Issue more admin keys from the console.")
    return 1
  }
  const owner = findMemberByEmail(db, values.owner) ?? createMember(db, { email: values.owner, role: "owner" }, [])
  const { secret } = issueKey(db, { memberId: owner.id, kind: "admin", name: "bootstrap", lifetimeMs: 7 * 86_400_000 })
  audit(db, { actor: "system", action: "organization.bootstrapped", target: owner.email })
  console.log(`Owner: ${owner.email}\nAdmin API key (shown once, expires in 7 days):\n${secret}`)
  return 0
}

async function libraryCommand(db: Db, argv: string[]) {
  const [action, ...rest] = argv
  if (action !== "add-builtin") {
    console.error(`Use seyali-admin library add-builtin <name> --models id[,id] [--everyone] [--owner email]. Ready-made skills: ${BUILTIN_SKILLS.join(", ")}`)
    return 1
  }
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { everyone: { type: "boolean" }, owner: { type: "string" }, models: { type: "string" } } })
  const name = BuiltinName.safeParse(positionals[0])
  if (!name.success) {
    console.error(`Name a ready-made skill: ${BUILTIN_SKILLS.join(", ")}`)
    return 1
  }
  const owner = values.owner ? findMemberByEmail(db, values.owner) : listMembers(db).find((member) => member.role === "owner")
  if (!owner) {
    console.error(values.owner ? `No member ${values.owner}` : "This organization has no owner yet. Run seyali-admin bootstrap first.")
    return 1
  }
  const models = values.models?.split(",").map((model) => model.trim()).filter(Boolean)
  try {
    const offered = models ? new Set((await catalog(db, fetch)).entries.map((entry) => entry.id)) : new Set<string>()
    const result = installBuiltinSkill(db, owner, name.data, { orgWide: values.everyone === true, ...(models ? { models, offered } : {}) })
    const { plugin, outcome } = result
    if (outcome !== "unchanged") audit(db, { actor: owner.email, action: outcome === "added" ? "library.builtin_added" : "library.builtin_updated", target: plugin.name, detail: { pluginId: plugin.id, builtin: name.data, models: result.models, via: "cli" } })
    const audience = plugin.org_wide ? "shared with everyone" : "private to its owner until shared from the Library page"
    process.stdout.write(`${plugin.name} (${plugin.id}): ${outcome}, ${audience}, offered to ${result.models.join(", ") || "every model"}\n`)
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

function envNumber(name: string, fallback: number, scale = 1) {
  const value = Number(process.env[name] ?? Number.NaN)
  return Number.isFinite(value) && value > 0 ? Math.round(value * scale) : fallback
}

function limitsFromEnv(): SandboxLimits {
  const GB = 1024 ** 3
  return {
    memoryBytes: envNumber("SEYALI_SANDBOX_MEMORY_GB", DEFAULT_LIMITS.memoryBytes, GB),
    cpuPercent: envNumber("SEYALI_SANDBOX_CPU_PERCENT", DEFAULT_LIMITS.cpuPercent),
    tasks: envNumber("SEYALI_SANDBOX_TASKS", DEFAULT_LIMITS.tasks),
    ioWeight: Math.min(envNumber("SEYALI_SANDBOX_IO_WEIGHT", DEFAULT_LIMITS.ioWeight), 10_000),
    diskBytes: envNumber("SEYALI_SANDBOX_DISK_GB", DEFAULT_LIMITS.diskBytes, GB),
    diskFiles: envNumber("SEYALI_SANDBOX_DISK_FILES", DEFAULT_LIMITS.diskFiles),
    diskCheckMs: DEFAULT_LIMITS.diskCheckMs,
  }
}

function portsFromEnv(): PortPlan {
  const base = envNumber("SEYALI_SANDBOX_PORT_BASE", DEFAULT_PORTS.base)
  return { ...DEFAULT_PORTS, base: base + DEFAULT_PORTS.size * DEFAULT_PORTS.slots <= 65_536 ? base : DEFAULT_PORTS.base }
}

async function sandboxHost(dbPath: string): Promise<SandboxHost> {
  const toolbox = defaultToolbox(dbPath)
  const launcher = { path: toolboxLauncher(toolbox), digest: null }
  const problem = launcherProblem(launcher, toolboxState(toolbox).manifest?.launcher ?? null)
  const parent = process.env.SEYALI_SANDBOX_CGROUP_PARENT?.trim() || null
  const probe = problem
    ? { ok: false, landlock: false, abi: null, seccomp: false, reason: problem, ptraceScope: null, kernel: "", arch: "", notify: false, version: "", cgroup: null }
    : await probeSandbox(launcher.path, parent)
  const gb = Number(process.env.SEYALI_SANDBOX_FILE_SIZE_GB ?? 16)
  return {
    launcher,
    toolbox,
    probe,
    fileSizeBytes: Number.isFinite(gb) && gb > 0 ? Math.round(gb * 1024 ** 3) : DEFAULT_FILE_SIZE_BYTES,
    cgroup: cgroupPlan(probe.cgroup, { parent, systemdRun: findSystemdRun(), env: process.env }),
    limits: limitsFromEnv(),
    ports: portsFromEnv(),
  }
}

const MB = 1024 ** 2

async function sandboxCommand(argv: string[], dbPath: string) {
  const [action, ...rest] = argv
  if (action === "status") {
    const host = await sandboxHost(dbPath)
    const probe = host.probe
    const toolbox = toolboxState(host.toolbox)
    const problem = hostLauncherProblem(host)
    const ways = enforcement(host.cgroup)
    const usable = probe.ok && !problem && host.cgroup.kind !== "none"
    const lines = [
      `Landlock: ${probe.landlock ? `available, ABI ${probe.abi ?? "unknown"}` : `not usable (${probe.reason ?? "unknown reason"})`}`,
      `Seccomp filter and supervisor: ${probe.seccomp && probe.notify ? "available" : "not usable"}`,
      `Kernel: ${probe.kernel || "unknown"} ${probe.arch}`,
      `Yama ptrace_scope: ${probe.ptraceScope ?? "not present"}${probe.ptraceScope === 0 ? " (set it to 1 or more)" : ""}`,
      `Launcher: ${host.launcher.path}${probe.version ? ` (seyali-sandbox ${probe.version})` : ""}${problem ? `\n  not usable: ${problem}` : ", checksum matches the toolbox manifest"}`,
      host.cgroup.kind === "none"
        ? `Cgroups: none (${host.cgroup.reason})`
        : `Cgroups: ${host.cgroup.kind === "systemd" ? `systemd-run --user scopes in ${host.cgroup.root}` : `folders in ${host.cgroup.root}`}, controllers: ${host.cgroup.controllers.join(" ") || "none"}`,
      "Limits per run:",
      `  memory ${Math.round(host.limits.memoryBytes / MB)} MB: ${ways.memory}`,
      `  tasks ${host.limits.tasks}: ${ways.tasks}`,
      `  CPU ${host.limits.cpuPercent}%: ${ways.cpu}`,
      `  IO weight ${host.limits.ioWeight}: ${ways.io}`,
      `  disk ${Math.round(host.limits.diskBytes / MB)} MB and ${host.limits.diskFiles} files: ${ways.disk}`,
      `  largest file ${Math.round(host.fileSizeBytes / MB)} MB: RLIMIT_FSIZE`,
      `Ports: ${host.ports && (probe.abi ?? 0) >= 4 ? `each run gets ${host.ports.size} of the ports ${host.ports.base} to ${host.ports.base + host.ports.size * host.ports.slots - 1}, may bind only those and ephemeral ports, and cannot connect to other runs' ports` : "not separated (needs Landlock ABI 4)"}`,
      `Toolbox: ${toolbox.path}`,
      toolbox.ready && toolbox.manifest
        ? `  ready: Python ${toolbox.manifest.python.version}, Node.js ${toolbox.manifest.node.version}, uv ${toolbox.manifest.uv.version}, prepared ${new Date(toolbox.manifest.preparedAt).toISOString()}`
        : `  not ready: ${toolbox.reason ?? "unknown"}`,
      `  scanners: ${toolboxScanners(toolbox.path).join(", ") || "none (add them with --hook sandbox/hooks/security-scanners.sh)"}`,
      `Sandbox: ${usable ? "cloud sessions can run sandboxed" : "cloud sessions cannot run sandboxed on this host"}`,
    ]
    process.stdout.write(`${lines.join("\n")}\n`)
    return usable ? 0 : 1
  }
  if (action === "prepare") {
    const { values } = parseArgs({ args: rest, options: { hook: { type: "string", multiple: true } } })
    const toolbox = defaultToolbox(dbPath)
    try {
      const manifest = await prepareToolbox({ toolbox, python: defaultPython(), hooks: values.hook ?? [], log: (line) => process.stdout.write(`${line}\n`) })
      process.stdout.write(`Toolbox ready in ${toolbox}: Python ${manifest.python.version}, Node.js ${manifest.node.version}, uv ${manifest.uv.version}, sandbox launcher ${toolboxLauncher(toolbox)}\n`)
      return 0
    } catch (error) {
      console.error(`The toolbox could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }
  console.error("Use seyali-admin sandbox status or seyali-admin sandbox prepare [--hook script]")
  return 1
}

async function run(db: Db, dbPath: string) {
  const port = Number(process.env.PORT ?? 8787)
  const hostname = process.env.HOST ?? "127.0.0.1"
  const host = await sandboxHost(dbPath)
  const sandbox = createSandbox(db, host)
  sandbox.adopt()
  reportSandbox(sandbox)
  const swept = await sweepCgroups(host.cgroup)
  if (swept.length) console.error(`Cloud sandbox: stopped ${swept.length} run${swept.length === 1 ? "" : "s"} left from an earlier console`)
  const services = createServices(db, { handoff: handoffOptions(dbPath), sandbox, scans: { root: defaultScanRoot(dbPath) } })
  await services.scans.start()
  const app = createApp(db, { services })
  await services.handoff.start()
  const server = serve({ fetch: app.fetch, port, hostname })
  console.log(`Seyali Admin Console on http://${hostname}:${port} (${readSettings(db).orgName})`)
  const warm = () => void warmCatalog(db, fetch).catch((error: unknown) => console.error("Model list refresh failed", error))
  warm()
  const models = setInterval(warm, 45_000)
  const siem = setInterval(() => void flushSiem(db).catch((error: unknown) => console.error("SIEM delivery failed", error)), 30_000)
  const retention = setInterval(() => {
    applyRetention(db)
    void services.handoff.collect().catch((error: unknown) => console.error("Cloud handoff cleanup failed", error))
    void services.scans.sweep().catch((error: unknown) => console.error("Security scan cleanup failed", error))
  }, 60 * 60_000)
  applyRetention(db)
  void services.handoff.collect().catch((error: unknown) => console.error("Cloud handoff cleanup failed", error))
  const scheduler = setInterval(() => {
    try {
      tickAutomations(db)
    } catch (error) {
      console.error("Automation scheduling failed", error)
    }
    void services.handoff.tick().catch((error: unknown) => console.error("Cloud handoff failed", error))
  }, 15_000)
  const worker = cloudWorker(db, sandbox)
  const slack = startSlackBot(db, { onError: (error) => console.error("Slack", error) })
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(models)
      clearInterval(siem)
      clearInterval(retention)
      clearInterval(scheduler)
      slack.stop()
      void Promise.all([worker?.stop(), services.handoff.stop()]).finally(() => {
        server.close(() => resolve())
        if ("closeIdleConnections" in server) server.closeIdleConnections()
        const linger = setTimeout(() => {
          if ("closeAllConnections" in server) server.closeAllConnections()
        }, SHUTDOWN_GRACE_MS)
        linger.unref()
      })
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
  })
  return 0
}

function reportSandbox(sandbox: Sandbox) {
  const status = sandbox.status()
  if (status.state === "on") process.stdout.write(`Cloud sandbox on (Landlock ABI ${status.landlock?.abi ?? "unknown"}${status.toolbox?.ready ? ", toolbox ready" : ", no toolbox"})\n`)
  else if (status.state === "blocked") console.error(`Cloud sandbox is on but unavailable, so cloud runs will fail: ${status.reason ?? "unknown reason"}`)
  else process.stdout.write(`Cloud sandbox off${status.reason ? `: ${status.reason}` : ""}\n`)
  for (const warning of status.warnings) console.error(`Cloud sandbox: ${warning}`)
}

function cloudWorker(db: Db, sandbox: Sandbox) {
  const bin = process.env.SEYALI_WORKER_BIN?.trim()
  const root = process.env.SEYALI_WORKER_ROOT?.trim()
  if (!bin || !root) return null
  const concurrency = Number(process.env.SEYALI_WORKER_CONCURRENCY ?? 2)
  const consoleUrl = process.env.SEYALI_WORKER_CONSOLE_URL?.trim()
  const worker = startCloudWorker(db, {
    bin,
    root,
    concurrency: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 2,
    sandbox,
    ...(consoleUrl ? { consoleUrl } : {}),
    onError: (error) => console.error("Cloud worker", error),
  })
  console.log(`Cloud worker ${worker.workerId} runs Automations with ${bin} in ${root}`)
  return worker
}

function handoffOptions(dbPath: string): HandoffOptions {
  const bin = process.env.SEYALI_WORKER_BIN?.trim() || null
  const workerRoot = process.env.SEYALI_WORKER_ROOT?.trim()
  const root = process.env.SEYALI_HANDOFF_ROOT?.trim() || (workerRoot ? path.join(workerRoot, "handoff") : dbPath === ":memory:" ? null : path.join(path.dirname(path.resolve(dbPath)), "seyali-handoff"))
  const concurrency = Number(process.env.SEYALI_HANDOFF_CONCURRENCY ?? process.env.SEYALI_WORKER_CONCURRENCY ?? 2)
  const consoleUrl = process.env.SEYALI_WORKER_CONSOLE_URL?.trim() || null
  return { root, bin: bin && workerRoot ? bin : null, consoleUrl, concurrency: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 2 }
}
