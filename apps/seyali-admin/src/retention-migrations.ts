import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { ORG_ID } from "./den.ts"
import { isRecord, parseJson, record, text } from "./json.ts"
import { migratedRetention } from "./provider-retention.ts"

const ConfigRow = z.object({ id: z.string(), config: z.string() })
const ValueRow = z.object({ value: z.string() })
const PolicyRow = z.object({ scope_id: z.string(), body: z.string() })
const NameRow = z.object({ id: z.string(), name: z.string() })

export const ZDR_MIGRATED_KEY = "zdr_enforcement_migrated"

export function labelProviderRetention(db: DatabaseSync) {
  const rows = z.array(ConfigRow).parse(db.prepare("SELECT id, config FROM providers").all())
  const update = db.prepare("UPDATE providers SET config = ? WHERE id = ?")
  for (const row of rows) {
    const config = record(parseJson(row.config))
    const baseURL = text(config.baseURL) ?? null
    update.run(JSON.stringify({ ...config, retention: migratedRetention(config.kind === "vertex" ? null : baseURL) }), row.id)
  }
}

function settingValue(db: DatabaseSync, key: string) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key)
  return row === undefined ? undefined : ValueRow.parse(row).value
}

function writeAudit(db: DatabaseSync, settings: Record<string, unknown>, action: string, detail: Record<string, unknown>) {
  const ts = Date.now()
  const result = db.prepare("INSERT INTO audit (ts, actor, action, target, detail, ip) VALUES (?, 'system', ?, '', ?, '')").run(ts, action, JSON.stringify(detail))
  const siem = record(settings.siem)
  const include = record(siem.include)
  if (typeof siem.url === "string" && siem.url && include.audit !== false)
    db.prepare("INSERT INTO siem_outbox (ts, event) VALUES (?, ?)").run(ts, JSON.stringify({ kind: "audit", seq: Number(result.lastInsertRowid), ts, actor: "system", action, target: "", detail, ip: "" }))
}

export function grantInternalZdrExceptions(db: DatabaseSync, log: (line: string) => void = (line) => void process.stderr.write(`${line}\n`)) {
  const stamp = settingValue(db, "organization_id")
  if (stamp !== undefined && stamp !== ORG_ID) return
  const raw = settingValue(db, "org")
  const settings = raw === undefined ? {} : record(parseJson(raw))
  const organization = settings.zeroDataRetention === true
  if (organization) db.prepare("UPDATE settings SET value = ? WHERE key = 'org'").run(JSON.stringify({ ...settings, zdrAllowRetainingModels: true }))
  const groupIds: string[] = []
  const policies = z.array(PolicyRow).parse(db.prepare("SELECT scope_id, body FROM policies WHERE kind = 'retention' AND scope_type = 'group'").all())
  const update = db.prepare("UPDATE policies SET body = ? WHERE kind = 'retention' AND scope_type = 'group' AND scope_id = ?")
  for (const policy of policies) {
    const body: unknown = parseJson(policy.body)
    if (!isRecord(body) || body.zeroDataRetention !== true) continue
    update.run(JSON.stringify({ ...body, allowRetainingModels: true }), policy.scope_id)
    groupIds.push(policy.scope_id)
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(ZDR_MIGRATED_KEY, JSON.stringify({ at: Date.now(), organization, groupIds }))
  if (!organization && !groupIds.length) return
  writeAudit(db, settings, "zdr.exception_granted", { via: "migration", organization, groupIds })
  const names = z
    .array(NameRow)
    .parse(db.prepare(`SELECT id, name FROM groups WHERE id IN (${groupIds.map(() => "?").join(", ") || "''"})`).all(...groupIds))
    .map((group) => `${group.name} (${group.id})`)
  const scopes = [...(organization ? ["the whole organization"] : []), ...names]
  log(
    `Zero data retention now limits members to models that keep nothing. To keep today's behaviour, this update allowed models that keep data for: ${scopes.join(", ")}. Owners can remove the exception on each group's settings.`,
  )
}
