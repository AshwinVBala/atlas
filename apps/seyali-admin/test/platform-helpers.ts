import { AUP, type TxtResolver } from "../src/cyber-access.ts"
import { openDb, type Db } from "../src/db.ts"
import { assignRole, createGroup, createMember, issueKey, saveRole, setGroupMembers, type Member } from "../src/identity.ts"
import { createPlatformApp, type PlatformAppOptions } from "../src/platform-app.ts"
import type { EgressOptions } from "../src/egress.ts"
import { openPlatform, type Platform } from "../src/platform.ts"
import { createProvider } from "../src/providers.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { updateSettings } from "../src/settings.ts"
import { PLAN_RULES, type PlanName } from "../src/plans.ts"
import { fakeNetwork, UPSTREAM } from "./helpers.ts"

export const INTERNAL_HOST = "admin.internal.example"
export const PUBLIC_HOST = "seyali.example"
export const PLATFORM_UPSTREAM = "http://platform-models.test/v1"
export const PUBLIC_ADDRESS = "203.0.113.10"
export const CONSOLE_PORT = 8787
export const PLATFORM_MODELS = ["qwen3-coder-30b", "seyali-cyber", "seyali-lite-1", "openai/gpt-6-luna", "openai/gpt-6.2-sol"]

export function get(value: unknown, ...keys: (string | number)[]): unknown {
  let current = value
  for (const key of keys) {
    if (typeof key === "number") current = Array.isArray(current) ? current[key] : undefined
    else current = typeof current === "object" && current !== null && !Array.isArray(current) ? Object.entries(current).find(([name]) => name === key)?.[1] : undefined
  }
  return current
}

export function items(value: unknown, ...keys: (string | number)[]): unknown[] {
  const found = get(value, ...keys)
  return Array.isArray(found) ? found : []
}

function parsed(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return {}
  }
}

export type Credentials = { admin: string; personal: string; session: string; scim: string }

export function applicationForm(domain: string, people: string[]) {
  return {
    companyName: `Company at ${domain}`,
    website: `https://www.${domain}`,
    companyCountry: "GB",
    applicantCountry: "US",
    securityLead: { name: "Lead Person", role: "Head of Security", email: `lead@${domain}` },
    useCase: "Find and fix weaknesses in our own payment services before each release, with code review and scans.",
    systems: `payments.${domain} and the payments monorepo`,
    systemsAuthorized: true,
    people,
    models: ["seyali-cyber"],
    aupVersion: AUP.version,
    aupAccepted: true,
  }
}

export function credentialsFor(db: Db, member: Member): Credentials {
  return {
    admin: issueKey(db, { memberId: member.id, kind: "admin", name: "test admin" }).secret,
    personal: issueKey(db, { memberId: member.id, kind: "personal", name: "test cli" }).secret,
    session: issueKey(db, { memberId: member.id, kind: "session", name: "console" }).secret,
    scim: issueKey(db, { memberId: member.id, kind: "scim", name: "test scim" }).secret,
  }
}

export function platformSetup(options: { internalDb?: Db; internalPath?: string; platformPath?: string; orgsDir?: string | null; now?: () => number; extra?: Partial<PlatformAppOptions> } = {}) {
  const internalDb = options.internalDb ?? openDb(":memory:")
  const fresh = options.internalDb === undefined
  const owner = fresh ? createMember(internalDb, { email: "owner@paraframes.example", role: "owner" }, []) : undefined
  if (fresh) {
    updateSettings(internalDb, { domains: ["paraframes.example"], vettedAccess: { restrictedModels: ["seyali-cyber"] } })
    createProvider(internalDb, { name: "Internal upstream", kind: "openai", baseURL: UPSTREAM, apiKey: "internal-upstream-secret" })
  }
  const network = fakeNetwork()
  network.handlers.push((url, _init, body) => {
    if (url === `${PLATFORM_UPSTREAM}/models`) return Response.json({ object: "list", data: PLATFORM_MODELS.map((id) => ({ id, object: "model" })) })
    if (url === `${PLATFORM_UPSTREAM}/chat/completions`) {
      const model = typeof body === "object" && body !== null && "model" in body ? String(body.model) : ""
      return Response.json({ id: "p1", model, choices: [{ index: 0, message: { role: "assistant", content: `platform reply from ${model}` } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
    }
    return undefined
  })
  const names = new Map<string, string[][]>()
  const lookups: string[] = []
  const pinned: { host: string; address: string; redirect: RequestInit["redirect"] }[] = []
  const egress: Partial<EgressOptions> = {
    resolve: async (hostname) => {
      lookups.push(hostname)
      const queued = names.get(hostname)
      const answer = queued && queued.length > 1 ? queued.shift() : queued?.[0]
      return answer ?? [PUBLIC_ADDRESS]
    },
    transport: (url, init, address) => {
      pinned.push({ host: url.hostname, address, redirect: init.redirect })
      return network.fetcher(url.toString(), init)
    },
    ownAddresses: () => ["127.0.0.1", "::1", "203.0.113.200"],
  }
  const platform = openPlatform({
    internalDb,
    internalPath: options.internalPath ?? ":memory:",
    ...(options.platformPath ? { platformPath: options.platformPath } : {}),
    orgsDir: options.orgsDir ?? null,
    publicHost: PUBLIC_HOST,
    internalHost: INTERNAL_HOST,
    log: () => undefined,
    consolePort: CONSOLE_PORT,
    egress,
    ...(options.now ? { now: options.now } : {}),
  })
  createProvider(platform.platformDb, {
    name: "ParaFrames models",
    kind: "openai",
    baseURL: PLATFORM_UPSTREAM,
    apiKey: "platform-upstream-secret",
    retention: { kind: "none" },
    credits: Object.fromEntries(PLATFORM_MODELS.map((id) => [id, { input: 1, output: 2 }])),
  })
  const dns = new Map<string, string[][]>()
  const resolveTxt: TxtResolver = async (name) => {
    const found = dns.get(name)
    if (!found) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" })
    return found
  }
  const internalServices = createServices(internalDb)
  const built = createPlatformApp(platform, { fetcher: network.fetcher, resolveTxt, internalServices, ...options.extra })
  const env = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } })

  const request = async (host: string, method: string, path: string, init: { bearer?: string; cookie?: string; body?: unknown; ip?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...init.headers }
    if (init.bearer) headers.authorization = `Bearer ${init.bearer}`
    if (init.cookie) headers.cookie = `seyali_session=${init.cookie}`
    if (init.cookie && method !== "GET") headers["x-seyali-csrf"] = "1"
    return built.app.request(`http://${host}${path}`, { method, headers, body: init.body === undefined || method === "GET" || method === "HEAD" ? undefined : JSON.stringify(init.body) }, env(init.ip ?? "10.0.0.1"))
  }
  const json = async (response: Response) => {
    const text = await response.text()
    return { status: response.status, body: parsed(text), text }
  }
  const publicCall = async (method: string, path: string, init: Parameters<typeof request>[3] = {}) => json(await request(PUBLIC_HOST, method, path, init))
  const internalCall = async (method: string, path: string, init: Parameters<typeof request>[3] = {}) => json(await request(INTERNAL_HOST, method, path, init))

  const staffKey = owner ? issueKey(internalDb, { memberId: owner.id, kind: "admin", name: "staff" }).secret : ""
  const makeStaff = (member: Member, actor: Member, permission: "platform.manage" | "cyber.review" = "platform.manage") => {
    const role = saveRole(internalDb, { name: permission === "platform.manage" ? "Platform staff" : "Staff reviewer", permissions: [permission] }, actor)
    assignRole(internalDb, role, "member", member.id, actor)
  }
  if (owner) makeStaff(owner, owner)

  const customer = (label: string, plan: PlanName = "team") => {
    const domain = `${label}.example`
    const { org, db, owner: orgOwner } = platform.createOrganization({ name: `Org ${label}`, kind: PLAN_RULES[plan].audience === "personal" ? "personal" : "customer", plan, owner: { email: `owner@${domain}` }, actor: "test" })
    const credentials = credentialsFor(db, orgOwner)
    const colleague = createMember(db, { email: `colleague@${domain}`, name: `Colleague ${label}` }, [])
    const colleagueKey = issueKey(db, { memberId: colleague.id, kind: "personal", name: "cli" }).secret
    const group = createGroup(db, { name: `Group ${label}` })
    setGroupMembers(db, group.id, [colleague.id])
    return { org, db, owner: orgOwner, colleague, colleagueKey, group, credentials, domain }
  }

  return { internalDb, platform, network, names, lookups, pinned, dns, app: built.app, built, request, publicCall, internalCall, owner, staffKey, makeStaff, customer, env }
}

export type PlatformSetup = ReturnType<typeof platformSetup>
export type CustomerSetup = ReturnType<PlatformSetup["customer"]>

export function closePlatform(platform: Platform) {
  platform.close()
}

export function dump(db: Db): Record<string, Record<string, unknown>[]> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  const out: Record<string, Record<string, unknown>[]> = {}
  for (const table of tables) {
    const name = String(table.name)
    out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map((row) => ({ ...row }))
  }
  return out
}

