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
import { createMember, findMemberByEmail, issueKey, listMembers } from "./identity.ts"
import { createServices } from "./remote-sessions-api.ts"
import { readSettings } from "./settings.ts"
import { startCloudWorker } from "./worker.ts"
import { startSlackBot } from "./slack.ts"

const SHUTDOWN_GRACE_MS = 2_000

const USAGE = `seyali-admin: Seyali Admin Console and Seyali Guard

  seyali-admin bootstrap --owner you@paraframes.org   create the first owner and print an admin API key
  seyali-admin serve                                   run the console, the admin API, and Seyali Guard

Environment: SEYALI_ADMIN_DB (default ./seyali-admin.db), HOST (default 127.0.0.1), PORT (default 8787)
Cloud worker (optional): SEYALI_WORKER_BIN (the seyali CLI), SEYALI_WORKER_ROOT (a private, writable folder),
  SEYALI_WORKER_CONCURRENCY (default 2), SEYALI_WORKER_CONSOLE_URL (default: the console's public address)
Cloud handoff: SEYALI_HANDOFF_ROOT (default <SEYALI_WORKER_ROOT>/handoff, else seyali-handoff next to the database),
  SEYALI_HANDOFF_CONCURRENCY (default: SEYALI_WORKER_CONCURRENCY)`

export async function main(argv: string[]) {
  const [command, ...rest] = argv
  const db = () => openDb(process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "bootstrap") return bootstrap(db(), rest)
  if (command === "serve") return run(db(), process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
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

async function run(db: Db, dbPath: string) {
  const port = Number(process.env.PORT ?? 8787)
  const hostname = process.env.HOST ?? "127.0.0.1"
  const services = createServices(db, { handoff: handoffOptions(dbPath) })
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
  const worker = cloudWorker(db)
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

function cloudWorker(db: Db) {
  const bin = process.env.SEYALI_WORKER_BIN?.trim()
  const root = process.env.SEYALI_WORKER_ROOT?.trim()
  if (!bin || !root) return null
  const concurrency = Number(process.env.SEYALI_WORKER_CONCURRENCY ?? 2)
  const consoleUrl = process.env.SEYALI_WORKER_CONSOLE_URL?.trim()
  const worker = startCloudWorker(db, {
    bin,
    root,
    concurrency: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 2,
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
