import { serve } from "@hono/node-server"
import { parseArgs } from "node:util"
import { createApp } from "./app.ts"
import { tickAutomations } from "./automations.ts"
import { applyRetention } from "./compliance.ts"
import { openDb, type Db } from "./db.ts"
import { audit, flushSiem } from "./events.ts"
import { createMember, findMemberByEmail, issueKey, listMembers } from "./identity.ts"
import { readSettings } from "./settings.ts"
import { startCloudWorker } from "./worker.ts"
import { startSlackBot } from "./slack.ts"

const USAGE = `seyali-admin: Seyali Admin Console and Seyali Guard

  seyali-admin bootstrap --owner you@paraframes.org   create the first owner and print an admin API key
  seyali-admin serve                                   run the console, the admin API, and Seyali Guard

Environment: SEYALI_ADMIN_DB (default ./seyali-admin.db), HOST (default 127.0.0.1), PORT (default 8787)
Cloud worker (optional): SEYALI_WORKER_BIN (the seyali CLI), SEYALI_WORKER_ROOT (a private, writable folder),
  SEYALI_WORKER_CONCURRENCY (default 2), SEYALI_WORKER_CONSOLE_URL (default: the console's public address)`

export async function main(argv: string[]) {
  const [command, ...rest] = argv
  const db = () => openDb(process.env.SEYALI_ADMIN_DB ?? "seyali-admin.db")
  if (command === "bootstrap") return bootstrap(db(), rest)
  if (command === "serve") return run(db())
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

async function run(db: Db) {
  const port = Number(process.env.PORT ?? 8787)
  const hostname = process.env.HOST ?? "127.0.0.1"
  const app = createApp(db)
  const server = serve({ fetch: app.fetch, port, hostname })
  console.log(`Seyali Admin Console on http://${hostname}:${port} (${readSettings(db).orgName})`)
  const siem = setInterval(() => void flushSiem(db).catch((error: unknown) => console.error("SIEM delivery failed", error)), 30_000)
  const retention = setInterval(() => applyRetention(db), 60 * 60_000)
  applyRetention(db)
  const scheduler = setInterval(() => {
    try {
      tickAutomations(db)
    } catch (error) {
      console.error("Automation scheduling failed", error)
    }
  }, 15_000)
  const worker = cloudWorker(db)
  const slack = startSlackBot(db, { onError: (error) => console.error("Slack", error) })
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(siem)
      clearInterval(retention)
      clearInterval(scheduler)
      slack.stop()
      void (worker?.stop() ?? Promise.resolve()).finally(() => server.close(() => resolve()))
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
