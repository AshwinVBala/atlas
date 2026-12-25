import type { Db } from "./db.ts"
import type { Member } from "./identity.ts"
import { effectiveModelAccess, effectiveRetention, type ModelAccess } from "./policy.ts"
import { keepsNothing } from "./provider-retention.ts"
import { creditPrice, isPlatformProvider, type CatalogEntry, type Provider } from "./providers.ts"
import { isCustomerOrg } from "./tenant.ts"

export type GateVerdict = { ok: true; grantId?: string } | { ok: false; code: string; reason: string }
type Standing = ReturnType<typeof effectiveRetention>["modelsKeepNothing"]

export function providerLabel(db: Db, provider: Provider) {
  return isPlatformProvider(db, provider) ? "the model provider" : provider.name
}

export function retentionVerdict(db: Db, entry: CatalogEntry, standing: Standing): GateVerdict {
  if (standing === null || keepsNothing(entry.provider.retention)) return { ok: true }
  const label = providerLabel(db, entry.provider)
  if (standing === "zero_data_retention")
    return { ok: false, code: "zero_retention_required", reason: `${entry.id} isn't available with zero data retention, because ${label} keeps requests. Ask your administrator.` }
  return { ok: false, code: "zero_retention_required", reason: `${entry.id} isn't available, because your organization uses only models that keep no data and ${label} keeps requests. Ask your administrator.` }
}

export function priceVerdict(db: Db, entry: CatalogEntry): GateVerdict {
  if (!isCustomerOrg(db) || !isPlatformProvider(db, entry.provider) || creditPrice(entry) !== null) return { ok: true }
  return { ok: false, code: "model_unavailable", reason: `${entry.id} isn't available yet. Contact support if you need it.` }
}

export function entryVerdict(db: Db, entry: CatalogEntry, standing: Standing): GateVerdict {
  const retention = retentionVerdict(db, entry, standing)
  return retention.ok ? priceVerdict(db, entry) : retention
}

export function usableEntries(db: Db, member: Member, entries: readonly CatalogEntry[], access: ModelAccess = effectiveModelAccess(db, member)) {
  const standing = effectiveRetention(db, member).modelsKeepNothing
  return entries.filter((entry) => access.allowed(entry.id).ok && entryVerdict(db, entry, standing).ok)
}
