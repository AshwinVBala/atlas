import { createHash, randomBytes } from "node:crypto"
import { promises as dns } from "node:dns"
import { readFileSync } from "node:fs"
import { z } from "zod"
import { DAY_MS, grantsFor, IP_KEEP_DAYS, vettedAccess } from "./cyber-grants.ts"
import type { Db } from "./db.ts"
import { transaction } from "./db.ts"
import { audit } from "./events.ts"
import { globMatch } from "./glob.ts"
import { emailDomain, findMemberByEmail, getMember, type Member } from "./identity.ts"
import { now } from "./ids.ts"
import { many, one, parseJson, record } from "./json.ts"
import { CountRow } from "./rows.ts"
import { readSettings, type Settings } from "./settings.ts"

export type TxtResolver = (name: string) => Promise<string[][]>
export const systemResolver: TxtResolver = (name) => dns.resolveTxt(name)

export const STATUSES = ["submitted", "needs_info", "approved", "rejected", "expired", "revoked"] as const
export type ApplicationStatus = (typeof STATUSES)[number]
export const OFAC_SEARCH_URL = "https://sanctionssearch.ofac.treas.gov/"
const DNS_TIMEOUT_MS = 5_000
const BASELINE_DAYS = 7

export class CyberError extends Error {
  readonly status: 400 | 403 | 404 | 409
  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

const dataFile = (name: string) => readFileSync(new URL(`./data/${name}`, import.meta.url), "utf8")

const Place = z.object({ code: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/), name: z.string().min(2) })
const EmbargoFile = z.object({
  reviewNote: z.string().min(20),
  reviewedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  source: z.string().url(),
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)),
  regions: z.array(Place),
})
export const EMBARGO = EmbargoFile.parse(parseJson(dataFile("embargoed-regions.json")))
const COUNTRIES = z.object({ countries: z.array(Place) }).parse(parseJson(dataFile("countries.json"))).countries
export const PLACES = [...COUNTRIES, ...EMBARGO.regions].sort((a, b) => a.name.localeCompare(b.name, "en"))
const PLACE_CODES = new Set(PLACES.map((place) => place.code))

export function isEmbargoed(code: string) {
  return EMBARGO.countries.includes(code) || EMBARGO.regions.some((region) => region.code === code)
}

const AUP_TEXT = dataFile("cyber-aup.md")
export const AUP = {
  version: z.string().min(1).parse(AUP_TEXT.match(/^Version: (.+)$/m)?.[1]?.trim()),
  sha256: createHash("sha256").update(AUP_TEXT).digest("hex"),
  text: AUP_TEXT,
}

export const CHECKLIST = ["companyVerified", "leadVerified", "sanctionsScreened", "useCaseAcceptable"] as const
export type ChecklistItem = (typeof CHECKLIST)[number]
export const CHECKLIST_LABELS: Record<ChecklistItem, string> = {
  companyVerified: "Company verified: the legal name matches a company registry or filing, and the website belongs to it",
  leadVerified: "Security lead verified: the named person holds that role at the company and answers at the work email",
  sanctionsScreened: "Screened against sanctions lists: the company, the security lead and every listed person, on OFAC Sanctions List Search",
  useCaseAcceptable: "Use case acceptable: defensive work on systems the company owns or is authorized to test",
}
const Tick = z.object({ by: z.string(), at: z.number() })
const Checklist = z.partialRecord(z.enum(CHECKLIST), Tick)
type Checklist = z.infer<typeof Checklist>

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const email = z.string().trim().toLowerCase().max(254).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "Not an email address")
const place = z
  .string()
  .trim()
  .toUpperCase()
  .refine((code) => PLACE_CODES.has(code), "Choose a country from the list")

export function websiteDomain(website: string) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(website) ? website : `https://${website}`)
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
    const host = url.hostname.toLowerCase().replace(/^www\./, "")
    return DOMAIN.test(host) ? host : undefined
  } catch {
    return undefined
  }
}

export const ApplicationInput = z.object({
  companyName: z.string().trim().min(2, "Enter the company's legal name").max(200),
  website: z
    .string()
    .trim()
    .max(300)
    .refine((value) => websiteDomain(value) !== undefined, "Enter the company website, such as https://example.com"),
  companyCountry: place,
  applicantCountry: place,
  securityLead: z.object({
    name: z.string().trim().min(2, "Name the security lead").max(120),
    role: z.string().trim().min(2, "Give the security lead's role").max(120),
    email,
  }),
  useCase: z.string().trim().min(40, "Describe the use case in at least 40 characters").max(4_000, "Keep the use case under 4,000 characters"),
  systems: z.string().trim().min(3, "List the systems in scope").max(4_000, "Keep the systems list under 4,000 characters"),
  systemsAuthorized: z.literal(true, { error: "Confirm that the company owns these systems or is authorized to test them" }),
  people: z.array(email).min(1, "List at least one person who needs access").max(50),
  models: z.array(z.string().trim().min(1).max(200)).min(1, "Choose a model").max(20),
  aupVersion: z.string().trim().min(1),
  aupAccepted: z.literal(true, { error: "Accept the acceptable use policy" }),
})
export type ApplicationInput = z.infer<typeof ApplicationInput>

export const RenewInput = z.object({
  aupVersion: z.string().trim().min(1),
  aupAccepted: z.literal(true, { error: "Accept the acceptable use policy" }),
  stillAuthorized: z.literal(true, { error: "Confirm that the company is still authorized to test the systems in scope" }),
  useCaseUnchanged: z.literal(true, { error: "Confirm that the use case has not changed, or apply again" }),
})

const ApplicationRow = z.object({
  id: z.string(),
  applicant_member_id: z.string().nullable(),
  applicant_email: z.string(),
  status: z.enum(STATUSES),
  company_name: z.string(),
  website: z.string(),
  domain: z.string(),
  company_country: z.string(),
  applicant_country: z.string(),
  lead_name: z.string(),
  lead_role: z.string(),
  lead_email: z.string(),
  use_case: z.string(),
  systems: z.string(),
  systems_attested_at: z.number(),
  models: z.string(),
  aup_version: z.string(),
  aup_sha256: z.string(),
  aup_accepted_at: z.number(),
  domain_token: z.string(),
  domain_verified_at: z.number().nullable(),
  domain_checked_at: z.number().nullable(),
  domain_check: z.string().nullable(),
  checklist: z.string(),
  message: z.string().nullable(),
  decided_by: z.string().nullable(),
  decided_at: z.number().nullable(),
  submitted_at: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Application = z.infer<typeof ApplicationRow>

const PersonRow = z.object({ email: z.string(), member_id: z.string().nullable() })
const GrantRow = z.object({
  id: z.string(),
  application_id: z.string(),
  email: z.string(),
  member_id: z.string().nullable(),
  invited: z.number(),
  model: z.string(),
  aup_version: z.string(),
  granted_by: z.string(),
  granted_at: z.number(),
  expires_at: z.number(),
  renewed_at: z.number().nullable(),
  revoked_at: z.number().nullable(),
  revoked_by: z.string().nullable(),
  revoke_reason: z.string().nullable(),
})
export type Grant = z.infer<typeof GrantRow>
const ModelList = z.array(z.string())

type Actor = { member: Member; ip: string }

const log = (db: Db, actor: Actor, action: string, target: string, detail: Record<string, unknown> = {}) =>
  audit(db, { actor: actor.member.email, action, target, detail, ip: actor.ip })

export function getApplication(db: Db, id: string) {
  return one(ApplicationRow, db.prepare("SELECT * FROM cyber_applications WHERE id = ?").get(id))
}

function mustApplication(db: Db, id: string) {
  const application = getApplication(db, id)
  if (!application) throw new CyberError(404, "No such application")
  return application
}

export function peopleOf(db: Db, applicationId: string) {
  return many(PersonRow, db.prepare("SELECT email, member_id FROM cyber_application_people WHERE application_id = ? ORDER BY email").all(applicationId))
}

export function grantsOf(db: Db, applicationId: string) {
  return many(GrantRow, db.prepare("SELECT * FROM cyber_grants WHERE application_id = ? ORDER BY email, model").all(applicationId))
}

function getGrant(db: Db, id: string) {
  return one(GrantRow, db.prepare("SELECT * FROM cyber_grants WHERE id = ?").get(id))
}

const checklistOf = (application: Application): Checklist => Checklist.parse(record(parseJson(application.checklist)))
const modelsOf = (application: Application) => ModelList.parse(parseJson(application.models))
const atDomain = (address: string, domain: string) => {
  const host = emailDomain(address)
  return host === domain || host.endsWith(`.${domain}`)
}

function validate(settings: Settings, input: ApplicationInput) {
  const domain = websiteDomain(input.website)
  if (!domain) throw new CyberError(400, "Enter the company website, such as https://example.com")
  if (input.aupVersion !== AUP.version) throw new CyberError(409, "The acceptable use policy changed. Read the new version and accept it again.")
  const restricted = settings.vettedAccess.restrictedModels
  if (!restricted.length) throw new CyberError(409, "No model needs vetted access yet, so there is nothing to apply for")
  const unknown = input.models.filter((model) => !restricted.includes(model))
  if (unknown.length) throw new CyberError(400, `These models are not offered through vetted access: ${unknown.join(", ")}`)
  if (!atDomain(input.securityLead.email, domain))
    throw new CyberError(400, `The security lead's work email must be at ${domain}, the domain on the company website`)
  const outside = input.people.filter((person) => !atDomain(person, domain))
  if (outside.length) throw new CyberError(400, `Everyone who needs access must have an email at ${domain}. Remove or correct: ${outside.join(", ")}`)
  return { domain, people: [...new Set(input.people)], models: [...new Set(input.models)] }
}

function refuseEmbargoed(db: Db, actor: Actor, input: ApplicationInput) {
  if (!isEmbargoed(input.companyCountry) && !isEmbargoed(input.applicantCountry)) return
  log(db, actor, "cyber.application_refused", "", { reason: "embargoed_location" })
  throw new CyberError(403, "Vetted access is not available for this application. Contact ParaFrames if you think this is a mistake.")
}

function savePeople(db: Db, applicationId: string, people: readonly string[]) {
  db.prepare("DELETE FROM cyber_application_people WHERE application_id = ?").run(applicationId)
  const insert = db.prepare("INSERT INTO cyber_application_people (application_id, email, member_id) VALUES (?, ?, ?)")
  for (const person of people) insert.run(applicationId, person, findMemberByEmail(db, person)?.id ?? null)
}

export function submitApplication(db: Db, actor: Actor, raw: unknown) {
  const input = ApplicationInput.parse(raw)
  refuseEmbargoed(db, actor, input)
  const settings = readSettings(db)
  const valid = validate(settings, input)
  const open = CountRow.parse(
    db.prepare("SELECT count(*) AS n FROM cyber_applications WHERE applicant_member_id = ? AND status IN ('submitted', 'needs_info')").get(actor.member.id),
  ).n
  if (open) throw new CyberError(409, "You already have an application under review. Edit that one instead.")
  const at = now()
  const id = `cya_${randomBytes(12).toString("base64url")}`
  transaction(db, () => {
    db.prepare(
      `INSERT INTO cyber_applications (id, applicant_member_id, applicant_email, status, company_name, website, domain, company_country, applicant_country,
        lead_name, lead_role, lead_email, use_case, systems, systems_attested_at, models, aup_version, aup_sha256, aup_accepted_at, domain_token,
        submitted_at, created_at, updated_at)
       VALUES (?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      actor.member.id,
      actor.member.email,
      input.companyName,
      input.website,
      valid.domain,
      input.companyCountry,
      input.applicantCountry,
      input.securityLead.name,
      input.securityLead.role,
      input.securityLead.email,
      input.useCase,
      input.systems,
      at,
      JSON.stringify(valid.models),
      AUP.version,
      AUP.sha256,
      at,
      randomBytes(18).toString("base64url"),
      at,
      at,
      at,
    )
    savePeople(db, id, valid.people)
  })
  log(db, actor, "cyber.application_submitted", id, { domain: valid.domain, models: valid.models, people: valid.people.length, aupVersion: AUP.version })
  return mustApplication(db, id)
}

export function resubmitApplication(db: Db, actor: Actor, id: string, raw: unknown) {
  const application = mustApplication(db, id)
  if (application.applicant_member_id !== actor.member.id) throw new CyberError(404, "No such application")
  if (application.status !== "submitted" && application.status !== "needs_info") throw new CyberError(409, "Only an application under review can be edited")
  const input = ApplicationInput.parse(raw)
  refuseEmbargoed(db, actor, input)
  const valid = validate(readSettings(db), input)
  const at = now()
  const sameDomain = valid.domain === application.domain
  transaction(db, () => {
    db.prepare(
      `UPDATE cyber_applications SET status = 'submitted', company_name = ?, website = ?, domain = ?, company_country = ?, applicant_country = ?,
        lead_name = ?, lead_role = ?, lead_email = ?, use_case = ?, systems = ?, systems_attested_at = ?, models = ?, aup_version = ?, aup_sha256 = ?,
        aup_accepted_at = ?, domain_token = ?, domain_verified_at = ?, domain_checked_at = ?, domain_check = ?, checklist = '{}', message = NULL,
        submitted_at = ?, updated_at = ? WHERE id = ?`,
    ).run(
      input.companyName,
      input.website,
      valid.domain,
      input.companyCountry,
      input.applicantCountry,
      input.securityLead.name,
      input.securityLead.role,
      input.securityLead.email,
      input.useCase,
      input.systems,
      at,
      JSON.stringify(valid.models),
      AUP.version,
      AUP.sha256,
      at,
      sameDomain ? application.domain_token : randomBytes(18).toString("base64url"),
      sameDomain ? application.domain_verified_at : null,
      sameDomain ? application.domain_checked_at : null,
      sameDomain ? application.domain_check : null,
      at,
      at,
      id,
    )
    savePeople(db, id, valid.people)
  })
  log(db, actor, "cyber.application_resubmitted", id, { domain: valid.domain, models: valid.models, people: valid.people.length, aupVersion: AUP.version })
  return mustApplication(db, id)
}

export const dnsRecord = (application: Pick<Application, "domain" | "domain_token">) => ({
  name: `_seyali-verify.${application.domain}`,
  type: "TXT",
  value: `seyali-verify=${application.domain_token}`,
})

async function lookup(resolver: TxtResolver, name: string): Promise<{ values: string[] } | { failure: string }> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), DNS_TIMEOUT_MS)
  })
  try {
    const records = await Promise.race([resolver(name), timeout])
    return { values: records.map((chunks) => chunks.join("").trim()) }
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : error instanceof Error ? error.message : "unknown"
    if (code === "ENOTFOUND" || code === "ENODATA") return { values: [] }
    return { failure: code }
  } finally {
    clearTimeout(timer)
  }
}

export async function checkDomain(db: Db, actor: Actor, id: string, resolver: TxtResolver, reviewer: boolean) {
  const application = mustApplication(db, id)
  if (!reviewer && application.applicant_member_id !== actor.member.id) throw new CyberError(404, "No such application")
  const record = dnsRecord(application)
  const found = await lookup(resolver, record.name)
  const ok = "values" in found && found.values.includes(record.value)
  const message = ok
    ? `Found ${record.value} at ${record.name}`
    : "failure" in found
      ? `The DNS lookup for ${record.name} failed (${found.failure}). Try again in a few minutes.`
      : found.values.length
        ? `${record.name} has TXT records, but none is ${record.value}`
        : `No TXT record at ${record.name} yet. DNS changes can take up to an hour to appear.`
  const at = now()
  db.prepare("UPDATE cyber_applications SET domain_verified_at = ?, domain_checked_at = ?, domain_check = ?, updated_at = ? WHERE id = ?").run(
    ok ? (application.domain_verified_at ?? at) : null,
    at,
    message,
    at,
    id,
  )
  log(db, actor, "cyber.domain_checked", id, { domain: application.domain, verified: ok })
  return { verified: ok, message, record }
}

export function automaticChecks(application: Application, people: readonly { email: string }[]) {
  return [
    {
      id: "domain",
      ok: application.domain_verified_at !== null,
      label: `Domain ownership of ${application.domain}`,
      detail: application.domain_check ?? "Not checked yet",
    },
    {
      id: "email_domain",
      ok: atDomain(application.lead_email, application.domain) && people.every((person) => atDomain(person.email, application.domain)),
      label: "Work emails match the domain",
      detail: `Security lead and every listed person use @${application.domain}`,
    },
    {
      id: "embargo",
      ok: !isEmbargoed(application.company_country) && !isEmbargoed(application.applicant_country),
      label: "Not in a place under comprehensive US sanctions",
      detail: `Company: ${placeName(application.company_country)}. Applicant: ${placeName(application.applicant_country)}. List reviewed ${EMBARGO.reviewedOn}.`,
    },
  ]
}

export const placeName = (code: string) => PLACES.find((entry) => entry.code === code)?.name ?? code

function mustReviewable(application: Application, actor: Actor, people: readonly { email: string }[]) {
  if (application.applicant_member_id === actor.member.id || people.some((person) => person.email.toLowerCase() === actor.member.email.toLowerCase()))
    throw new CyberError(403, "You can't review an application you submitted or are named in. Ask another cyber reviewer.")
}

export function setChecklist(db: Db, actor: Actor, id: string, item: ChecklistItem, checked: boolean) {
  const application = mustApplication(db, id)
  mustReviewable(application, actor, peopleOf(db, id))
  if (application.status !== "submitted" && application.status !== "needs_info") throw new CyberError(409, "The checklist is closed once a decision is made")
  const checklist = checklistOf(application)
  const next: Checklist = { ...checklist }
  if (checked) next[item] = { by: actor.member.email, at: now() }
  else delete next[item]
  db.prepare("UPDATE cyber_applications SET checklist = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), now(), id)
  log(db, actor, "cyber.checklist_updated", id, { item, checked })
  return next
}

export const ApproveInput = z.object({
  people: z.array(email).min(1, "Choose at least one person to grant access").optional(),
  models: z.array(z.string().trim().min(1)).min(1).optional(),
})

export function approveApplication(db: Db, actor: Actor, id: string, raw: unknown) {
  const input = ApproveInput.parse(raw)
  const application = mustApplication(db, id)
  const people = peopleOf(db, id)
  mustReviewable(application, actor, people)
  if (application.status !== "submitted") throw new CyberError(409, application.status === "needs_info" ? "Wait for the applicant to answer and resubmit" : "This application was already decided")
  const checklist = checklistOf(application)
  const missing = CHECKLIST.filter((item) => !checklist[item])
  if (missing.length) throw new CyberError(409, `Complete the checklist first: ${missing.map((item) => CHECKLIST_LABELS[item].split(":")[0]).join(", ")}`)
  if (application.domain_verified_at === null) throw new CyberError(409, `Verify the DNS record for ${application.domain} first`)
  if (isEmbargoed(application.company_country) || isEmbargoed(application.applicant_country))
    throw new CyberError(409, "This application names a place now under comprehensive US sanctions, so it can't be approved")
  const listed = new Set(people.map((person) => person.email.toLowerCase()))
  const chosen = input.people ?? [...listed]
  const strangers = chosen.filter((person) => !listed.has(person))
  if (strangers.length) throw new CyberError(400, `These people are not on the application: ${strangers.join(", ")}`)
  const requested = modelsOf(application)
  const models = input.models ?? requested
  const extra = models.filter((model) => !requested.includes(model))
  if (extra.length) throw new CyberError(400, `The application did not ask for: ${extra.join(", ")}`)
  const settings = readSettings(db)
  const at = now()
  const expires = at + settings.vettedAccess.grantDays * DAY_MS
  const created: { id: string; email: string; model: string }[] = []
  transaction(db, () => {
    const insert = db.prepare(
      `INSERT INTO cyber_grants (id, application_id, email, member_id, invited, model, aup_version, granted_by, granted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const person of [...new Set(chosen)]) {
      const member = findMemberByEmail(db, person)
      for (const model of [...new Set(models)]) {
        const grantId = `cyg_${randomBytes(12).toString("base64url")}`
        insert.run(grantId, id, person, member?.id ?? null, member ? 0 : 1, model, application.aup_version, actor.member.email, at, expires)
        created.push({ id: grantId, email: person, model })
      }
    }
    db.prepare("UPDATE cyber_applications SET status = 'approved', message = NULL, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?").run(actor.member.email, at, at, id)
  })
  log(db, actor, "cyber.application_approved", id, { people: chosen.length, models, expiresAt: expires })
  for (const grant of created) log(db, actor, "cyber.grant_created", grant.id, { applicationId: id, email: grant.email, model: grant.model, expiresAt: expires })
  return mustApplication(db, id)
}

const Reason = z.object({ reason: z.string().trim().min(10, "Give a reason of at least 10 characters").max(2_000) })
const Message = z.object({ message: z.string().trim().min(10, "Write a message of at least 10 characters").max(2_000) })

export function rejectApplication(db: Db, actor: Actor, id: string, raw: unknown) {
  const { reason } = Reason.parse(raw)
  const application = mustApplication(db, id)
  mustReviewable(application, actor, peopleOf(db, id))
  if (application.status !== "submitted" && application.status !== "needs_info") throw new CyberError(409, "This application was already decided")
  const at = now()
  db.prepare("UPDATE cyber_applications SET status = 'rejected', message = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?").run(reason, actor.member.email, at, at, id)
  log(db, actor, "cyber.application_rejected", id, { reason })
  return mustApplication(db, id)
}

export function requestInfo(db: Db, actor: Actor, id: string, raw: unknown) {
  const { message } = Message.parse(raw)
  const application = mustApplication(db, id)
  mustReviewable(application, actor, peopleOf(db, id))
  if (application.status !== "submitted") throw new CyberError(409, "You can ask for more information only while the application is submitted")
  db.prepare("UPDATE cyber_applications SET status = 'needs_info', message = ?, updated_at = ? WHERE id = ?").run(message, now(), id)
  log(db, actor, "cyber.info_requested", id, { message })
  return mustApplication(db, id)
}

function revokeGrants(db: Db, actor: Actor, grants: readonly Grant[], reason: string) {
  const at = now()
  const update = db.prepare("UPDATE cyber_grants SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL")
  for (const grant of grants.filter((item) => item.revoked_at === null)) {
    update.run(at, actor.member.email, reason, grant.id)
    log(db, actor, "cyber.grant_revoked", grant.id, { applicationId: grant.application_id, email: grant.email, model: grant.model, reason })
  }
}

export function revokeApplication(db: Db, actor: Actor, id: string, raw: unknown) {
  const { reason } = Reason.parse(raw)
  const application = mustApplication(db, id)
  if (application.status !== "approved" && application.status !== "expired") throw new CyberError(409, "Only an approved application can be revoked")
  transaction(db, () => {
    revokeGrants(db, actor, grantsOf(db, id), reason)
    db.prepare("UPDATE cyber_applications SET status = 'revoked', message = ?, updated_at = ? WHERE id = ?").run(reason, now(), id)
  })
  log(db, actor, "cyber.application_revoked", id, { reason })
  return mustApplication(db, id)
}

export function revokeGrant(db: Db, actor: Actor, grantId: string, raw: unknown) {
  const { reason } = Reason.parse(raw)
  const grant = getGrant(db, grantId)
  if (!grant) throw new CyberError(404, "No such grant")
  if (grant.revoked_at !== null) throw new CyberError(409, "This grant is already revoked")
  transaction(db, () => {
    revokeGrants(db, actor, [grant], reason)
    const left = CountRow.parse(db.prepare("SELECT count(*) AS n FROM cyber_grants WHERE application_id = ? AND revoked_at IS NULL").get(grant.application_id)).n
    if (!left) db.prepare("UPDATE cyber_applications SET status = 'revoked', message = ?, updated_at = ? WHERE id = ?").run(reason, now(), grant.application_id)
  })
  return getGrant(db, grantId)
}

export function refreshExpired(db: Db, at = now()) {
  const lapsed = many(
    z.object({ id: z.string() }),
    db
      .prepare(
        `SELECT a.id FROM cyber_applications a WHERE a.status = 'approved'
           AND EXISTS (SELECT 1 FROM cyber_grants g WHERE g.application_id = a.id AND g.revoked_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM cyber_grants g WHERE g.application_id = a.id AND g.revoked_at IS NULL AND g.expires_at > ?)`,
      )
      .all(at),
  )
  for (const { id } of lapsed) {
    db.prepare("UPDATE cyber_applications SET status = 'expired', updated_at = ? WHERE id = ?").run(at, id)
    audit(db, { actor: "system", action: "cyber.application_expired", target: id })
  }
}

const holds = (grant: Grant, member: Member) =>
  grant.member_id === member.id || (grant.member_id === null && grant.invited === 1 && grant.email.toLowerCase() === member.email.toLowerCase())

export function grantState(grant: Grant, settings: Settings, at = now()) {
  if (grant.revoked_at !== null) return "revoked"
  if (grant.expires_at <= at) return "expired"
  return grant.expires_at - at <= settings.vettedAccess.renewWithinDays * DAY_MS ? "expiring" : "active"
}

function renewable(grant: Grant, application: Application, settings: Settings, at = now()) {
  const window = settings.vettedAccess.renewWithinDays * DAY_MS
  return (
    grant.revoked_at === null &&
    (application.status === "approved" || application.status === "expired") &&
    at >= grant.expires_at - window &&
    at <= grant.expires_at + window
  )
}

export function renewGrant(db: Db, actor: Actor, grantId: string, raw: unknown) {
  const input = RenewInput.parse(raw)
  const grant = getGrant(db, grantId)
  if (!grant || !holds(grant, actor.member)) throw new CyberError(404, "No such grant")
  if (input.aupVersion !== AUP.version) throw new CyberError(409, "The acceptable use policy changed. Read the new version and accept it again.")
  const application = mustApplication(db, grant.application_id)
  const settings = readSettings(db)
  const at = now()
  if (!renewable(grant, application, settings, at)) {
    const days = settings.vettedAccess.renewWithinDays
    throw new CyberError(409, grant.revoked_at !== null || application.status === "revoked" ? "Revoked access can't be renewed" : `Renew within ${days} days of the expiry date. After that, apply again.`)
  }
  const expires = Math.max(at, grant.expires_at) + settings.vettedAccess.grantDays * DAY_MS
  transaction(db, () => {
    db.prepare("UPDATE cyber_grants SET expires_at = ?, renewed_at = ?, aup_version = ? WHERE id = ?").run(expires, at, AUP.version, grantId)
    if (application.status === "expired") db.prepare("UPDATE cyber_applications SET status = 'approved', updated_at = ? WHERE id = ?").run(at, application.id)
  })
  log(db, actor, "cyber.grant_renewed", grantId, { applicationId: application.id, model: grant.model, expiresAt: expires, aupVersion: AUP.version })
  return getGrant(db, grantId)
}

const UsageTotals = z.object({
  model: z.string(),
  requests: z.number(),
  input: z.number(),
  output: z.number(),
  last: z.number().nullable(),
  recent: z.number(),
  baseline: z.number(),
})
const DayRow = z.object({ model: z.string(), day: z.number() })

export function grantUsage(db: Db, grant: Grant, settings: Settings, at = now()) {
  const member = grant.member_id ? getMember(db, grant.member_id) : grant.invited ? findMemberByEmail(db, grant.email) : undefined
  const empty = { requests: 0, inputTokens: 0, outputTokens: 0, daysActive: 0, scans: 0, lastUsedAt: null, distinctIps7d: 0, flags: [] }
  if (!member) return empty
  const since = grant.granted_at
  const recentFrom = at - DAY_MS
  const baselineFrom = at - (BASELINE_DAYS + 1) * DAY_MS
  const served = "status = 200 AND verdict IN ('allowed', 'redacted_dlp')"
  const totals = many(
    UsageTotals,
    db
      .prepare(
        `SELECT model, count(*) AS requests, coalesce(sum(input_tokens), 0) AS input, coalesce(sum(output_tokens), 0) AS output, max(ts) AS last,
           coalesce(sum(CASE WHEN ts >= ? THEN 1 ELSE 0 END), 0) AS recent,
           coalesce(sum(CASE WHEN ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS baseline
         FROM usage WHERE member_id = ? AND ts >= ? AND ${served} GROUP BY model`,
      )
      .all(recentFrom, baselineFrom, recentFrom, member.id, since),
  ).filter((row) => globMatch(grant.model, row.model))
  const days = new Set(
    many(DayRow, db.prepare(`SELECT DISTINCT model, ts / ${DAY_MS} AS day FROM usage WHERE member_id = ? AND ts >= ? AND ${served}`).all(member.id, since))
      .filter((row) => globMatch(grant.model, row.model))
      .map((row) => row.day),
  )
  const scans = CountRow.parse(
    db
      .prepare("SELECT count(*) AS n FROM audit WHERE actor = ? AND action IN ('security_scan.finished', 'security_scan.failed') AND ts >= ?")
      .get(member.email, since),
  ).n
  const distinctIps7d = CountRow.parse(
    db
      .prepare("SELECT count(DISTINCT ip_hash) AS n FROM cyber_grant_ips WHERE grant_id = ? AND day > ?")
      .get(grant.id, Math.floor(at / DAY_MS) - BASELINE_DAYS),
  ).n
  const sum = (pick: (row: z.infer<typeof UsageTotals>) => number) => totals.reduce((total, row) => total + pick(row), 0)
  const recent = sum((row) => row.recent)
  const average = sum((row) => row.baseline) / BASELINE_DAYS
  const limits = settings.vettedAccess
  const flags: { kind: "spike" | "addresses"; message: string }[] = []
  if (recent >= limits.spikeMinRequests && recent > limits.spikeFactor * average)
    flags.push({
      kind: "spike",
      message: average
        ? `${recent} requests in the last 24 hours, over ${limits.spikeFactor} times the 7-day daily average of ${average.toFixed(1)}`
        : `${recent} requests in the last 24 hours, after no use in the 7 days before`,
    })
  if (distinctIps7d > limits.maxDistinctIps)
    flags.push({ kind: "addresses", message: `Used from ${distinctIps7d} network addresses in 7 days, more than ${limits.maxDistinctIps}` })
  const lasts = totals.map((row) => row.last).filter((value): value is number => value !== null)
  return {
    requests: sum((row) => row.requests),
    inputTokens: sum((row) => row.input),
    outputTokens: sum((row) => row.output),
    daysActive: days.size,
    scans,
    lastUsedAt: lasts.length ? Math.max(...lasts) : null,
    distinctIps7d,
    flags,
  }
}

export function grantJson(db: Db, grant: Grant, settings: Settings, withUsage: boolean) {
  return {
    id: grant.id,
    applicationId: grant.application_id,
    email: grant.email,
    memberId: grant.member_id,
    invited: grant.invited === 1,
    model: grant.model,
    state: grantState(grant, settings),
    aupVersion: grant.aup_version,
    grantedBy: grant.granted_by,
    grantedAt: grant.granted_at,
    expiresAt: grant.expires_at,
    renewedAt: grant.renewed_at,
    revokedAt: grant.revoked_at,
    revokedBy: grant.revoked_by,
    revokeReason: grant.revoke_reason,
    ...(withUsage ? { usage: grantUsage(db, grant, settings) } : {}),
  }
}

function applicationFields(application: Application) {
  return {
    id: application.id,
    status: application.status,
    companyName: application.company_name,
    website: application.website,
    domain: application.domain,
    companyCountry: application.company_country,
    companyCountryName: placeName(application.company_country),
    applicantCountry: application.applicant_country,
    applicantCountryName: placeName(application.applicant_country),
    securityLead: { name: application.lead_name, role: application.lead_role, email: application.lead_email },
    useCase: application.use_case,
    systems: application.systems,
    models: modelsOf(application),
    aupVersion: application.aup_version,
    aupAcceptedAt: application.aup_accepted_at,
    message: application.message,
    submittedAt: application.submitted_at,
    decidedAt: application.decided_at,
    dnsRecord: dnsRecord(application),
    domainVerifiedAt: application.domain_verified_at,
    domainCheckedAt: application.domain_checked_at,
    domainCheck: application.domain_check,
  }
}

export function applicantJson(db: Db, application: Application) {
  return {
    ...applicationFields(application),
    people: peopleOf(db, application.id).map((person) => ({ email: person.email, member: person.member_id !== null })),
  }
}

export function reviewerJson(db: Db, application: Application, withUsage: boolean) {
  const settings = readSettings(db)
  const people = peopleOf(db, application.id)
  const checklist = checklistOf(application)
  return {
    ...applicationFields(application),
    applicantEmail: application.applicant_email,
    systemsAttestedAt: application.systems_attested_at,
    aupSha256: application.aup_sha256,
    decidedBy: application.decided_by,
    people: people.map((person) => ({ email: person.email, member: person.member_id !== null })),
    checks: automaticChecks(application, people),
    checklist: CHECKLIST.map((item) => ({ id: item, label: CHECKLIST_LABELS[item], done: checklist[item] ?? null })),
    sanctionsSearchUrl: OFAC_SEARCH_URL,
    grants: grantsOf(db, application.id).map((grant) => grantJson(db, grant, settings, withUsage)),
  }
}

export function listApplications(db: Db, status?: ApplicationStatus) {
  refreshExpired(db)
  return many(
    ApplicationRow,
    status
      ? db.prepare("SELECT * FROM cyber_applications WHERE status = ? ORDER BY submitted_at DESC").all(status)
      : db.prepare("SELECT * FROM cyber_applications ORDER BY submitted_at DESC").all(),
  )
}

export function pendingCount(db: Db) {
  return CountRow.parse(db.prepare("SELECT count(*) AS n FROM cyber_applications WHERE status = 'submitted'").get()).n
}

export function allGrants(db: Db) {
  refreshExpired(db)
  return many(GrantRow, db.prepare("SELECT * FROM cyber_grants ORDER BY revoked_at IS NOT NULL, expires_at DESC").all())
}

export function reviewerApplication(db: Db, id: string) {
  refreshExpired(db)
  return reviewerJson(db, mustApplication(db, id), true)
}

export function memberView(db: Db, member: Member) {
  refreshExpired(db)
  const settings = readSettings(db)
  const mine = many(ApplicationRow, db.prepare("SELECT * FROM cyber_applications WHERE applicant_member_id = ? ORDER BY submitted_at DESC").all(member.id))
  const ids = new Set(grantsFor(db, member).map((grant) => grant.id))
  const grants = many(GrantRow, db.prepare("SELECT * FROM cyber_grants ORDER BY expires_at DESC").all()).filter((grant) => ids.has(grant.id))
  const companies = new Map(many(z.object({ id: z.string(), company_name: z.string() }), db.prepare("SELECT id, company_name FROM cyber_applications").all()).map((row) => [row.id, row.company_name]))
  return {
    models: settings.vettedAccess.restrictedModels.map((model) => ({ model, status: vettedAccess(db, member, model).ok ? "granted" : "requires_approval" })),
    applications: mine.map((application) => applicantJson(db, application)),
    grants: grants.map((grant) => {
      const application = getApplication(db, grant.application_id)
      return {
        ...grantJson(db, grant, settings, false),
        companyName: companies.get(grant.application_id) ?? "",
        renewable: application ? renewable(grant, application, settings) : false,
      }
    }),
    renewWithinDays: settings.vettedAccess.renewWithinDays,
    grantDays: settings.vettedAccess.grantDays,
    aup: { version: AUP.version, text: AUP.text },
    places: PLACES,
    monitoring: `Usage metadata only: requests, tokens, days active, security scans and a count of network addresses, kept as hashes for ${IP_KEEP_DAYS} days. No prompts, responses, file names or findings.`,
  }
}
