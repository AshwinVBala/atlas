import { serve } from "@hono/node-server"
import { parseArgs } from "node:util"
import { createApp } from "./app.ts"
import { applyRetention } from "./compliance.ts"
import { openDb, type Db } from "./db.ts"
import { audit, flushSiem } from "./events.ts"
import { createMember, findMemberByEmail, issueKey, listMembers } from "./identity.ts"
import { readSettings } from "./settings.ts"

const USAGE = `seyali-admin: Seyali Admin Console and Seyali Guard

  seyali-admin bootstrap --owner you@paraframes.org   create the first owner and print an admin API key
  seyali-admin serve                                   run the console, the admin API, and Seyali Guard

Environment: SEYALI_ADMIN_DB (default ./seyali-admin.db), HOST (default 127.0.0.1), PORT (default 8787)`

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
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(siem)
      clearInterval(retention)
      server.close(() => resolve())
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
  })
  return 0
}
