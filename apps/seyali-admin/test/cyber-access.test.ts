import assert from "node:assert/strict"
import { test } from "node:test"
import { createApp } from "../src/app.ts"
import { installBuiltinSkill } from "../src/builtin-skills.ts"
import { AUP, isEmbargoed, type TxtResolver } from "../src/cyber-access.ts"
import { cyberCommand } from "../src/cyber-cli.ts"
import { listAudit } from "../src/events.ts"
import { addGroupMember, createGroup, createMember, issueKey, permissionsOf, removeGroupMember } from "../src/identity.ts"
import { writePolicy } from "../src/policy.ts"
import { scanAccess } from "../src/security-scans.ts"
import { updateSettings } from "../src/settings.ts"
import { chat, PUBLIC_URL, setup, UPSTREAM } from "./helpers.ts"

const COMPANY = "blueharbor.example"
const TXT = `_seyali-verify.${COMPANY}`

type Json = Record<string, any>

function cyberSetup() {
  const t = setup()
  updateSettings(t.db, { domains: ["paraframes.org", COMPANY], vettedAccess: { restrictedModels: ["seyali-cyber"] } })
  t.network.handlers.push((url) =>
    url === `${UPSTREAM}/models` ? Response.json({ object: "list", data: ["qwen-coder", "seyali-cyber"].map((id) => ({ id, object: "model" })) }) : undefined,
  )
  const dns = new Map<string, string[][]>()
  const lookups: string[] = []
  const resolveTxt: TxtResolver = async (name) => {
    lookups.push(name)
    const found = dns.get(name)
    if (!found) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" })
    return found
  }
  const app = createApp(t.db, { fetcher: t.network.fetcher, services: t.services, resolveTxt })
  const env = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } })
  const call = async (base: string, method: string, path: string, key: string, body?: unknown, ip = "10.0.0.1") => {
    const response = await app.request(
      `${base}${path}`,
      { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env(ip),
    )
    const text = await response.text()
    return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
  }
  const person = (email: string, role: "member" | "admin" = "member") => {
    const record = createMember(t.db, { email, role }, ["paraframes.org", COMPANY])
    return {
      record,
      key: issueKey(t.db, { memberId: record.id, kind: "personal", name: "cli" }).secret,
      web: issueKey(t.db, { memberId: record.id, kind: "session", name: "console" }).secret,
    }
  }
  const web = (key: string) => (method: string, path: string, body?: unknown) => call("/api/v1", method, path, key, body)
  const desktop = (key: string) => (method: string, path: string, body?: unknown) => call("/seyali/v1/vetted-access", method, path === "/" ? "" : path, key, body)
  const guard = async (key: string, model: string, ip = "10.0.0.1", content = "Review auth.ts") => {
    const response = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(chat(model, { messages: [{ role: "user", content }] })) },
      env(ip),
    )
    return { status: response.status, body: (await response.json()) as Json }
  }
  const applicant = person(`applicant@${COMPANY}`)
  const analyst = person(`analyst@${COMPANY}`)
  const reviewer = person("reviewer@paraframes.org")
  const asOwner = (method: string, path: string, body?: unknown) => call("/api/v1", method, path, t.ownerKey, body)
  return { ...t, app, dns, lookups, call, person, web, desktop, guard, asOwner, applicant, analyst, reviewer }
}

type Cyber = ReturnType<typeof cyberSetup>

const form = (extra: Json = {}) => ({
  companyName: "Blue Harbor Security Ltd",
  website: `https://www.${COMPANY}`,
  companyCountry: "GB",
  applicantCountry: "US",
  securityLead: { name: "Lead Person", role: "Head of Security", email: `lead@${COMPANY}` },
  useCase: "Find and fix weaknesses in our own payment services before each release, with code review and scans.",
  systems: `payments.${COMPANY} and the payments monorepo`,
  systemsAuthorized: true,
  people: [`applicant@${COMPANY}`, `analyst@${COMPANY}`, `newhire@${COMPANY}`],
  models: ["seyali-cyber"],
  aupVersion: AUP.version,
  aupAccepted: true,
  ...extra,
})

async function makeReviewer(t: Cyber) {
  const assigned = await t.asOwner("POST", "/roles/role_cyber_reviewer/assignments", { subjectType: "member", subjectId: t.reviewer.record.id })
  assert.equal(assigned.status, 204)
}

async function submit(t: Cyber) {
  const created = await t.web(t.applicant.web)("POST", "/vetted-access/applications", form())
  assert.equal(created.status, 201, JSON.stringify(created.body))
  return created.body.application as Json
}

async function approved(t: Cyber, people?: string[]) {
  await makeReviewer(t)
  const application = await submit(t)
  t.dns.set(TXT, [[application.dnsRecord.value]])
  const review = t.web(t.reviewer.web)
  assert.equal((await review("POST", `/cyber-review/applications/${application.id}/verify-domain`)).body.verified, true)
  for (const item of ["companyVerified", "leadVerified", "sanctionsScreened", "useCaseAcceptable"])
    assert.equal((await review("PUT", `/cyber-review/applications/${application.id}/checklist`, { item, checked: true })).status, 200)
  const decision = await review("POST", `/cyber-review/applications/${application.id}/approve`, people ? { people } : {})
  assert.equal(decision.status, 200, JSON.stringify(decision.body))
  return decision.body.application as Json
}

test("the application form validates every field and refuses mismatched email domains", async () => {
  const t = cyberSetup()
  const apply = t.web(t.applicant.web)
  const bad = await apply("POST", "/vetted-access/applications", form({ useCase: "pentest", systemsAuthorized: false, aupAccepted: false, companyCountry: "XX", people: [] }))
  assert.equal(bad.status, 400)
  const fields = bad.body.issues.map((issue: Json) => issue.path).sort()
  assert.deepEqual(fields, ["aupAccepted", "companyCountry", "people", "systemsAuthorized", "useCase"])

  assert.equal((await apply("POST", "/vetted-access/applications", form({ useCase: "x".repeat(4_001) }))).status, 400, "the use case is length-limited")
  assert.equal((await apply("POST", "/vetted-access/applications", form({ website: "not a website" }))).status, 400)

  const mismatch = await apply("POST", "/vetted-access/applications", form({ securityLead: { name: "Lead Person", role: "CISO", email: "lead@freemail.example" } }))
  assert.equal(mismatch.status, 400)
  assert.match(mismatch.body.error, new RegExp(`security lead's work email must be at ${COMPANY}`))

  const outsider = await apply("POST", "/vetted-access/applications", form({ people: [`applicant@${COMPANY}`, "friend@elsewhere.example"] }))
  assert.equal(outsider.status, 400)
  assert.match(outsider.body.error, /friend@elsewhere\.example/)

  assert.equal((await apply("POST", "/vetted-access/applications", form({ aupVersion: "old" }))).status, 409, "an outdated policy version is refused")
  assert.equal((await apply("POST", "/vetted-access/applications", form({ models: ["qwen-coder"] }))).status, 400, "only restricted models can be requested")
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM cyber_applications").get()?.n, 0)

  const fromDesktop = await t.desktop(t.applicant.key)("POST", "/applications", form())
  assert.equal(fromDesktop.status, 201, "the desktop API accepts the same application")
  assert.equal(fromDesktop.body.application.domain, COMPANY)
  assert.deepEqual(fromDesktop.body.application.people.map((person: Json) => person.member), [true, true, false], "listed people are matched to members or kept as invites")
  assert.equal((await t.desktop(t.applicant.key)("POST", "/applications", form())).status, 409, "one open application at a time")
})

test("an applicant in an embargoed country is refused automatically with a neutral message", async () => {
  const t = cyberSetup()
  assert.equal(isEmbargoed("IR"), true)
  assert.equal(isEmbargoed("UA-43"), true)
  assert.equal(isEmbargoed("UA"), false)
  for (const extra of [{ companyCountry: "KP" }, { applicantCountry: "CU" }, { applicantCountry: "UA-43" }]) {
    const refused = await t.web(t.applicant.web)("POST", "/vetted-access/applications", form(extra))
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error, "Vetted access is not available for this application. Contact ParaFrames if you think this is a mistake.")
  }
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM cyber_applications").get()?.n, 0, "nothing is stored")
  const refusals = listAudit(t.db).filter((entry) => entry.action === "cyber.application_refused")
  assert.equal(refusals.length, 3)
  assert.deepEqual(refusals[0]?.detail, { reason: "embargoed_location" }, "the audit entry carries no names")
})

test("the DNS check verifies the TXT record on demand", async () => {
  const t = cyberSetup()
  await makeReviewer(t)
  const application = await submit(t)
  assert.deepEqual(application.dnsRecord, { name: TXT, type: "TXT", value: application.dnsRecord.value })
  assert.match(application.dnsRecord.value, /^seyali-verify=[A-Za-z0-9_-]{24}$/)
  const check = (key: string, path: string) => t.web(key)("POST", path)

  const missing = await check(t.applicant.web, `/vetted-access/applications/${application.id}/verify-domain`)
  assert.equal(missing.body.verified, false)
  assert.match(missing.body.message, /No TXT record/)
  assert.deepEqual(t.lookups, [TXT])

  t.dns.set(TXT, [["v=spf1 -all"], ["seyali-verify=someone-else"]])
  assert.match((await check(t.applicant.web, `/vetted-access/applications/${application.id}/verify-domain`)).body.message, /none is seyali-verify=/)

  t.dns.set(TXT, [["v=spf1 -all"], [application.dnsRecord.value.slice(0, 10), application.dnsRecord.value.slice(10)]])
  const found = await check(t.reviewer.web, `/cyber-review/applications/${application.id}/verify-domain`)
  assert.equal(found.body.verified, true, "split TXT strings are joined")
  const detail = await t.web(t.reviewer.web)("GET", `/cyber-review/applications/${application.id}`)
  const checks = Object.fromEntries(detail.body.application.checks.map((item: Json) => [item.id, item.ok]))
  assert.deepEqual(checks, { domain: true, email_domain: true, embargo: true })

  t.dns.delete(TXT)
  await check(t.reviewer.web, `/cyber-review/applications/${application.id}/verify-domain`)
  assert.equal((await t.web(t.reviewer.web)("GET", `/cyber-review/applications/${application.id}`)).body.application.domainVerifiedAt, null, "a removed record un-verifies the domain")

  const stranger = t.person(`stranger@${COMPANY}`)
  assert.equal((await check(stranger.web, `/vetted-access/applications/${application.id}/verify-domain`)).status, 404, "only the applicant or a reviewer can check")
})

test("the review queue is for cyber reviewers only, and only owners can make reviewers", async () => {
  const t = cyberSetup()
  await submit(t)
  const admin = t.person("admin@paraframes.org", "admin")
  for (const key of [t.ownerKey, admin.web, t.applicant.web, t.reviewer.web]) {
    const queue = await t.call("/api/v1", "GET", "/cyber-review/applications", key)
    assert.equal(queue.status, 403, "owners and admins are not reviewers by default")
    assert.match(queue.body.error, /cyber\.review/)
  }
  assert.equal(permissionsOf(t.db, t.owner).has("cyber.review"), false, "owners grant it, they do not hold it implicitly")

  const byAdmin = await t.web(admin.web)("POST", "/roles/role_cyber_reviewer/assignments", { subjectType: "member", subjectId: admin.record.id })
  assert.equal(byAdmin.status, 403, "an admin can't make themselves a reviewer")
  assert.equal((await t.web(admin.web)("POST", "/roles", { name: "Sneaky", permissions: ["cyber.review"] })).status, 403)
  const group = (await t.asOwner("POST", "/groups", { name: "Security" })).body.group
  assert.equal((await t.asOwner("POST", "/roles/role_cyber_reviewer/assignments", { subjectType: "group", subjectId: group.id })).status, 400, "reviewers are named people, not groups")

  await makeReviewer(t)
  const queue = await t.web(t.reviewer.web)("GET", "/cyber-review/applications")
  assert.equal(queue.status, 200, JSON.stringify(queue.body))
  assert.equal(queue.body.applications.length, 1)
  assert.equal((await t.web(t.reviewer.web)("GET", "/cyber-review/summary")).body.pending, 1, "the badge count")
  assert.equal((await t.web(t.reviewer.web)("GET", "/me")).body.permissions.includes("cyber.review"), true)

  assert.equal((await t.web(admin.web)("PATCH", "/settings", { vettedAccess: { restrictedModels: [] } })).status, 403, "only owners mark models restricted")
  assert.equal((await t.web(admin.web)("DELETE", `/roles/role_cyber_reviewer/assignments/member/${t.reviewer.record.id}`)).status, 403)
})

test("approval needs every checklist item and a verified domain, and reviewers can't approve their own application", async () => {
  const t = cyberSetup()
  await makeReviewer(t)
  const application = await submit(t)
  const review = t.web(t.reviewer.web)
  const approve = () => review("POST", `/cyber-review/applications/${application.id}/approve`, {})
  const blocked = await approve()
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /Complete the checklist first: Company verified, Security lead verified, Screened against sanctions lists, Use case acceptable/)

  const detail = (await review("GET", `/cyber-review/applications/${application.id}`)).body.application
  assert.equal(detail.sanctionsSearchUrl, "https://sanctionssearch.ofac.treas.gov/")
  for (const item of ["companyVerified", "leadVerified", "useCaseAcceptable"]) await review("PUT", `/cyber-review/applications/${application.id}/checklist`, { item, checked: true })
  assert.match((await approve()).body.error, /Screened against sanctions lists/)
  const screened = await review("PUT", `/cyber-review/applications/${application.id}/checklist`, { item: "sanctionsScreened", checked: true })
  const tick = screened.body.application.checklist.find((item: Json) => item.id === "sanctionsScreened").done
  assert.equal(tick.by, "reviewer@paraframes.org", "the reviewer is recorded")
  assert.equal(typeof tick.at, "number", "the date is recorded")
  assert.match((await approve()).body.error, /Verify the DNS record/)

  t.dns.set(TXT, [[application.dnsRecord.value]])
  await review("POST", `/cyber-review/applications/${application.id}/verify-domain`)
  assert.equal((await review("POST", `/cyber-review/applications/${application.id}/approve`, { people: ["someone@else.example"] })).status, 400)
  const done = await review("POST", `/cyber-review/applications/${application.id}/approve`, { people: [`analyst@${COMPANY}`, `newhire@${COMPANY}`] })
  assert.equal(done.status, 200)
  assert.equal(done.body.application.status, "approved")
  assert.deepEqual(done.body.application.grants.map((grant: Json) => [grant.email, grant.invited, grant.state]), [
    [`analyst@${COMPANY}`, false, "active"],
    [`newhire@${COMPANY}`, true, "active"],
  ])
  const year = done.body.application.grants[0].expiresAt - done.body.application.grants[0].grantedAt
  assert.equal(year, 365 * 86_400_000, "grants last 12 months")

  const self = t.person(`reviewer2@${COMPANY}`)
  await t.asOwner("POST", "/roles/role_cyber_reviewer/assignments", { subjectType: "member", subjectId: self.record.id })
  const own = await t.web(self.web)("POST", "/vetted-access/applications", form({ people: [`reviewer2@${COMPANY}`] }))
  assert.equal(own.status, 201)
  const selfReview = await t.web(self.web)("PUT", `/cyber-review/applications/${own.body.application.id}/checklist`, { item: "companyVerified", checked: true })
  assert.equal(selfReview.status, 403, "no reviewing your own application")
})

test("Guard refuses a restricted model without a grant, serves it with one, and hides it from listings until then", async () => {
  const t = cyberSetup()
  const before = await t.guard(t.analyst.key, "seyali-cyber")
  assert.equal(before.status, 403)
  assert.equal(before.body.error.code, "vetted_access_required")
  assert.match(before.body.error.message, /available only through vetted access for security teams\. Apply in the Seyali Admin Console under Vetted access/)
  assert.equal((await t.guard(t.analyst.key, "qwen-coder")).status, 200, "other models are unaffected")
  const listed = async (key: string) => {
    const response = await t.app.request("/v1/models", { headers: { authorization: `Bearer ${key}` } }, { incoming: { socket: { remoteAddress: "10.0.0.1" } } })
    return ((await response.json()) as Json).data.map((model: Json) => model.id)
  }
  assert.deepEqual(await listed(t.analyst.key), ["qwen-coder"])
  const view = await t.desktop(t.analyst.key)("GET", "/")
  assert.deepEqual(view.body.models, [{ model: "seyali-cyber", status: "requires_approval" }], "the member view shows it as requiring approval")

  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: `${PUBLIC_URL}/` } })
  assert.ok((await t.guard(t.analyst.key, "seyali-cyber")).body.error.message.endsWith(`Apply at ${PUBLIC_URL}/#vetted-access.`))

  await t.asOwner("PUT", "/policies/models", { deny: ["seyali-*"] })
  await approved(t)
  assert.match((await t.guard(t.analyst.key, "seyali-cyber")).body.error.message, /blocked by your organization/, "the grant is in addition to the normal rules")
  await t.asOwner("PUT", "/policies/models", { deny: [] })

  const served = await t.guard(t.analyst.key, "seyali-cyber")
  assert.equal(served.status, 200)
  assert.equal(served.body.choices[0].message.content, "reply from seyali-cyber")
  assert.deepEqual(await listed(t.analyst.key), ["qwen-coder", "seyali-cyber"])
  assert.equal((await t.desktop(t.analyst.key)("GET", "/")).body.models[0].status, "granted")
  assert.equal((await t.guard(t.reviewer.key, "seyali-cyber")).status, 403, "people outside the grant stay refused")

  const newhire = t.person(`newhire@${COMPANY}`)
  assert.equal((await t.guard(newhire.key, "seyali-cyber")).status, 200, "an invited email gets access once it joins")
  const bound = t.db.prepare("SELECT member_id, invited FROM cyber_grants WHERE email = ?").get(`newhire@${COMPANY}`) as Json
  assert.deepEqual({ ...bound }, { member_id: newhire.record.id, invited: 0 }, "the invite binds to the member on first use")
  await t.asOwner("DELETE", `/members/${newhire.record.id}`)
  const again = t.person(`newhire@${COMPANY}`)
  assert.equal((await t.guard(again.key, "seyali-cyber")).status, 403, "a removed and re-added account does not inherit the grant")
})

test("grants expire, renew with a short re-attestation, and revocation takes effect on the next request", async () => {
  const t = cyberSetup()
  const application = await approved(t)
  const grants = application.grants as Json[]
  const analystGrant = grants.find((grant) => grant.email === `analyst@${COMPANY}` )
  assert.ok(analystGrant)
  assert.equal((await t.guard(t.analyst.key, "seyali-cyber")).status, 200)

  const day = 86_400_000
  assert.equal((await t.desktop(t.analyst.key)("POST", `/grants/${analystGrant.id}/renew`, { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: true, useCaseUnchanged: true })).status, 409, "too early to renew")
  t.db.prepare("UPDATE cyber_grants SET expires_at = ? WHERE id = ?").run(Date.now() - day, analystGrant.id)
  const expired = await t.guard(t.analyst.key, "seyali-cyber")
  assert.equal(expired.status, 403)
  assert.match(expired.body.error.message, /expired on \d{4}-\d{2}-\d{2}\. Renew it/)

  t.db.prepare("UPDATE cyber_grants SET expires_at = ? WHERE application_id = ?").run(Date.now() - day, application.id)
  const lapsed = await t.web(t.reviewer.web)("GET", `/cyber-review/applications/${application.id}`)
  assert.equal(lapsed.body.application.status, "expired", "the application expires with its last grant")

  const renew = t.desktop(t.analyst.key)
  assert.equal((await renew("POST", `/grants/${analystGrant.id}/renew`, { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: false, useCaseUnchanged: true })).status, 400)
  const renewed = await renew("POST", `/grants/${analystGrant.id}/renew`, { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: true, useCaseUnchanged: true })
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body))
  assert.equal(renewed.body.grant.state, "active")
  assert.ok(renewed.body.grant.expiresAt > Date.now() + 364 * day)
  assert.equal((await t.guard(t.analyst.key, "seyali-cyber")).status, 200)
  assert.equal((await t.web(t.reviewer.web)("GET", `/cyber-review/applications/${application.id}`)).body.application.status, "approved")
  assert.equal((await t.desktop(t.applicant.key)("POST", `/grants/${analystGrant.id}/renew`, { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: true, useCaseUnchanged: true })).status, 404, "only the holder renews")

  const revoked = await t.web(t.reviewer.web)("POST", `/cyber-review/grants/${analystGrant.id}/revoke`, { reason: "Used against a system outside scope" })
  assert.equal(revoked.status, 200)
  const refused = await t.guard(t.analyst.key, "seyali-cyber")
  assert.equal(refused.status, 403, "the very next request is refused")
  assert.match(refused.body.error.message, /was revoked/)
  assert.equal((await renew("POST", `/grants/${analystGrant.id}/renew`, { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: true, useCaseUnchanged: true })).status, 409, "revoked access can't be renewed")

  const applicantGrant = grants.find((grant) => grant.email === `applicant@${COMPANY}`)
  const reattest = { aupVersion: AUP.version, aupAccepted: true, stillAuthorized: true, useCaseUnchanged: true }
  assert.equal((await t.desktop(t.applicant.key)("POST", `/grants/${applicantGrant?.id}/renew`, reattest)).status, 200)
  const applicantGrantHolder = (await t.guard(t.applicant.key, "seyali-cyber")).status
  assert.equal(applicantGrantHolder, 200, "other people on the application keep access")
  const all = await t.web(t.reviewer.web)("POST", `/cyber-review/applications/${application.id}/revoke`, { reason: "Company asked us to end access" })
  assert.equal(all.body.application.status, "revoked")
  assert.equal((await t.guard(t.applicant.key, "seyali-cyber")).status, 403)
  const view = await t.desktop(t.applicant.key)("GET", "/")
  assert.equal(view.body.applications[0].status, "revoked")
  assert.equal(view.body.applications[0].message, "Company asked us to end access")
})

test("reviewers ask for more information, applicants edit and resubmit, and rejections show the reason", async () => {
  const t = cyberSetup()
  await makeReviewer(t)
  const application = await submit(t)
  const review = t.web(t.reviewer.web)
  await review("PUT", `/cyber-review/applications/${application.id}/checklist`, { item: "companyVerified", checked: true })
  const asked = await review("POST", `/cyber-review/applications/${application.id}/request-info`, { message: "Which payment systems are in scope, by hostname?" })
  assert.equal(asked.body.application.status, "needs_info")
  const mine = await t.web(t.applicant.web)("GET", "/vetted-access")
  assert.equal(mine.body.applications[0].status, "needs_info")
  assert.equal(mine.body.applications[0].message, "Which payment systems are in scope, by hostname?")
  assert.equal(mine.body.applications[0].checklist, undefined, "applicants don't see the reviewer checklist")
  assert.equal((await review("POST", `/cyber-review/applications/${application.id}/approve`, {})).status, 409)

  const edited = await t.web(t.applicant.web)("PUT", `/vetted-access/applications/${application.id}`, form({ systems: `payments.${COMPANY}, checkout.${COMPANY}` }))
  assert.equal(edited.status, 200)
  assert.equal(edited.body.application.status, "submitted")
  assert.equal(edited.body.application.dnsRecord.value, application.dnsRecord.value, "the DNS token survives an edit on the same domain")
  const after = (await review("GET", `/cyber-review/applications/${application.id}`)).body.application
  assert.equal(after.checklist.every((item: Json) => item.done === null), true, "a resubmission resets the checklist")
  assert.equal((await t.web(t.analyst.web)("PUT", `/vetted-access/applications/${application.id}`, form())).status, 404, "only the applicant edits")

  const rejected = await review("POST", `/cyber-review/applications/${application.id}/reject`, { reason: "We could not confirm the company in a public registry." })
  assert.equal(rejected.body.application.status, "rejected")
  const seen = await t.desktop(t.applicant.key)("GET", "/")
  assert.equal(seen.body.applications[0].status, "rejected")
  assert.equal(seen.body.applications[0].message, "We could not confirm the company in a public registry.")
  assert.equal((await t.web(t.applicant.web)("PUT", `/vetted-access/applications/${application.id}`, form())).status, 409)
})

test("the security-scan skill's model gate honours grants", async () => {
  const t = cyberSetup()
  installBuiltinSkill(t.db, t.owner, "security-scan", { orgWide: true, models: ["seyali-cyber"], offered: new Set(["seyali-cyber"]) })
  assert.deepEqual(scanAccess(t.db, t.analyst.record), { ok: false, reason: "Security scans are for people who may use seyali-cyber" })
  const application = await approved(t)
  assert.deepEqual(scanAccess(t.db, t.analyst.record), { ok: true })
  const grant = (application.grants as Json[]).find((item) => item.email === `analyst@${COMPANY}`)
  await t.web(t.reviewer.web)("POST", `/cyber-review/grants/${grant?.id}/revoke`, { reason: "Access no longer needed by the team" })
  assert.equal(scanAccess(t.db, t.analyst.record).ok, false, "revoking the grant closes the scan gate")
})

test("monitoring keeps metadata only, with no content for a zero-data-retention member, and flags spikes and many addresses", async () => {
  const t = cyberSetup()
  updateSettings(t.db, { zeroDataRetention: true, vettedAccess: { spikeFactor: 2, spikeMinRequests: 3, maxDistinctIps: 2 } })
  const application = await approved(t)
  const canary = "CANARY-PROMPT-7731 open /srv/secret-plan.txt"
  for (const ip of ["198.51.100.7", "198.51.100.8", "198.51.100.9"]) assert.equal((await t.guard(t.analyst.key, "seyali-cyber", ip, canary)).status, 200)
  t.db.prepare("INSERT INTO audit (ts, actor, action, target, detail, ip) VALUES (?, ?, 'security_scan.finished', 'scn_1', '{}', '')").run(Date.now(), t.analyst.record.email)

  const grants = (await t.web(t.reviewer.web)("GET", "/cyber-review/grants")).body.grants as Json[]
  const usage = grants.find((grant) => grant.email === `analyst@${COMPANY}`)?.usage
  assert.equal(usage.requests, 3)
  assert.equal(usage.inputTokens, 3000)
  assert.equal(usage.outputTokens, 1500)
  assert.equal(usage.daysActive, 1)
  assert.equal(usage.scans, 1)
  assert.equal(typeof usage.lastUsedAt, "number")
  assert.equal(usage.distinctIps7d, 3)
  assert.deepEqual(usage.flags.map((flag: Json) => flag.kind), ["spike", "addresses"])
  const detail = await t.web(t.reviewer.web)("GET", `/cyber-review/applications/${application.id}`)
  assert.equal(detail.body.application.grants.find((grant: Json) => grant.email === `analyst@${COMPANY}`).usage.requests, 3)

  const tables = t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  const everything = tables.map((table) => JSON.stringify(t.db.prepare(`SELECT * FROM "${table.name}"`).all())).join("\n")
  for (const needle of ["CANARY-PROMPT-7731", "secret-plan", "reply from seyali-cyber"]) assert.equal(everything.includes(needle), false, `${needle} is stored nowhere`)
  const ips = JSON.stringify(t.db.prepare("SELECT * FROM cyber_grant_ips").all())
  assert.equal(ips.includes("198.51.100"), false, "addresses are kept only as hashes")
  assert.equal((t.db.prepare("SELECT count(*) AS n FROM cyber_grant_ips").get() as { n: number }).n, 3)
})

test("every review action is in the audit log, and the CLI makes reviewers and restricts models", async () => {
  const t = cyberSetup()
  updateSettings(t.db, { vettedAccess: { restrictedModels: [] } })
  const out: string[] = []
  const write = process.stdout.write
  process.stdout.write = ((chunk: string) => { out.push(chunk); return true }) as typeof process.stdout.write
  try {
    assert.equal(cyberCommand(t.db, ["restrict", "seyali-cyber"]), 0)
    assert.equal(cyberCommand(t.db, ["reviewer", "add", "reviewer@paraframes.org"]), 0)
    assert.equal(cyberCommand(t.db, ["status"]), 0)
  } finally {
    process.stdout.write = write
  }
  assert.match(out.join(""), /Restricted models: seyali-cyber\nCyber reviewers: reviewer@paraframes\.org\nApplications waiting for review: 0/)
  assert.equal(permissionsOf(t.db, t.reviewer.record).has("cyber.review"), true)

  const application = await submit(t)
  const review = t.web(t.reviewer.web)
  await review("POST", `/cyber-review/applications/${application.id}/request-info`, { message: "Add the hostnames of the systems in scope." })
  await t.web(t.applicant.web)("PUT", `/vetted-access/applications/${application.id}`, form())
  t.dns.set(TXT, [[application.dnsRecord.value]])
  await review("POST", `/cyber-review/applications/${application.id}/verify-domain`)
  for (const item of ["companyVerified", "leadVerified", "sanctionsScreened", "useCaseAcceptable"]) await review("PUT", `/cyber-review/applications/${application.id}/checklist`, { item, checked: true })
  const approvedApplication = (await review("POST", `/cyber-review/applications/${application.id}/approve`, { people: [`analyst@${COMPANY}`] })).body.application
  await review("POST", `/cyber-review/grants/${approvedApplication.grants[0].id}/revoke`, { reason: "Spike in use from many addresses" })
  const second = await t.web(t.applicant.web)("POST", "/vetted-access/applications", form())
  await review("POST", `/cyber-review/applications/${second.body.application.id}/reject`, { reason: "Duplicate of an earlier application." })

  const actions = listAudit(t.db).filter((entry) => entry.action.startsWith("cyber.")).map((entry) => entry.action)
  for (const action of [
    "cyber.application_submitted",
    "cyber.info_requested",
    "cyber.application_resubmitted",
    "cyber.domain_checked",
    "cyber.checklist_updated",
    "cyber.application_approved",
    "cyber.grant_created",
    "cyber.grant_revoked",
    "cyber.application_rejected",
  ])
    assert.ok(actions.includes(action), `${action} is audited`)
  const approval = listAudit(t.db).find((entry) => entry.action === "cyber.application_approved")
  assert.equal(approval?.actor, "reviewer@paraframes.org")
  assert.equal(approval?.ip, "10.0.0.1")
})

test("members of an owner's internal groups use a restricted model without applying, and lose it when removed", async () => {
  const t = cyberSetup()
  const staff = createGroup(t.db, { name: "Security team" })
  const insider = t.person("insider@paraframes.org")
  addGroupMember(t.db, staff.id, insider.record.id)
  assert.equal((await t.guard(insider.key, "seyali-cyber")).status, 403, "restricted until the group is listed")

  assert.equal(cyberCommand(t.db, ["internal", "add", "seyali-cyber", "Security team"]), 0)
  assert.equal((await t.guard(insider.key, "seyali-cyber")).status, 200)
  assert.equal((await t.guard(t.analyst.key, "seyali-cyber")).status, 403, "people outside the group still apply")
  assert.ok(listAudit(t.db).some((entry) => entry.action === "settings.updated" && JSON.stringify(entry.detail).includes(staff.id)))

  removeGroupMember(t.db, staff.id, insider.record.id)
  assert.equal((await t.guard(insider.key, "seyali-cyber")).status, 403, "leaving the group ends access on the next request")
  addGroupMember(t.db, staff.id, insider.record.id)
  assert.equal(cyberCommand(t.db, ["internal", "remove", "seyali-cyber", "Security team"]), 0)
  assert.equal((await t.guard(insider.key, "seyali-cyber")).status, 403, "removing the group ends access")

  const admin = t.person("admin@paraframes.org", "admin")
  const refused = await t.web(admin.web)("PATCH", "/settings", { vettedAccess: { internalGroups: [{ model: "seyali-cyber", groupIds: [staff.id] }] } })
  assert.equal(refused.status, 403, "only owners choose internal groups")
})

test("the engine policy gives /report on seyali-cyber to people with cyber access and denies it to everyone else", async () => {
  const t = cyberSetup()
  installBuiltinSkill(t.db, t.owner, "security-scan", { orgWide: true, models: ["seyali-cyber"], offered: new Set(["seyali-cyber", "qwen-coder"]) })
  const policyOf = async (key: string) => (await t.call("/seyali", "GET", "/v1/policy", key)).body
  const denied = (policy: Json) => (policy.policies as Json[]).some((item) => item.action === "command.use" && item.resource === "report" && item.effect === "deny")
  const cyberOf = async (key: string) => (await t.call("/api/den", "GET", "/v1/me", key)).body.capabilities?.cyber

  const before = await policyOf(t.analyst.key)
  assert.equal(denied(before), true, "no grant yet: /report is denied")
  assert.deepEqual(before.commands, {})
  assert.equal(before.capabilities.cyber, false)
  assert.equal(await cyberOf(t.analyst.key), false)

  await approved(t)
  const granted = await policyOf(t.analyst.key)
  assert.equal(denied(granted), false, "an active grant lifts the deny")
  assert.equal(granted.commands.report.model, "paraframes/seyali-cyber")
  assert.match(granted.commands.report.description, /SECURITY-REPORT\.md/)
  assert.match(granted.commands.report.template, /S report start/)
  assert.doesNotMatch(granted.commands.report.template, /^---/)
  assert.doesNotMatch(granted.commands.report.template, /!`|\$ARGUMENTS|\$\d/, "the engine drops a template that runs shell, and no part of this one is replaced by arguments")
  assert.equal(await cyberOf(t.analyst.key), true)
  assert.equal((await t.web(t.analyst.web)("GET", "/me")).body.capabilities.cyber, true)

  const staff = createGroup(t.db, { name: "Security team" })
  const insider = t.person("insider@paraframes.org")
  addGroupMember(t.db, staff.id, insider.record.id)
  assert.equal(denied(await policyOf(insider.key)), true, "a group that is not an internal group gives nothing")
  assert.equal(cyberCommand(t.db, ["internal", "add", "seyali-cyber", "Security team"]), 0)
  const internal = await policyOf(insider.key)
  assert.equal(denied(internal), false, "an internal group's members get /report")
  assert.equal(internal.commands.report.model, "paraframes/seyali-cyber")
  assert.equal(await cyberOf(insider.key), true)

  assert.equal(denied(await policyOf(t.reviewer.key)), true, "a member with neither keeps the deny")
  assert.equal(await cyberOf(t.reviewer.key), false)
})

test("the security-scan skill's open models give /report by normal model rules", async () => {
  const t = cyberSetup()
  updateSettings(t.db, { vettedAccess: { restrictedModels: [] } })
  const member = t.person("dev@paraframes.org")
  const policyOf = async () => (await t.call("/seyali", "GET", "/v1/policy", member.key)).body
  assert.deepEqual((await policyOf()).commands, {}, "without the skill there is no /report")
  installBuiltinSkill(t.db, t.owner, "security-scan", { orgWide: true, models: ["qwen-coder"], offered: new Set(["seyali-cyber", "qwen-coder"]) })
  const open = await policyOf()
  assert.equal(open.commands.report.model, "paraframes/qwen-coder")
  assert.equal(open.capabilities.cyber, true)
  writePolicy(t.db, "models", { type: "org" }, { deny: ["qwen-coder"] })
  const blocked = await policyOf()
  assert.deepEqual(blocked.commands, {}, "a model the organization blocks gives nothing")
  assert.equal(blocked.capabilities.cyber, false)
})
