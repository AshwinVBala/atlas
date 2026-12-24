import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { test } from "node:test"
import { domainsCommand } from "../src/domain-cli.ts"
import { listAudit } from "../src/events.ts"
import { createGroup, createMember, issueKey } from "../src/identity.ts"
import { readSettings, updateSettings } from "../src/settings.ts"
import { signInRefusal } from "../src/sso.ts"
import { setup, type Setup } from "./helpers.ts"

const PUBLIC_URL = "https://seyali.paraframes.org"

function fakeIdp(t: Setup, ISSUER = "https://idp.test") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }
  const state = {
    challenge: "",
    nonce: "",
    hint: null as string | null,
    email: "dev@paraframes.org",
    hd: undefined as string | undefined,
    verified: true as boolean | string,
    tokenNonce: undefined as string | undefined,
  }
  const idToken = () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1" })).toString("base64url")
    const payload = Buffer.from(
      JSON.stringify({ iss: ISSUER, aud: "seyali-console", exp: Math.floor(Date.now() / 1000) + 300, nonce: state.tokenNonce ?? state.nonce, email: state.email, email_verified: state.verified, hd: state.hd, name: "Dev Person" }),
    ).toString("base64url")
    return `${header}.${payload}.${sign("sha256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url")}`
  }
  t.network.handlers.push((url, init) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` })
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [jwk] })
    if (url === `${ISSUER}/token`) {
      const form = new URLSearchParams(String(init.body))
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")
      if (challenge !== state.challenge || form.get("client_secret") !== "client-secret") return new Response("bad", { status: 400 })
      return Response.json({ id_token: idToken() })
    }
    return undefined
  })
  updateSettings(t.db, { sso: { issuer: ISSUER, clientId: "seyali-console", clientSecret: "client-secret", publicUrl: PUBLIC_URL } })

  const signIn = async (returnTo = "/members") => {
    const login = await t.app.request(`/auth/login?return_to=${encodeURIComponent(returnTo)}`, {}, { incoming: { socket: { remoteAddress: "10.0.0.1" } } })
    assert.equal(login.status, 302)
    const authorize = new URL(login.headers.get("location") ?? "")
    state.challenge = authorize.searchParams.get("code_challenge") ?? ""
    state.nonce = authorize.searchParams.get("nonce") ?? ""
    state.hint = authorize.searchParams.get("hd")
    assert.equal(authorize.searchParams.get("redirect_uri"), `${PUBLIC_URL}/auth/callback`)
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
    return t.app.request(`/auth/callback?code=abc&state=${authorize.searchParams.get("state")}`, {}, { incoming: { socket: { remoteAddress: "10.0.0.1" } } })
  }
  return { state, signIn }
}

test("signs in with OpenID Connect, joins company accounts, and guards cookie writes against CSRF", async () => {
  const t = setup()
  const idp = fakeIdp(t)
  const callback = await idp.signIn()
  assert.equal(callback.status, 302)
  assert.equal(callback.headers.get("location"), "/members")
  const cookie = (callback.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.match(callback.headers.get("set-cookie") ?? "", /HttpOnly/i)
  assert.match(callback.headers.get("set-cookie") ?? "", /Secure/i)

  const me = (await (await t.app.request("/api/v1/me", { headers: { cookie } })).json()) as { member: { email: string; source: string; role: string } }
  assert.deepEqual([me.member.email, me.member.source, me.member.role], ["dev@paraframes.org", "sso", "member"])

  assert.equal((await t.app.request("/api/v1/me/keys", { method: "POST", headers: { cookie } })).status, 403, "no CSRF header")
  const created = await t.app.request("/api/v1/me/keys", { method: "POST", headers: { cookie, "x-seyali-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ name: "laptop" }) })
  assert.equal(created.status, 201)
  const { secret } = (await created.json()) as { secret: string }
  assert.equal((await t.guard(secret, "/models")).status, 200, "the self-service key works with Seyali Guard")
  assert.equal((await t.app.request("/api/v1/members", { headers: { cookie } })).status, 403, "a member is not an admin")
})

test("refuses foreign domains, unverified email, replayed sign-ins, and a wrong nonce", async () => {
  const t = setup()
  const idp = fakeIdp(t)
  idp.state.email = "someone@gmail.com"
  assert.equal((await idp.signIn()).status, 403)
  idp.state.email = "dev@paraframes.org"
  idp.state.verified = false
  assert.equal((await idp.signIn()).status, 401)
  idp.state.verified = "true"
  idp.state.tokenNonce = "someone-elses-nonce"
  assert.equal((await idp.signIn()).status, 401)
  idp.state.tokenNonce = undefined
  updateSettings(t.db, { autoJoin: false })
  assert.equal((await idp.signIn()).status, 403, "not a member and auto-join is off")
  assert.equal((await t.app.request("/auth/callback?code=x&state=unknown")).status, 400)
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }
  assert.ok(audit.data.filter((row) => row.action === "auth.sign_in_refused" || row.action === "auth.sign_in_failed").length >= 3)
})

test("employee, intern, and guest domains sign in when listed; unlisted subdomains do not", async () => {
  const t = setup()
  updateSettings(t.db, { domains: ["paraframes.org", "intern.paraframes.org", "guest.paraframes.org"] })
  const idp = fakeIdp(t)
  for (const email of ["dev@paraframes.org", "new.intern@intern.paraframes.org", "visitor@guest.paraframes.org"]) {
    idp.state.email = email
    assert.equal((await idp.signIn()).status, 302, email)
  }
  idp.state.email = "someone@contractor.paraframes.org"
  assert.equal((await idp.signIn()).status, 403, "subdomains are not implied")
  const members = (await (await t.admin("GET", "/members")).json()) as { members: { email: string }[] }
  assert.ok(
    ["dev@paraframes.org", "new.intern@intern.paraframes.org", "visitor@guest.paraframes.org"].every((email) =>
      members.members.some((m) => m.email === email),
    ),
  )
})

test("with Google, only Workspace accounts in a listed domain sign in when personal accounts are blocked", async () => {
  const t = setup()
  updateSettings(t.db, { domains: ["paraframes.org", "intern.paraframes.org", "guest.paraframes.org"], blockPersonalAccounts: true })
  const idp = fakeIdp(t, "https://accounts.google.com")
  idp.state.email = "dev@paraframes.org"
  idp.state.hd = undefined
  assert.equal((await idp.signIn()).status, 403, "a personal Google account using an employee address")
  idp.state.hd = "paraframes.org"
  assert.equal((await idp.signIn()).status, 302, "an employee's Workspace account")

  idp.state.email = "visitor@guest.paraframes.org"
  idp.state.hd = undefined
  assert.equal((await idp.signIn()).status, 403, "a personal Google account using a guest address")
  assert.equal(idp.state.hint, "*", "Google is asked to offer Workspace accounts only")
  idp.state.hd = "paraframes.org"
  assert.equal((await idp.signIn()).status, 302, "a secondary domain of the main Workspace")
  idp.state.email = "new.intern@intern.paraframes.org"
  idp.state.hd = "intern.paraframes.org"
  assert.equal((await idp.signIn()).status, 302, "a Workspace of its own")
  idp.state.hd = "other-company.com"
  assert.equal((await idp.signIn()).status, 403, "another organization's Workspace")

  updateSettings(t.db, { blockPersonalAccounts: false })
  idp.state.hd = undefined
  assert.equal((await idp.signIn()).status, 302)
  assert.equal(signInRefusal({ email: "a@paraframes.org" }, { issuer: "https://idp.test", domains: ["paraframes.org"], blockPersonalAccounts: true }), undefined, "other providers have no personal accounts to tell apart")
})

test("nobody new joins until the organization lists its domains", async () => {
  const t = setup()
  updateSettings(t.db, { domains: [] })
  const idp = fakeIdp(t)
  idp.state.email = "stranger@example.com"
  assert.equal((await idp.signIn()).status, 403)
  idp.state.email = "owner@paraframes.org"
  assert.equal((await idp.signIn()).status, 302, "an existing member still signs in")
})

test("only same-origin return paths", async () => {
  const t = setup()
  const idp = fakeIdp(t)
  assert.equal((await idp.signIn("//evil.test/phish")).headers.get("location"), "/")
})

test("SCIM provisions, deactivates, and removes people and groups the way Okta and Entra send them", async () => {
  const t = setup()
  const token = ((await (await t.admin("POST", "/scim-tokens", { name: "Okta" })).json()) as { secret: string }).secret
  const scim = (method: string, path: string, body?: unknown) =>
    t.app.request(`/scim/v2${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" }, body: body === undefined ? undefined : JSON.stringify(body) })

  assert.equal((await t.app.request("/scim/v2/Users", { headers: { authorization: "Bearer nope" } })).status, 401)
  const created = await scim("POST", "/Users", { userName: "Jo.Smith@paraframes.org", name: { givenName: "Jo", familyName: "Smith" }, active: true, externalId: "00u1" })
  assert.equal(created.status, 201)
  const user = (await created.json()) as { id: string; userName: string; active: boolean; name: { formatted: string } }
  assert.deepEqual([user.userName, user.active, user.name.formatted], ["jo.smith@paraframes.org", true, "Jo Smith"])
  assert.equal((await scim("POST", "/Users", { userName: "jo.smith@paraframes.org" })).status, 409)
  assert.equal((await scim("POST", "/Users", { userName: "x@gmail.com" })).status, 403)

  const found = (await (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "jo.smith@paraframes.org"')}`)).json()) as { totalResults: number; Resources: { id: string }[] }
  assert.equal(found.totalResults, 1)
  assert.equal((await (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "nobody@paraframes.org"')}`)).json() as { totalResults: number }).totalResults, 0)

  const cli = issueKey(t.db, { memberId: user.id, kind: "personal", name: "cli" }).secret
  assert.equal((await t.guard(cli, "/models")).status, 200)
  // Okta deactivates with a value object; Entra with a path and the string "False".
  await scim("PATCH", `/Users/${user.id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", value: { active: false } }] })
  assert.equal((await t.guard(cli, "/models")).status, 401, "deprovisioned: signed out everywhere")
  await scim("PATCH", `/Users/${user.id}`, { Operations: [{ op: "Replace", path: "active", value: "True" }] })
  assert.equal((await t.guard(cli, "/models")).status, 401, "reactivating does not revive old keys")
  assert.equal(((await (await scim("GET", `/Users/${user.id}`)).json()) as { active: boolean }).active, true)

  const other = (await (await scim("POST", "/Users", { userName: "lee@paraframes.org" })).json()) as { id: string }
  const group = (await (await scim("POST", "/Groups", { displayName: "Engineering", members: [{ value: user.id }] })).json()) as { id: string }
  await scim("PATCH", `/Groups/${group.id}`, { Operations: [{ op: "add", path: "members", value: [{ value: other.id }] }] })
  let members = ((await (await scim("GET", `/Groups/${group.id}`)).json()) as { members: { value: string }[] }).members.map((member) => member.value)
  assert.deepEqual(members.sort(), [user.id, other.id].sort())
  await scim("PATCH", `/Groups/${group.id}`, { Operations: [{ op: "Remove", path: `members[value eq "${user.id}"]` }] })
  members = ((await (await scim("GET", `/Groups/${group.id}`)).json()) as { members: { value: string }[] }).members.map((member) => member.value)
  assert.deepEqual(members, [other.id])

  assert.equal((await scim("DELETE", `/Users/${other.id}`)).status, 204)
  assert.equal((await scim("GET", `/Users/${other.id}`)).status, 404)
  const actions = ((await (await t.admin("GET", "/audit")).json()) as { data: { action: string; actor: string }[] }).data
  assert.ok(actions.some((row) => row.action === "scim.user.deactivated" && row.actor === "scim:owner@paraframes.org"))
})

type MemberRow = { id: string; email: string; seat_tier: string; groups: string[] }

async function membersOf(t: Setup) {
  const body = (await (await t.admin("GET", "/members")).json()) as { members: MemberRow[] }
  return new Map(body.members.map((member) => [member.email, member]))
}

function rulesSetup() {
  const t = setup()
  updateSettings(t.db, { domains: ["paraframes.org", "intern.paraframes.org", "guest.paraframes.org"] })
  const guests = createGroup(t.db, { name: "Guests" })
  const interns = createGroup(t.db, { name: "Interns" })
  return { t, guests, interns }
}

test("domain rules place people who first join by single sign-on or invitation, and never move existing members", async () => {
  const { t, guests, interns } = rulesSetup()
  const earlier = createMember(t.db, { email: "earlier@guest.paraframes.org" }, [])
  const plain = createMember(t.db, { email: "plain@paraframes.org" }, [])
  const plainSession = issueKey(t.db, { memberId: plain.id, kind: "session", name: "console" }).secret
  assert.equal((await t.admin("PUT", "/domain-rules/guest.paraframes.org", { groups: ["Guests"], seat: "standard" }, plainSession)).status, 403, "editing rules needs members.manage")
  assert.equal((await t.admin("PUT", "/domain-rules/guest.paraframes.org", { groups: ["Guests"], seat: "standard" })).status, 200)
  assert.equal((await t.admin("PUT", "/domain-rules/Intern.ParaFrames.org", { groups: [interns.id], seat: "premium" })).status, 200)
  assert.equal((await t.admin("PUT", "/domain-rules/guest.paraframes.org", { groups: ["Nobody"], seat: "standard" })).status, 404, "a rule names groups that exist")
  assert.equal((await t.admin("PUT", "/domain-rules/not a domain", { groups: [], seat: "standard" })).status, 400)
  const listed = (await (await t.admin("GET", "/domain-rules")).json()) as { rules: { domain: string; seat: string; groups: { name: string | null }[] }[] }
  assert.deepEqual(
    listed.rules.map((rule) => [rule.domain, rule.groups.map((group) => group.name), rule.seat]),
    [
      ["guest.paraframes.org", ["Guests"], "standard"],
      ["intern.paraframes.org", ["Interns"], "premium"],
    ],
  )

  const idp = fakeIdp(t)
  idp.state.email = "visitor@guest.paraframes.org"
  assert.equal((await idp.signIn()).status, 302)
  idp.state.email = "earlier@guest.paraframes.org"
  assert.equal((await idp.signIn()).status, 302)
  idp.state.email = "someone@paraframes.org"
  assert.equal((await idp.signIn()).status, 302)
  assert.equal((await t.admin("POST", "/members", { email: "new@intern.paraframes.org" })).status, 201)
  assert.equal((await t.admin("POST", "/members", { email: "chosen@intern.paraframes.org", seatTier: "standard" })).status, 201)

  let people = await membersOf(t)
  const placed = (email: string) => [people.get(email)?.groups, people.get(email)?.seat_tier]
  assert.deepEqual(placed("visitor@guest.paraframes.org"), [[guests.id], "standard"], "single sign-on applies the rule")
  assert.deepEqual(placed("new@intern.paraframes.org"), [[interns.id], "premium"], "an invitation applies the rule")
  assert.deepEqual(placed("chosen@intern.paraframes.org"), [[interns.id], "standard"], "a seat the admin chose wins over the rule's")
  assert.deepEqual(placed(earlier.email), [[], "standard"], "an existing member is never moved")
  assert.deepEqual(placed("someone@paraframes.org"), [[], "standard"], "the parent domain has no rule: the match is exact")

  const intern = people.get("new@intern.paraframes.org")
  assert.equal((await t.admin("PATCH", `/members/${intern?.id}`, { seatTier: "standard" })).status, 200)
  assert.equal((await t.admin("PUT", `/groups/${interns.id}/members`, { members: [] })).status, 200)
  people = await membersOf(t)
  assert.deepEqual(placed("new@intern.paraframes.org"), [[], "standard"], "admins move people afterwards as before")

  const entries = listAudit(t.db)
  const placements = entries.filter((row) => row.action === "member.placed_by_domain_rule")
  assert.deepEqual(
    placements.map((row) => [row.target, row.detail]).sort(),
    [
      ["chosen@intern.paraframes.org", { domain: "intern.paraframes.org", groups: ["Interns"], seat: "standard", via: "invite" }],
      ["new@intern.paraframes.org", { domain: "intern.paraframes.org", groups: ["Interns"], seat: "premium", via: "invite" }],
      ["visitor@guest.paraframes.org", { domain: "guest.paraframes.org", groups: ["Guests"], seat: "standard", via: "sso" }],
    ].sort(),
  )
  assert.ok(entries.some((row) => row.action === "domain_rule.saved" && row.target === "intern.paraframes.org"))

  assert.equal((await t.admin("DELETE", "/domain-rules/guest.paraframes.org")).status, 200)
  assert.equal((await t.admin("DELETE", "/domain-rules/guest.paraframes.org")).status, 404)
  assert.ok(listAudit(t.db).some((row) => row.action === "domain_rule.removed" && row.target === "guest.paraframes.org"))
})

test("a group deleted after its rule was made is skipped with an audit note, and sign-in still works", async () => {
  const { t, guests } = rulesSetup()
  const helpers = createGroup(t.db, { name: "Helpers" })
  assert.equal((await t.admin("PUT", "/domain-rules/guest.paraframes.org", { groups: ["Guests", "Helpers"], seat: "premium" })).status, 200)
  assert.equal((await t.admin("DELETE", `/groups/${helpers.id}`)).status, 204)
  const listed = (await (await t.admin("GET", "/domain-rules")).json()) as { rules: { groups: { id: string; name: string | null }[] }[] }
  assert.deepEqual(listed.rules[0]?.groups, [{ id: guests.id, name: "Guests" }, { id: helpers.id, name: null }], "the console shows the deleted group")

  const idp = fakeIdp(t)
  idp.state.email = "visitor@guest.paraframes.org"
  assert.equal((await idp.signIn()).status, 302, "sign-in does not fail")
  const visitor = (await membersOf(t)).get("visitor@guest.paraframes.org")
  assert.deepEqual([visitor?.groups, visitor?.seat_tier], [[guests.id], "premium"])
  const missing = listAudit(t.db).filter((row) => row.action === "domain_rule.group_missing")
  assert.deepEqual(missing.map((row) => [row.target, row.detail]), [["visitor@guest.paraframes.org", { domain: "guest.paraframes.org", groupId: helpers.id, via: "sso" }]])
})

test("the domains command adds, lists and removes rules, and the audit log records each", () => {
  const { t, interns } = rulesSetup()
  assert.equal(domainsCommand(t.db, ["rule", "add", "intern.paraframes.org", "--group", "Interns", "--seat", "standard"]), 0)
  assert.equal(domainsCommand(t.db, ["rule", "add", "guest.paraframes.org", "--group", "Guests", "--group", "Interns", "--seat", "premium"]), 0)
  assert.equal(domainsCommand(t.db, ["rule", "add", "guest.paraframes.org", "--group", "Nobody", "--seat", "standard"]), 1, "an unknown group")
  assert.equal(domainsCommand(t.db, ["rule", "add", "guest.paraframes.org", "--group", "Guests", "--seat", "gold"]), 1, "an unknown seat")
  assert.equal(domainsCommand(t.db, ["rule", "add", "not a domain", "--seat", "standard"]), 1)
  assert.equal(domainsCommand(t.db, ["rule", "list"]), 0)
  assert.deepEqual(
    readSettings(t.db).domainRules.map((rule) => [rule.domain, rule.groupIds.length, rule.seat]),
    [
      ["guest.paraframes.org", 2, "premium"],
      ["intern.paraframes.org", 1, "standard"],
    ],
  )
  assert.equal(readSettings(t.db).domainRules.find((rule) => rule.domain === "intern.paraframes.org")?.groupIds[0], interns.id)
  assert.equal(domainsCommand(t.db, ["rule", "remove", "guest.paraframes.org"]), 0)
  assert.equal(domainsCommand(t.db, ["rule", "remove", "guest.paraframes.org"]), 1)
  assert.equal(domainsCommand(t.db, ["rules"]), 1)
  const actions = listAudit(t.db).filter((row) => row.action.startsWith("domain_rule.")).map((row) => [row.action, row.target, row.detail.via])
  assert.deepEqual(actions.sort(), [
    ["domain_rule.removed", "guest.paraframes.org", "cli"],
    ["domain_rule.saved", "guest.paraframes.org", "cli"],
    ["domain_rule.saved", "intern.paraframes.org", "cli"],
  ])
})
