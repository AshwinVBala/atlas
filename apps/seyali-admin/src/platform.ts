import { createHmac, randomBytes } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { z } from "zod"
import { openDb, runMigrations, transaction, type Db, type Migration } from "./db.ts"
import { labelProviderRetention } from "./retention-migrations.ts"
import { ORG_ID } from "./den.ts"
import { defaultEgress, type EgressOptions } from "./egress.ts"
import { audit } from "./events.ts"
import { createMember, getMember, listMembers, removeMember, revokeEveryKey, signOutEverywhere, type Member } from "./identity.ts"
import { newId } from "./ids.ts"
import { many, one, parseJson } from "./json.ts"
import { AllowanceOverrideSchema, effectiveAllowance, PlanName, planRules, SIGN_UP_PLAN, type AllowanceOverride } from "./plans.ts"
import { listProviders } from "./providers.ts"
import { readSettings, updateSettings, type Settings } from "./settings.ts"
import { bindTenant, CLOUDFLARE_BODY_BYTES, ORG_KINDS, type OrgKind, type Tenant } from "./tenant.ts"

export const ORG_STAMP = "organization_id"
export const ORG_COLUMN = "org_id"
const SCHEMA_BOOKKEEPING_TABLES = new Set(["schema_version"])
export const ORG_STATUSES = ["active", "suspended", "deleted"] as const
export const PURGE_AFTER_MS = 30 * 86_400_000
export const DEFAULT_CONSOLE_PORT = 8787

export const OrganizationRow = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(ORG_KINDS),
  plan: PlanName,
  status: z.enum(ORG_STATUSES),
  status_reason: z.string().nullable(),
  created_at: z.number(),
  deleted_at: z.number().nullable(),
  purge_after: z.number().nullable(),
  purged_at: z.number().nullable(),
})
export type Organization = z.infer<typeof OrganizationRow>

export const UserRow = z.object({
  id: z.string(),
  email: z.string(),
  email_verified_at: z.number().nullable(),
  firebase_uid: z.string().nullable(),
  apple_sub: z.string().nullable(),
  apple_mail: z.enum(["enabled", "disabled"]).nullable(),
  apple_mail_at: z.number().nullable(),
  created_at: z.number(),
  deleted_at: z.number().nullable(),
  purge_after: z.number().nullable(),
})
export type User = z.infer<typeof UserRow>

export const MembershipRow = z.object({ user_id: z.string(), org_id: z.string(), member_id: z.string(), created_at: z.number() })
export type Membership = z.infer<typeof MembershipRow>

const RouteRow = z.object({ org_id: z.string(), expires_at: z.number().nullable() })
const AccountSessionRow = z.object({ hash: z.string(), user_id: z.string(), auth_time: z.number(), created_at: z.number(), expires_at: z.number() })
const RunnerClaim = z.object({ o: z.string() })
const CountRow = z.object({ n: z.number() })
const NameRow = z.object({ name: z.string() })
const ColumnRow = z.object({ name: z.string(), dflt_value: z.string().nullable() })
const StampRow = z.object({ value: z.string() })
const OverrideRow = z.object({ body: z.string(), updated_by: z.string(), updated_at: z.number() })
export const CreditGrantRow = z.object({ id: z.string(), org_id: z.string(), month: z.string(), credits: z.number(), reason: z.string(), granted_by: z.string(), created_at: z.number() })
export type CreditGrant = z.infer<typeof CreditGrantRow>
const SAFETY_SECRET_KEY = "safety_identifier_secret"
const PRIVACY_PAUSE_KEY = "privacy_layer_paused"
export const PrivacyPauseSchema = z.object({ paused: z.boolean(), reason: z.string(), by: z.string(), at: z.number() })
export type PrivacyPause = z.infer<typeof PrivacyPauseSchema>
const NOT_PAUSED: PrivacyPause = { paused: false, reason: "", by: "", at: 0 }

const PLATFORM_MIGRATIONS: readonly Migration[] = [
  `
  CREATE TABLE organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('internal', 'customer', 'personal')),
    plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'plus', 'pro', 'team', 'enterprise')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
    status_reason TEXT,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    purge_after INTEGER,
    purged_at INTEGER
  );
  CREATE UNIQUE INDEX organizations_one_internal ON organizations (kind) WHERE kind = 'internal';

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email_verified_at INTEGER,
    firebase_uid TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    purge_after INTEGER
  );

  CREATE TABLE memberships (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, org_id),
    UNIQUE (org_id, member_id)
  );

  CREATE TABLE credential_routes (
    hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX credential_routes_org ON credential_routes (org_id);

  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX audit_ts ON audit (ts);

  CREATE TABLE siem_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    event TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE account_sessions (
    hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    auth_time INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX account_sessions_user ON account_sessions (user_id);

  CREATE TABLE rate_limits (
    bucket TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (bucket, window_start)
  );
  `,
  `
  ALTER TABLE users ADD COLUMN apple_sub TEXT;
  ALTER TABLE users ADD COLUMN apple_mail TEXT CHECK (apple_mail IN ('enabled', 'disabled'));
  ALTER TABLE users ADD COLUMN apple_mail_at INTEGER;
  CREATE UNIQUE INDEX users_apple_sub ON users (apple_sub) WHERE apple_sub IS NOT NULL;

  CREATE TABLE apple_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    received_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE org_allowances (
    org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE credit_grants (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    credits REAL NOT NULL CHECK (credits > 0),
    reason TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX credit_grants_org_month ON credit_grants (org_id, month);
  `,
  labelProviderRetention,
]

export class PlatformError extends Error {
  readonly status: 400 | 403 | 404 | 409
  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

export const ALWAYS_LOCKED_SETTINGS = ["sso", "autoJoin", "blockPersonalAccounts", "trustedProxyHops", "mobileApp", "sandbox", "vettedAccess", "slack"] as const
export const OUTBOUND_SETTINGS = ["dlp", "siem", "collaboration"] as const

export function customerSettings(own: Settings, platform: Settings, publicHost: string, outbound: boolean): Settings {
  const base: Settings = {
    ...own,
    sso: { issuer: null, clientId: null, clientSecret: null, publicUrl: `https://${publicHost}` },
    trustedProxyHops: 0,
    mobileApp: platform.mobileApp,
    sandbox: platform.sandbox,
    vettedAccess: { ...platform.vettedAccess, internalGroups: [] },
    slack: { enabled: false, appToken: null, botToken: null },
    modelPrices: { ...own.modelPrices, ...platform.modelPrices },
    handoff: { ...own.handoff, maxFileBytes: Math.min(own.handoff.maxFileBytes, CLOUDFLARE_BODY_BYTES) },
  }
  if (outbound) return base
  return {
    ...base,
    dlp: { ...own.dlp, url: null, secret: null },
    siem: { ...own.siem, url: null, secret: null },
    collaboration: { connectorDomains: [] },
  }
}

function audienceOf(kind: OrgKind) {
  return kind === "personal" ? "personal" : "team"
}

export function planFits(kind: OrgKind, plan: PlanName) {
  const rules = planRules(plan)
  if (rules.audience === audienceOf(kind)) return
  throw new PlatformError(400, kind === "personal" ? `${rules.label} is a plan for teams. A personal workspace is on Free, Plus or Pro.` : `${rules.label} is a plan for one person. A team organization is on Team or Enterprise.`)
}

export interface PlatformConfig {
  internalDb: Db
  internalPath: string
  platformPath?: string
  orgsDir?: string | null
  publicHost: string
  internalHost: string
  now?: () => number
  log?: (line: string) => void
  consolePort?: number
  egress?: Partial<EgressOptions>
}

export function defaultPlatformPath(internalPath: string) {
  return internalPath === ":memory:" ? ":memory:" : path.join(path.dirname(path.resolve(internalPath)), "seyali-platform.db")
}

export function defaultOrgsDir(internalPath: string) {
  return internalPath === ":memory:" ? null : path.join(path.dirname(path.resolve(internalPath)), "seyali-orgs")
}

function quoted(value: string) {
  return `'${value.replace(/'/g, "''")}'`
}

export function backupBeforeTenancy(db: Db, dbPath: string, at: number) {
  if (dbPath === ":memory:") return null
  const stamp = new Date(at).toISOString().replace(/[:.]/g, "-")
  const target = `${path.resolve(dbPath)}.pre-tenancy-${stamp}.bak`
  db.exec(`VACUUM INTO ${quoted(target)}`)
  return target
}

export function orgScopedTables(db: Db) {
  return many(NameRow, db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
    .map((table) => table.name)
    .filter((name) => !SCHEMA_BOOKKEEPING_TABLES.has(name))
}

function orgColumnOf(db: Db, table: string) {
  return many(ColumnRow, db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all()).find((column) => column.name === ORG_COLUMN)
}

export function unstampedTables(db: Db) {
  return orgScopedTables(db).filter((table) => !orgColumnOf(db, table))
}

export function stampOrgColumns(db: Db, orgId: string) {
  const expected = quoted(orgId)
  const foreign = orgScopedTables(db).filter((table) => {
    const column = orgColumnOf(db, table)
    return column !== undefined && column.dflt_value !== expected
  })
  if (foreign.length) throw new PlatformError(409, `The ${ORG_COLUMN} column of ${foreign.join(", ")} names another organization than ${orgId}. Refusing to serve it.`)
  const missing = unstampedTables(db)
  if (!missing.length) return []
  transaction(db, () => {
    for (const table of missing)
      db.exec(`ALTER TABLE "${table.replace(/"/g, '""')}" ADD COLUMN ${ORG_COLUMN} TEXT NOT NULL DEFAULT ${expected} CHECK (${ORG_COLUMN} = ${expected})`)
  })
  return missing
}

export function orgStampOf(db: Db) {
  return one(StampRow, db.prepare("SELECT value FROM settings WHERE key = ?").get(ORG_STAMP))?.value
}

export function openPlatform(config: PlatformConfig) {
  const clock = config.now ?? Date.now
  const log = config.log ?? ((line: string) => process.stderr.write(`${line}\n`))
  const platformPath = config.platformPath ?? defaultPlatformPath(config.internalPath)
  const orgsDir = config.orgsDir === undefined ? defaultOrgsDir(config.internalPath) : config.orgsDir
  const platformDb = openPlatformDb(platformPath)
  const internalDb = config.internalDb
  const open = new Map<string, Db>()
  const egress = defaultEgress([config.publicHost, config.internalHost], config.egress)

  const row = (id: string) => one(OrganizationRow, platformDb.prepare("SELECT * FROM organizations WHERE id = ?").get(id))
  const list = () => many(OrganizationRow, platformDb.prepare("SELECT * FROM organizations ORDER BY kind = 'internal' DESC, created_at").all())
  const planOf = (id: string) => row(id)?.plan ?? "free"

  const findUserByEmail = (email: string) => one(UserRow, platformDb.prepare("SELECT * FROM users WHERE email = ?").get(email.trim()))
  const getUser = (id: string) => one(UserRow, platformDb.prepare("SELECT * FROM users WHERE id = ?").get(id))
  const ensureUser = (email: string, verifiedAt: number | null = null): User => {
    const normalized = email.trim().toLowerCase()
    const existing = findUserByEmail(normalized)
    if (existing) {
      if (verifiedAt !== null && existing.email_verified_at === null) platformDb.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").run(verifiedAt, existing.id)
      return findUserByEmail(normalized) ?? existing
    }
    const user: User = { id: newId("usr"), email: normalized, email_verified_at: verifiedAt, firebase_uid: null, apple_sub: null, apple_mail: null, apple_mail_at: null, created_at: clock(), deleted_at: null, purge_after: null }
    platformDb.prepare("INSERT INTO users (id, email, email_verified_at, firebase_uid, created_at) VALUES (?, ?, ?, ?, ?)").run(user.id, user.email, user.email_verified_at, null, user.created_at)
    return user
  }
  const linkMembership = (orgId: string, member: Member) => {
    const user = ensureUser(member.email, member.source === "manual" ? null : member.created_at)
    platformDb.prepare("INSERT OR IGNORE INTO memberships (user_id, org_id, member_id, created_at) VALUES (?, ?, ?, ?)").run(user.id, orgId, member.id, clock())
  }
  const unlinkMembership = (orgId: string, member: Member) => {
    platformDb.prepare("DELETE FROM memberships WHERE org_id = ? AND member_id = ?").run(orgId, member.id)
  }
  const byFirebase = (uid: string) => one(UserRow, platformDb.prepare("SELECT * FROM users WHERE firebase_uid = ?").get(uid))
  const linkFirebase = (userId: string, uid: string, verifiedAt: number) =>
    void platformDb.prepare("UPDATE users SET firebase_uid = ?, email_verified_at = coalesce(email_verified_at, ?) WHERE id = ?").run(uid, verifiedAt, userId)
  const byApple = (sub: string) => one(UserRow, platformDb.prepare("SELECT * FROM users WHERE apple_sub = ?").get(sub))
  const linkApple = (userId: string, sub: string) =>
    void platformDb.prepare("UPDATE users SET apple_sub = ? WHERE id = ? AND apple_sub IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE apple_sub = ?)").run(sub, userId, sub)
  const setAppleMail = (userId: string, state: "enabled" | "disabled", at: number) =>
    platformDb.prepare("UPDATE users SET apple_mail = ?, apple_mail_at = ? WHERE id = ? AND (apple_mail_at IS NULL OR apple_mail_at < ?)").run(state, at, userId, at).changes > 0
  const firstAppleEvent = (id: string, type: string) =>
    platformDb.prepare("INSERT OR IGNORE INTO apple_events (id, type, received_at) VALUES (?, ?, ?)").run(id, type, clock()).changes > 0
  const startAccountSession = (userId: string, hash: string, authTime: number, lifetimeMs: number) =>
    void platformDb.prepare("INSERT INTO account_sessions (hash, user_id, auth_time, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(hash, userId, authTime, clock(), clock() + lifetimeMs)
  const accountSession = (hash: string) => {
    const session = one(AccountSessionRow, platformDb.prepare("SELECT * FROM account_sessions WHERE hash = ?").get(hash))
    if (!session || session.expires_at <= clock()) return undefined
    const user = getUser(session.user_id)
    return user && user.deleted_at === null ? { session, user } : undefined
  }
  const endAccountSession = (hash: string) => void platformDb.prepare("DELETE FROM account_sessions WHERE hash = ?").run(hash)
  const markUserDeleted = (userId: string, actor: string, reason: string) => {
    const at = clock()
    transaction(platformDb, () => {
      platformDb.prepare("UPDATE users SET deleted_at = ?, purge_after = ? WHERE id = ?").run(at, at + PURGE_AFTER_MS, userId)
      platformDb.prepare("DELETE FROM account_sessions WHERE user_id = ?").run(userId)
    })
    audit(platformDb, { actor, action: "user.deleted", target: userId, detail: { reason, purgeAfter: at + PURGE_AFTER_MS } })
  }
  const memberships = (userId: string) => many(MembershipRow, platformDb.prepare("SELECT * FROM memberships WHERE user_id = ? ORDER BY created_at").all(userId))
  const membershipOf = (orgId: string, memberId: string) =>
    one(MembershipRow, platformDb.prepare("SELECT * FROM memberships WHERE org_id = ? AND member_id = ?").get(orgId, memberId))

  const allowanceOverride = (orgId: string): AllowanceOverride | null => {
    const found = one(OverrideRow, platformDb.prepare("SELECT body, updated_by, updated_at FROM org_allowances WHERE org_id = ?").get(orgId))
    return found ? AllowanceOverrideSchema.parse(parseJson(found.body)) : null
  }
  const setAllowanceOverride = (orgId: string, override: AllowanceOverride | null, actor: string) => {
    const org = mustCustomer(orgId)
    const before = allowanceOverride(orgId)
    if (override && Object.keys(override).length)
      platformDb
        .prepare("INSERT INTO org_allowances (org_id, body, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(org_id) DO UPDATE SET body = excluded.body, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
        .run(orgId, JSON.stringify(AllowanceOverrideSchema.parse(override)), actor, clock())
    else platformDb.prepare("DELETE FROM org_allowances WHERE org_id = ?").run(orgId)
    audit(platformDb, { actor, action: "organization.allowance_set", target: orgId, detail: { from: before, to: allowanceOverride(orgId), plan: org.plan } })
    return allowanceOverride(orgId)
  }
  const creditGrants = (orgId: string, month?: string) =>
    many(
      CreditGrantRow,
      month === undefined
        ? platformDb.prepare("SELECT * FROM credit_grants WHERE org_id = ? ORDER BY created_at DESC").all(orgId)
        : platformDb.prepare("SELECT * FROM credit_grants WHERE org_id = ? AND month = ? ORDER BY created_at DESC").all(orgId, month),
    )
  const grantCredits = (orgId: string, input: { credits: number; reason: string; month: string }, actor: string) => {
    mustCustomer(orgId)
    const grant: CreditGrant = { id: newId("crg"), org_id: orgId, month: input.month, credits: input.credits, reason: input.reason, granted_by: actor, created_at: clock() }
    platformDb.prepare("INSERT INTO credit_grants (id, org_id, month, credits, reason, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(grant.id, grant.org_id, grant.month, grant.credits, grant.reason, grant.granted_by, grant.created_at)
    audit(platformDb, { actor, action: "organization.credits_granted", target: orgId, detail: { grantId: grant.id, credits: grant.credits, month: grant.month, reason: grant.reason } })
    return grant
  }
  const safetySecret = () => {
    const existing = one(StampRow, platformDb.prepare("SELECT value FROM settings WHERE key = ?").get(SAFETY_SECRET_KEY))?.value
    if (existing) return existing
    platformDb.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(SAFETY_SECRET_KEY, randomBytes(32).toString("hex"))
    return one(StampRow, platformDb.prepare("SELECT value FROM settings WHERE key = ?").get(SAFETY_SECRET_KEY))?.value ?? ""
  }

  const privacyPause = (): PrivacyPause => {
    const stored = one(StampRow, platformDb.prepare("SELECT value FROM settings WHERE key = ?").get(PRIVACY_PAUSE_KEY))?.value
    return stored ? PrivacyPauseSchema.parse(parseJson(stored)) : NOT_PAUSED
  }
  const setPrivacyPause = (paused: boolean, reason: string, actor: string) => {
    const next: PrivacyPause = { paused, reason, by: actor, at: clock() }
    platformDb.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(PRIVACY_PAUSE_KEY, JSON.stringify(next))
    audit(platformDb, { actor, action: paused ? "platform.privacy_paused" : "platform.privacy_resumed", detail: { reason } })
    return privacyPause()
  }
  const privacyHash = (orgId: string, value: string) => createHmac("sha256", safetySecret()).update(`prompt_cache_key\u0000${orgId}\u0000${value}`).digest("base64url")

  const tenantFor = (org: Organization): Tenant => {
    if (org.kind === "internal")
      return {
        orgId: org.id,
        kind: "internal",
        plan: () => planOf(org.id),
        settings: (own) => own,
        lockedSettings: () => [],
        platformProviders: () => [],
        egress: () => undefined,
        staffLog: () => undefined,
        allowance: () => null,
        extraCredits: () => 0,
        safetyIdentifier: () => undefined,
        privacyPaused: () => privacyPause().paused,
        privacyHash: (value) => privacyHash(org.id, value),
        credentialIssued: () => undefined,
        memberAdded: (member) => linkMembership(org.id, member),
        memberRemoved: (member) => unlinkMembership(org.id, member),
      }
    const outbound = () => planRules(planOf(org.id)).ownProviders
    return {
      orgId: org.id,
      kind: org.kind,
      plan: () => planOf(org.id),
      settings: (own) => customerSettings(own, readSettings(internalDb), config.publicHost, outbound()),
      lockedSettings: () => [...ALWAYS_LOCKED_SETTINGS, ...(outbound() ? [] : OUTBOUND_SETTINGS)],
      platformProviders: () => listProviders(platformDb),
      egress: () => egress,
      staffLog: (action, detail) => audit(platformDb, { actor: "guard", action, target: org.id, detail }),
      allowance: () => effectiveAllowance(planOf(org.id), allowanceOverride(org.id)),
      extraCredits: (month) => creditGrants(org.id, month).reduce((total, grant) => total + grant.credits, 0),
      safetyIdentifier: (memberId) => createHmac("sha256", safetySecret()).update(`${org.id}\u0000${memberId}`).digest("hex"),
      privacyPaused: () => privacyPause().paused,
      privacyHash: (value) => privacyHash(org.id, value),
      credentialIssued: (hash, expiresAt) =>
        void platformDb.prepare("INSERT OR REPLACE INTO credential_routes (hash, org_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(hash, org.id, expiresAt, clock()),
      memberAdded: (member) => linkMembership(org.id, member),
      memberRemoved: (member) => unlinkMembership(org.id, member),
    }
  }

  const orgPath = (id: string) => (orgsDir ? path.join(orgsDir, `${id}.db`) : ":memory:")

  const orgDb = (id: string): Db | undefined => {
    const org = row(id)
    if (!org || org.purged_at !== null) return undefined
    if (org.kind === "internal") return internalDb
    const cached = open.get(id)
    if (cached) return cached
    if (orgsDir) mkdirSync(orgsDir, { recursive: true, mode: 0o700 })
    const db = openDb(orgPath(id))
    const stamp = orgStampOf(db)
    if (stamp !== undefined && stamp !== id) {
      db.close()
      throw new PlatformError(409, `${orgPath(id)} holds organization ${stamp}, not ${id}. Refusing to serve it.`)
    }
    try {
      stampOrgColumns(db, id)
    } catch (error) {
      db.close()
      throw error
    }
    if (stamp === undefined) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(ORG_STAMP, id)
    bindTenant(db, tenantFor(org))
    open.set(id, db)
    return db
  }

  const ensureTenancy = () => {
    const internal = one(OrganizationRow, platformDb.prepare("SELECT * FROM organizations WHERE kind = 'internal'").get())
    const stamp = orgStampOf(internalDb)
    if (stamp !== undefined && stamp !== ORG_ID) throw new PlatformError(409, `${config.internalPath} holds organization ${stamp}, not ${ORG_ID}. Refusing to serve it.`)
    if (!internal || stamp === undefined || unstampedTables(internalDb).length) {
      const at = clock()
      const backup = backupBeforeTenancy(internalDb, config.internalPath, at)
      if (backup) log(`Tenancy migration: copied ${config.internalPath} to ${backup} before migrating`)
      const stamped = stampOrgColumns(internalDb, ORG_ID)
      if (stamp === undefined) internalDb.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(ORG_STAMP, ORG_ID)
      transaction(platformDb, () => {
        if (!internal)
          platformDb
            .prepare("INSERT INTO organizations (id, name, kind, plan, status, created_at) VALUES (?, ?, 'internal', 'enterprise', 'active', ?)")
            .run(ORG_ID, readSettings(internalDb).orgName, at)
        audit(platformDb, { actor: "system", action: "platform.tenancy_migrated", target: ORG_ID, detail: { backup, members: listMembers(internalDb).length, tables: stamped.length } })
      })
    }
    const org = row(ORG_ID)
    if (!org) throw new PlatformError(409, "The internal organization is missing")
    bindTenant(internalDb, tenantFor(org))
    transaction(platformDb, () => {
      const members = listMembers(internalDb)
      for (const member of members) linkMembership(ORG_ID, member)
      const ids = new Set(members.map((member) => member.id))
      for (const membership of many(MembershipRow, platformDb.prepare("SELECT * FROM memberships WHERE org_id = ?").all(ORG_ID)))
        if (!ids.has(membership.member_id)) platformDb.prepare("DELETE FROM memberships WHERE org_id = ? AND member_id = ?").run(ORG_ID, membership.member_id)
    })
  }
  ensureTenancy()

  const createOrganization = (input: { name: string; kind: Exclude<OrgKind, "internal">; plan?: PlanName; owner: { email: string; name?: string }; actor: string }) => {
    const name = input.name.trim()
    if (!name || name.length > 120) throw new PlatformError(400, "An organization needs a name of up to 120 characters")
    const plan = input.plan ?? SIGN_UP_PLAN[audienceOf(input.kind)]
    planFits(input.kind, plan)
    const id = newId("org")
    platformDb.prepare("INSERT INTO organizations (id, name, kind, plan, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)").run(id, name, input.kind, plan, clock())
    const db = orgDb(id)
    if (!db) throw new PlatformError(404, "The organization was not created")
    db.prepare("DELETE FROM role_assignments WHERE role_id IN (SELECT id FROM roles WHERE permissions LIKE '%cyber.review%' OR permissions LIKE '%platform.manage%')").run()
    db.prepare("DELETE FROM roles WHERE permissions LIKE '%cyber.review%' OR permissions LIKE '%platform.manage%'").run()
    updateSettings(db, { orgName: name, autoJoin: false, blockPersonalAccounts: false })
    const owner = createMember(db, { email: input.owner.email, name: input.owner.name ?? "", role: "owner" }, [])
    audit(db, { actor: input.actor, action: "organization.created", target: owner.email, detail: { orgId: id, kind: input.kind, plan } })
    audit(platformDb, { actor: input.actor, action: "organization.created", target: id, detail: { name, kind: input.kind, plan, owner: owner.email } })
    const created = row(id)
    if (!created) throw new PlatformError(404, "The organization was not created")
    return { org: created, db, owner }
  }

  const mustCustomer = (id: string) => {
    const org = row(id)
    if (!org || org.purged_at !== null) throw new PlatformError(404, "No such organization")
    if (org.kind === "internal") throw new PlatformError(400, "The internal organization cannot be suspended, deleted or moved to another plan")
    return org
  }

  const setStatus = (id: string, status: "active" | "suspended", reason: string | null, actor: string) => {
    const org = mustCustomer(id)
    if (org.status === "deleted") throw new PlatformError(409, "This organization is deleted")
    platformDb.prepare("UPDATE organizations SET status = ?, status_reason = ? WHERE id = ?").run(status, status === "suspended" ? reason : null, id)
    audit(platformDb, { actor, action: status === "suspended" ? "organization.suspended" : "organization.resumed", target: id, detail: { reason } })
    return row(id) ?? org
  }

  const setPlan = (id: string, plan: PlanName, actor: string) => {
    const org = mustCustomer(id)
    planFits(org.kind, plan)
    platformDb.prepare("UPDATE organizations SET plan = ? WHERE id = ?").run(plan, id)
    audit(platformDb, { actor, action: "organization.plan_changed", target: id, detail: { from: org.plan, to: plan } })
    return row(id) ?? org
  }

  const softDelete = (id: string, actor: string) => {
    const org = mustCustomer(id)
    if (org.status === "deleted") return org
    const at = clock()
    const db = orgDb(id)
    if (db) for (const member of listMembers(db)) signOutEverywhere(db, member.id)
    transaction(platformDb, () => {
      platformDb.prepare("UPDATE organizations SET status = 'deleted', deleted_at = ?, purge_after = ? WHERE id = ?").run(at, at + PURGE_AFTER_MS, id)
      platformDb.prepare("DELETE FROM credential_routes WHERE org_id = ?").run(id)
    })
    audit(platformDb, { actor, action: "organization.deleted", target: id, detail: { purgeAfter: at + PURGE_AFTER_MS } })
    return row(id) ?? org
  }

  const restore = (id: string, actor: string) => {
    const org = mustCustomer(id)
    if (org.status !== "deleted") return org
    platformDb.prepare("UPDATE organizations SET status = 'active', deleted_at = NULL, purge_after = NULL WHERE id = ?").run(id)
    audit(platformDb, { actor, action: "organization.restored", target: id })
    return row(id) ?? org
  }

  const purgeHooks: ((orgId: string) => void)[] = []
  const purgeDue = (at = clock()) => {
    const due = many(OrganizationRow, platformDb.prepare("SELECT * FROM organizations WHERE status = 'deleted' AND purged_at IS NULL AND purge_after <= ?").all(at))
    for (const org of due) {
      const db = open.get(org.id)
      db?.close()
      open.delete(org.id)
      for (const hook of purgeHooks) hook(org.id)
      if (orgsDir) for (const suffix of ["", "-wal", "-shm"]) rmSync(`${orgPath(org.id)}${suffix}`, { force: true })
      transaction(platformDb, () => {
        platformDb.prepare("DELETE FROM memberships WHERE org_id = ?").run(org.id)
        platformDb.prepare("DELETE FROM credential_routes WHERE org_id = ?").run(org.id)
        platformDb.prepare("UPDATE organizations SET name = '', status_reason = NULL, purged_at = ? WHERE id = ?").run(at, org.id)
      })
      audit(platformDb, { actor: "system", action: "organization.purged", target: org.id })
    }
    const users = many(UserRow, platformDb.prepare("SELECT * FROM users WHERE deleted_at IS NOT NULL AND purge_after <= ?").all(at))
    for (const user of users) {
      platformDb.prepare("DELETE FROM users WHERE id = ?").run(user.id)
      audit(platformDb, { actor: "system", action: "user.purged", target: user.id })
    }
    platformDb.prepare("DELETE FROM credential_routes WHERE expires_at IS NOT NULL AND expires_at < ?").run(at - 86_400_000)
    platformDb.prepare("DELETE FROM rate_limits WHERE window_start < ?").run(at - 86_400_000)
    platformDb.prepare("DELETE FROM apple_events WHERE received_at < ?").run(at - PURGE_AFTER_MS)
    platformDb.prepare("DELETE FROM account_sessions WHERE expires_at < ?").run(at)
    return { organizations: due.length, users: users.length }
  }

  const deleteAccount = (userId: string, input: { actor: string; force: boolean; reason: string }) => {
    const user = getUser(userId)
    if (!user || user.deleted_at !== null) return { deleted: false, organizations: [] }
    type Step = { org: Organization; db: Db; member: Member; action: "delete" | "leave" | "hold" }
    const steps: Step[] = []
    for (const membership of memberships(userId)) {
      const org = row(membership.org_id)
      if (!org || org.kind === "internal" || org.purged_at !== null || org.status === "deleted") continue
      const db = orgDb(org.id)
      const member = db ? getMember(db, membership.member_id) : undefined
      if (!db || !member) continue
      const others = listMembers(db).filter((person) => person.id !== member.id)
      const soleOwner = member.role === "owner" && others.length > 0 && !others.some((person) => person.role === "owner" && person.status === "active")
      if (soleOwner && !input.force)
        throw new PlatformError(409, `You are the only owner of ${org.name}. Make someone else an owner, or delete the organization, first.`)
      steps.push({ org, db, member, action: org.kind === "personal" || others.length === 0 ? "delete" : soleOwner ? "hold" : "leave" })
    }
    for (const step of steps) {
      if (step.action === "delete") {
        softDelete(step.org.id, input.actor)
        continue
      }
      revokeEveryKey(step.db, step.member.id)
      if (step.action === "leave") {
        removeMember(step.db, step.member.id, step.member)
        audit(step.db, { actor: input.actor, action: "member.left", target: step.member.email, detail: { reason: input.reason } })
        continue
      }
      step.db.prepare("UPDATE members SET status = 'suspended' WHERE id = ?").run(step.member.id)
      audit(step.db, { actor: input.actor, action: "member.suspended", target: step.member.email, detail: { reason: input.reason, soleOwner: true } })
      audit(platformDb, { actor: input.actor, action: "account.sole_owner_left", target: step.org.id, detail: { reason: input.reason, user: userId } })
    }
    markUserDeleted(userId, input.actor, input.reason)
    return { deleted: true, organizations: steps.map((step) => ({ id: step.org.id, action: step.action })) }
  }

  const routeOf = (hash: string, secret: string): string | undefined => {
    const route = one(RouteRow, platformDb.prepare("SELECT org_id, expires_at FROM credential_routes WHERE hash = ?").get(hash))
    if (route && (route.expires_at === null || route.expires_at > clock())) return route.org_id
    const [payload, signature, extra] = secret.split(".")
    if (!payload || !signature || extra !== undefined) return undefined
    try {
      const claim = RunnerClaim.safeParse(parseJson(Buffer.from(payload, "base64url").toString("utf8")))
      return claim.success ? claim.data.o : undefined
    } catch {
      return undefined
    }
  }

  const memberCount = (id: string) => {
    const db = orgDb(id)
    return db ? CountRow.parse(db.prepare("SELECT count(*) AS n FROM members").get()).n : 0
  }

  const memberOf = (orgId: string, memberId: string) => {
    const db = orgDb(orgId)
    return db ? getMember(db, memberId) : undefined
  }

  const hit = (bucket: string, limit: number, windowMs: number) => {
    const start = Math.floor(clock() / windowMs) * windowMs
    platformDb
      .prepare("INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1")
      .run(bucket, start)
    const count = one(z.object({ count: z.number() }), platformDb.prepare("SELECT count FROM rate_limits WHERE bucket = ? AND window_start = ?").get(bucket, start))?.count ?? 0
    return count <= limit
  }

  return {
    platformDb,
    internalDb,
    publicHost: config.publicHost,
    internalHost: config.internalHost,
    consolePort: config.consolePort ?? DEFAULT_CONSOLE_PORT,
    orgsDir,
    now: clock,
    row,
    list,
    orgDb,
    memberCount,
    memberOf,
    createOrganization,
    setStatus,
    setPlan,
    softDelete,
    restore,
    purgeDue,
    allowanceOverride,
    setAllowanceOverride,
    creditGrants,
    grantCredits,
    privacy: { state: privacyPause, set: setPrivacyPause },
    onPurge: (hook: (orgId: string) => void) => void purgeHooks.push(hook),
    routeOf,
    users: { findByEmail: findUserByEmail, get: getUser, ensure: ensureUser, memberships, membershipOf, byFirebase, linkFirebase, byApple, linkApple, setAppleMail, markDeleted: markUserDeleted },
    appleEvents: { first: firstAppleEvent },
    deleteAccount,
    accounts: { start: startAccountSession, find: accountSession, end: endAccountSession },
    hit,
    audit: (input: { actor: string; action: string; target?: string; detail?: Record<string, unknown>; ip?: string }) => audit(platformDb, input),
    close() {
      for (const db of open.values()) db.close()
      open.clear()
      platformDb.close()
    },
  }
}

export function openPlatformDb(file: string): Db {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec("PRAGMA foreign_keys = ON")
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL")
  return runMigrations(db, PLATFORM_MIGRATIONS, "platform_schema_version")
}

export type Platform = ReturnType<typeof openPlatform>

export function refusal(org: Organization): { status: 403 | 404; message: string } | undefined {
  if (org.purged_at !== null || org.status === "deleted") return { status: 404, message: "This organization was deleted" }
  if (org.status === "suspended") return { status: 403, message: `This organization is suspended${org.status_reason ? `: ${org.status_reason}` : ""}. Contact ParaFrames support to restore it.` }
  return undefined
}
