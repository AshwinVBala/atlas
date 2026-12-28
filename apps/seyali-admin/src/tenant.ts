import type { Db } from "./db.ts"
import type { EgressOptions } from "./egress.ts"
import { ORG_ID } from "./den.ts"
import type { Member } from "./identity.ts"
import { planRules, type Allowance, type PlanName } from "./plans.ts"
import type { Provider } from "./providers.ts"
import type { Settings } from "./settings.ts"

export const ORG_KINDS = ["internal", "customer", "personal"] as const
export type OrgKind = (typeof ORG_KINDS)[number]

export interface Tenant {
  orgId: string
  kind: OrgKind
  plan(): PlanName
  settings(own: Settings): Settings
  lockedSettings(): readonly string[]
  platformProviders(): Provider[]
  egress(): EgressOptions | undefined
  staffLog(action: string, detail: Record<string, unknown>): void
  allowance(): Allowance | null
  extraCredits(month: string): number
  safetyIdentifier(memberId: string): string | undefined
  privacyPaused(): boolean
  privacyHash(value: string): string
  credentialIssued(hash: string, expiresAt: number | null): void
  memberAdded(member: Member): void
  memberRemoved(member: Member): void
}

const tenants = new WeakMap<Db, Tenant>()

export function bindTenant(db: Db, tenant: Tenant) {
  tenants.set(db, tenant)
}

export function tenantOf(db: Db): Tenant | undefined {
  return tenants.get(db)
}

export function orgIdOf(db: Db) {
  return tenants.get(db)?.orgId ?? ORG_ID
}

export function isCustomerOrg(db: Db) {
  const kind = tenants.get(db)?.kind
  return kind === "customer" || kind === "personal"
}

export const CLOUDFLARE_BODY_BYTES = 95_000_000

export function requestBodyCeiling(db: Db) {
  return isCustomerOrg(db) ? CLOUDFLARE_BODY_BYTES : Number.POSITIVE_INFINITY
}

export function outboundAllowed(db: Db) {
  const tenant = tenants.get(db)
  return !tenant || tenant.kind === "internal" || planRules(tenant.plan()).ownProviders
}
