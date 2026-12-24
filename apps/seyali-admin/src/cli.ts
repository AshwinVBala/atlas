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
import { DOMAINS_USAGE, domainsCommand } from "./domain-cli.ts"
import { createMember, findMemberByEmail, issueKey, listMembers } from "./identity.ts"
import { createServices } from "./remote-sessions-api.ts"
import { createSandbox, DEFAULT_FILE_SIZE_BYTES, defaultPython, defaultToolbox, hostLauncherProblem, probeSandbox, toolboxScanners, toolboxState, type Sandbox, type SandboxHost } from "./sandbox.ts"
import { cgroupPlan, DEFAULT_LIMITS, DEFAULT_PORTS, enforcement, findSystemdRun, sweepCgroups, type PortPlan, type SandboxLimits } from "./sandbox-cgroup.ts"
import { launcherProblem, toolboxLauncher } from "./sandbox-launcher.ts"
import { prepareToolbox } from "./sandbox-toolbox.ts"
import { describePorts, PROTECTED_PORTS_ENV, portProtection, providerSources } from "./sandbox-ports.ts"
import { catalog } from "./providers.ts"
import { defaultScanRoot } from "./security-scans.ts"
import { readSettings } from "./settings.ts"
import { sharedLimiter, startCloudWorker, type WorkerLimiter } from "./worker.ts"
import { createPlatformApp } from "./platform-app.ts"
import { defaultPlatformPath, openPlatformDb } from "./platform.ts"
import { internalDomainGaps, internalDomainsFromEnv } from "./account-api.ts"
import { accountFromEnv, appleFromEnv, ORGS_USAGE, orgsCommand, PLATFORM_USAGE, platformCommand, platformFromEnv } from "./platform-cli.ts"
import type { Services } from "./remote-sessions-api.ts"
import { existsSync, rmSync } from "node:fs"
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
${DOMAINS_USAGE}
${PLATFORM_USAGE}
${ORGS_USAGE}

Environment: SEYALI_ADMIN_DB (default ./seyali-admin.db), HOST (default 127.0.0.1), PORT (default 8787)
Customers: SEYALI_PUBLIC_HOST (unset keeps one organization), SEYALI_INTERNAL_HOST, SEYALI_PLATFORM_DB (default seyali-platform.db next to
  the database), SEYALI_ORGS_DIR (default seyali-orgs next to the database), SEYALI_TRUST_CLOUDFLARE=1 (read CF-Connecting-IP from loopback),
  SEYALI_FIREBASE_PROJECT_ID, SEYALI_FIREBASE_API_KEY, SEYALI_FIREBASE_AUTH_DOMAIN (customer sign-in),
  SEYALI_INTERNAL_DOMAINS (email domains whose verified sign-ins on the public host go on to the internal host, comma-separated),
  SEYALI_APPLE_CLIENT_IDS (Services ID and App ID for Sign in with Apple notifications, comma-separated)
Cloud worker (optional): SEYALI_WORKER_BIN (the seyali CLI), SEYALI_WORKER_ROOT (a private, writable folder),
  SEYALI_WORKER_CONCURRENCY (default 2), SEYALI_WORKER_CONSOLE_URL (default: the console's public address)
Cloud handoff: SEYALI_HANDOFF_ROOT (default <SEYALI_WORKER_ROOT>/handoff, else seyali-handoff next to the database),
  SEYALI_HANDOFF_CONCURRENCY (default: SEYALI_WORKER_CONCURRENCY)
Cloud sandbox: SEYALI_SANDBOX_TOOLBOX (default seyali-toolbox next to the database), SEYALI_SANDBOX_PYTHON (Python for prepare, default /usr/bin/python3),
  SEYALI_SANDBOX_FILE_SIZE_GB (largest file a sandboxed command may write, default 16), SEYALI_SANDBOX_MEMORY_GB (default 4),
  SEYALI_SANDBOX_CPU_PERCENT (default 200), SEYALI_SANDBOX_TASKS (default 512), SEYALI_SANDBOX_IO_WEIGHT (default 50),
  SEYALI_SANDBOX_DISK_GB (default 20), SEYALI_SANDBOX_DISK_FILES (default 1000000), SEYALI_SANDBOX_PORT_BASE (default 20000),
  SEYALI_SANDBOX_CGROUP_PARENT (a cgroup v2 folder for runs when there is no systemd user manager),
  SEYALI_SANDBOX_PROTECTED_PORTS (ports runs may not connect to, such as 5432,9000-9010; model providers on this host are added for you)`

export async function main(argv: string[]) {
  const [command, ...rest] = argv
  const db = () => openDb(process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "bootstrap") return bootstrap(db(), rest)
  if (command === "serve") return run(db(), process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "sandbox") return sandboxCommand(rest, process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "library") return libraryCommand(db(), rest)
  if (command === "cyber") return cyberCommand(db(), rest)
  if (command === "domains") return domainsCommand(db(), rest)
  if (command === "platform") return platformCommand(db(), process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db", rest)
  if (command === "orgs") return orgsCommand(db(), process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db", rest)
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

const consolePort = () => Number(process.env.PORT ?? 8787)

async function sandboxHost(dbPath: string, dbs: () => { internal: Db | null; platform: Db | null }): Promise<SandboxHost> {
  const toolbox = defaultToolbox(dbPath)
  const launcher = { path: toolboxLauncher(toolbox), digest: null }
  const problem = launcherProblem(launcher, toolboxState(toolbox).manifest?.launcher ?? null)
  const parent = process.env.SEYALI_SANDBOX_CGROUP_PARENT?.trim() || null
  const probe = problem
    ? { ok: false, landlock: false, abi: null, seccomp: false, reason: problem, ptraceScope: null, kernel: "", arch: "", notify: false, version: "", cgroup: null }
    : await probeSandbox(launcher.path, parent)
  const gb = Number(process.env.SEYALI_SANDBOX_FILE_SIZE_GB ?? 16)
  const ports = portsFromEnv()
  const providers = () => {
    const { internal, platform } = dbs()
    return internal ? providerSources(internal, platform) : []
  }
  return {
    launcher,
    toolbox,
    probe,
    fileSizeBytes: Number.isFinite(gb) && gb > 0 ? Math.round(gb * 1024 ** 3) : DEFAULT_FILE_SIZE_BYTES,
    cgroup: cgroupPlan(probe.cgroup, { parent, systemdRun: findSystemdRun(), env: process.env }),
    limits: limitsFromEnv(),
    ports,
    protection: portProtection({ config: process.env[PROTECTED_PORTS_ENV], consolePort: consolePort(), plan: ports, providers }),
  }
}

function statusDbs(dbPath: string) {
  const internal = dbPath !== ":memory:" && existsSync(dbPath) ? openDb(dbPath) : null
  const platformPath = process.env.SEYALI_PLATFORM_DB?.trim() || defaultPlatformPath(dbPath)
  const platform = internal && process.env.SEYALI_PUBLIC_HOST?.trim() && existsSync(platformPath) ? openPlatformDb(platformPath) : null
  return { internal, platform }
}

const MB = 1024 ** 2

async function sandboxStatus(host: SandboxHost) {
  const probe = host.probe
  const toolbox = toolboxState(host.toolbox)
  const problem = hostLauncherProblem(host)
  const ways = enforcement(host.cgroup)
  const guarded = await host.protection?.current()
  const configError = host.protection?.configError ?? null
  const usable = probe.ok && !problem && host.cgroup.kind !== "none" && !configError
  const separated = host.ports !== null && (probe.abi ?? 0) >= 4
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
    `Ports: ${host.ports && separated ? `each run gets ${host.ports.size} of the ports ${host.ports.base} to ${host.ports.base + host.ports.size * host.ports.slots - 1}, may bind only those and ephemeral ports, and cannot connect to other runs' ports` : "not separated (needs Landlock ABI 4)"}`,
    `Protected ports: ${configError ?? (guarded?.ports.length ? `runs cannot connect to these ports on any address${separated ? "" : ", once Landlock ABI 4 is available"}` : `none (set ${PROTECTED_PORTS_ENV} to protect other services on this host)`)}`,
    ...describePorts(guarded?.ports ?? []).map((line) => `  ${line}`),
    ...(guarded?.warnings ?? []).map((line) => `  note: ${line}`),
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

async function sandboxCommand(argv: string[], dbPath: string) {
  const [action, ...rest] = argv
  if (action === "status") {
    const dbs = statusDbs(dbPath)
    try {
      return await sandboxStatus(await sandboxHost(dbPath, () => dbs))
    } finally {
      dbs.internal?.close()
      dbs.platform?.close()
    }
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

type Runtime = { orgId: string; db: Db; services: Services }

const orgFolder = (root: string | null, orgId: string) => (root ? path.join(root, "orgs", orgId) : null)

async function run(db: Db, dbPath: string) {
  const port = Number(process.env.PORT ?? 8787)
  const hostname = process.env.HOST ?? "127.0.0.1"
  const dbs: { internal: Db; platform: Db | null } = { internal: db, platform: null }
  const host = await sandboxHost(dbPath, () => dbs)
  const sandbox = createSandbox(db, host)
  sandbox.adopt()
  const swept = await sweepCgroups(host.cgroup)
  if (swept.length) console.error(`Cloud sandbox: stopped ${swept.length} run${swept.length === 1 ? "" : "s"} left from an earlier console`)
  const services = createServices(db, { handoff: handoffOptions(dbPath), sandbox, scans: { root: defaultScanRoot(dbPath) } })
  await services.scans.start()
  const platform = platformFromEnv(db, dbPath)
  dbs.platform = platform?.platformDb ?? null
  await host.protection?.current()
  reportSandbox(sandbox)
  const orgServices = async (orgId: string, orgDb: Db) => {
    const base = handoffOptions(dbPath)
    const created = createServices(orgDb, {
      handoff: { ...base, root: base.root ? path.join(base.root, "orgs", orgId) : null },
      sandbox: createSandbox(orgDb, host),
      scans: { root: orgFolder(defaultScanRoot(dbPath), orgId) },
    })
    await created.scans.start()
    await created.handoff.start()
    return created
  }
  const built = platform
    ? createPlatformApp(platform, { services, internalServices: services, orgServices, trustCloudflare: process.env.SEYALI_TRUST_CLOUDFLARE === "1", account: accountFromEnv(), apple: appleFromEnv() })
    : null
  const app = built ? built.app : createApp(db, { services })
  await services.handoff.start()
  if (platform && built) for (const org of platform.list()) if (org.kind !== "internal" && org.status === "active") await built.runtimeFor(org.id)
  const runtimes = async (): Promise<Runtime[]> => {
    if (!platform || !built) return [{ orgId: "org_seyali", db, services }]
    return (await built.runtimes()).filter((runtime) => platform.row(runtime.orgId)?.status === "active")
  }
  const domainGaps = platform ? internalDomainGaps(db, internalDomainsFromEnv(process.env)) : []
  if (domainGaps.length)
    process.stderr.write(
      `SEYALI_INTERNAL_DOMAINS sends ${domainGaps.map((domain) => `@${domain}`).join(", ")} to ${platform?.internalHost ?? "the internal host"}, but its allowed domains leave them out, so they cannot sign in there. Add them under Security.\n`,
    )
  const server = serve({ fetch: app.fetch, port, hostname })
  process.stdout.write(
    platform
      ? `Seyali Admin Console on http://${hostname}:${port} for ${platform.internalHost} (${readSettings(db).orgName} and the staff area) and ${platform.publicHost} (customers)\n`
      : `Seyali Admin Console on http://${hostname}:${port} (${readSettings(db).orgName})\n`,
  )
  const each = (work: (runtime: Runtime) => unknown, what: string) =>
    void runtimes()
      .then((all) => {
        for (const runtime of all) {
          try {
            const result = work(runtime)
            if (result instanceof Promise) void result.catch((error: unknown) => console.error(what, runtime.orgId, error))
          } catch (error) {
            console.error(what, runtime.orgId, error)
          }
        }
      })
      .catch((error: unknown) => console.error(what, error))
  const warm = () => {
    each((runtime) => warmCatalog(runtime.db, fetch), "Model list refresh failed")
    void host.protection?.current().catch((error: unknown) => console.error("Protected ports refresh failed", error))
  }
  warm()
  const models = setInterval(warm, 45_000)
  const siem = setInterval(() => each((runtime) => flushSiem(runtime.db), "SIEM delivery failed"), 30_000)
  const housekeeping = () => {
    each((runtime) => applyRetention(runtime.db), "Retention failed")
    each((runtime) => runtime.services.handoff.collect(), "Cloud handoff cleanup failed")
    each((runtime) => runtime.services.scans.sweep(), "Security scan cleanup failed")
    if (platform) {
      try {
        platform.purgeDue()
      } catch (error) {
        console.error("Purging deleted organizations failed", error)
      }
    }
  }
  const retention = setInterval(housekeeping, 60 * 60_000)
  housekeeping()
  const workers = new Map<string, NonNullable<ReturnType<typeof cloudWorker>>>()
  const limiter = sharedLimiter(workerConcurrency())
  const scheduler = setInterval(() => {
    each((runtime) => tickAutomations(runtime.db), "Automation scheduling failed")
    each((runtime) => runtime.services.handoff.tick(), "Cloud handoff failed")
    each((runtime) => {
      if (workers.has(runtime.orgId)) return
      const worker = cloudWorker(runtime.db, runtime.services.sandbox, limiter, runtime.orgId)
      if (worker) workers.set(runtime.orgId, worker)
    }, "Cloud worker failed")
  }, 15_000)
  const first = cloudWorker(db, sandbox, limiter, "org_seyali")
  if (first) workers.set("org_seyali", first)
  platform?.onPurge((orgId) => {
    const worker = workers.get(orgId)
    workers.delete(orgId)
    void worker?.stop()
    const base = handoffOptions(dbPath).root
    if (base) rmSync(path.join(base, "orgs", orgId), { recursive: true, force: true })
    const scans = orgFolder(defaultScanRoot(dbPath), orgId)
    if (scans) rmSync(scans, { recursive: true, force: true })
  })
  const slack = startSlackBot(db, { onError: (error) => console.error("Slack", error) })
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(models)
      clearInterval(siem)
      clearInterval(retention)
      clearInterval(scheduler)
      slack.stop()
      void runtimes()
        .then((all) => Promise.all([...[...workers.values()].map((worker) => worker.stop()), ...all.map((runtime) => runtime.services.handoff.stop())]))
        .finally(() => {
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
  platform?.close()
  return 0
}

function reportSandbox(sandbox: Sandbox) {
  const status = sandbox.status()
  if (status.state === "on") process.stdout.write(`Cloud sandbox on (Landlock ABI ${status.landlock?.abi ?? "unknown"}${status.toolbox?.ready ? ", toolbox ready" : ", no toolbox"})\n`)
  else if (status.state === "blocked") console.error(`Cloud sandbox is on but unavailable, so cloud runs will fail: ${status.reason ?? "unknown reason"}`)
  else process.stdout.write(`Cloud sandbox off${status.reason ? `: ${status.reason}` : ""}\n`)
  if (status.state === "on" && status.protectedPorts?.ports.length) process.stdout.write(`Cloud sandbox protected ports: ${describePorts(status.protectedPorts.ports).join("; ")}\n`)
  for (const warning of status.warnings) console.error(`Cloud sandbox: ${warning}`)
}

function workerConcurrency() {
  const concurrency = Number(process.env.SEYALI_WORKER_CONCURRENCY ?? 2)
  return Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 2
}

function cloudWorker(db: Db, sandbox: Sandbox, limiter: WorkerLimiter, orgId: string) {
  const bin = process.env.SEYALI_WORKER_BIN?.trim()
  const root = process.env.SEYALI_WORKER_ROOT?.trim()
  if (!bin || !root) return null
  const consoleUrl = orgId === "org_seyali" ? process.env.SEYALI_WORKER_CONSOLE_URL?.trim() : undefined
  const worker = startCloudWorker(db, {
    bin,
    root: orgId === "org_seyali" ? root : path.join(root, "orgs", orgId),
    concurrency: workerConcurrency(),
    limiter,
    sandbox,
    ...(consoleUrl ? { consoleUrl } : {}),
    onError: (error) => console.error("Cloud worker", orgId, error),
  })
  process.stdout.write(`Cloud worker ${worker.workerId} runs Automations for ${orgId} with ${bin}\n`)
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
