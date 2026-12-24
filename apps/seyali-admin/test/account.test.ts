import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { z } from "zod"
import { test } from "node:test"
import { accountRoutes } from "../src/account-api.ts"
import { FIREBASE_CERTS_URL, FirebaseTokenError, googleCerts, verifyFirebaseToken, type FirebaseConfig } from "../src/firebase.ts"
import { listAudit } from "../src/events.ts"
import { createMember, issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { firebaseClaims, FIREBASE_PROJECT, rsaSigner } from "./token-helpers.ts"
import { get, items, platformSetup, PUBLIC_HOST } from "./platform-helpers.ts"

const FIREBASE: FirebaseConfig = { projectId: FIREBASE_PROJECT, apiKey: "test-api-key", authDomain: `${FIREBASE_PROJECT}.firebaseapp.example` }

function cookieFrom(response: Response, name: string) {
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";")
    const [key, value] = (pair ?? "").split("=")
    if (key === name && value) return value
  }
  return undefined
}

function accountSetup(options: { now?: () => number } = {}) {
  const signer = rsaSigner("kid-1")
  const certs = { [signer.kid]: signer.certificate() }
  const fetcher: typeof fetch = (input, init) => t.network.fetcher(input, init)
  const t = platformSetup({ ...options, extra: { account: (platform, runtimeFor) => accountRoutes(platform, runtimeFor, { firebase: FIREBASE, certs: async () => certs, fetcher }) } })
  const sent: { email: string; continueUrl: string }[] = []
  t.network.handlers.unshift((url, _init, body) => {
    if (!url.startsWith("https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode")) return undefined
    sent.push({ email: String(get(body, "email")), continueUrl: String(get(body, "continueUrl")) })
    return Response.json({ email: get(body, "email") })
  })
  const call = async (method: string, path: string, init: { account?: string; session?: string; body?: unknown; ip?: string; csrf?: boolean } = {}) => {
    const cookies = [init.account ? `seyali_account=${init.account}` : "", init.session ? `seyali_session=${init.session}` : ""].filter(Boolean).join("; ")
    const headers: Record<string, string> = { ...(cookies ? { cookie: cookies } : {}), ...(init.csrf === false ? {} : { "x-seyali-csrf": "1" }) }
    const response = await t.request(PUBLIC_HOST, method, path, { body: init.body, ip: init.ip, headers })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = text
    }
    return { status: response.status, body, text, response }
  }
  const signIn = async (claims: Parameters<typeof firebaseClaims>[0], ip?: string) => {
    const result = await call("POST", "/account/api/session", { body: { idToken: signer.sign(firebaseClaims(claims)) }, ...(ip ? { ip } : {}) })
    return { ...result, account: cookieFrom(result.response, "seyali_account") }
  }
  const enter = async (account: string, orgId: string, returnTo = "/") => {
    const result = await call("POST", "/account/api/enter", { account, body: { orgId, returnTo } })
    return { ...result, session: cookieFrom(result.response, "seyali_session") }
  }
  return { ...t, signer, certs, sent, call, signIn, enter }
}

test("the console verifies Firebase ID tokens itself: signature, project, times and verified email", async () => {
  const signer = rsaSigner("kid-a")
  const other = rsaSigner("kid-b")
  const certs = async () => ({ [signer.kid]: signer.certificate() })
  const now = Date.now()
  const good = firebaseClaims({ uid: "uid-1", email: "Person@Company.example", provider: "apple.com", appleSub: "001234.apple-sub", now })
  const identity = await verifyFirebaseToken(signer.sign(good), FIREBASE_PROJECT, certs, now)
  assert.deepEqual(
    { uid: identity.uid, email: identity.email, provider: identity.provider, appleSub: identity.appleSub },
    { uid: "uid-1", email: "person@company.example", provider: "apple.com", appleSub: "001234.apple-sub" },
  )
  const refused: [string, string][] = [
    ["another key", other.sign(good, { kid: signer.kid })],
    ["unknown kid", other.sign(good)],
    ["HS256", signer.sign(good, { alg: "HS256" })],
    ["another project's audience", signer.sign({ ...good, aud: "other-project" })],
    ["another issuer", signer.sign({ ...good, iss: "https://securetoken.google.com/other-project" })],
    ["expired", signer.sign({ ...good, exp: Math.floor(now / 1000) - 120, iat: Math.floor(now / 1000) - 3700 })],
    ["issued in the future", signer.sign({ ...good, iat: Math.floor(now / 1000) + 600 })],
    ["signed in long ago", signer.sign({ ...good, auth_time: Math.floor(now / 1000) - 3_600 })],
    ["signed in in the future", signer.sign({ ...good, auth_time: Math.floor(now / 1000) + 600 })],
    ["lasts too long", signer.sign({ ...good, exp: Math.floor(now / 1000) + 86_400 })],
    ["unverified email", signer.sign({ ...good, email_verified: false })],
    ["no email", signer.sign({ ...good, email: undefined })],
    ["no subject", signer.sign({ ...good, sub: "" })],
    ["tampered", `${signer.sign(good).split(".").slice(0, 2).join(".")}.${"A".repeat(342)}`],
    ["not a token", "abc.def"],
  ]
  for (const [label, token] of refused) await assert.rejects(verifyFirebaseToken(token, FIREBASE_PROJECT, certs, now), FirebaseTokenError, label)

  let fetches = 0
  let clock = now
  const source = googleCerts(async (url) => {
    assert.equal(String(url), FIREBASE_CERTS_URL)
    fetches++
    return Response.json({ [signer.kid]: signer.certificate() }, { headers: { "cache-control": "public, max-age=600, must-revalidate, no-transform" } })
  }, () => clock)
  await verifyFirebaseToken(signer.sign(good), FIREBASE_PROJECT, source, now)
  await verifyFirebaseToken(signer.sign(good), FIREBASE_PROJECT, source, now)
  assert.equal(fetches, 1, "certificates are cached")
  clock = now + 601_000
  await source()
  assert.equal(fetches, 2, "and fetched again when Cache-Control says they are stale")
  await assert.rejects(verifyFirebaseToken(other.sign(good), FIREBASE_PROJECT, source, now))
  assert.equal(fetches, 2, "an unknown key id within a minute of the last fetch does not fetch again")
})

test("customers sign up with Firebase, get a personal or team organization, and sign in to the console and the desktop app", async () => {
  const t = accountSetup()
  const page = await t.call("GET", "/account/sign-in?return_to=%2Fdesktop%2Fsign-in")
  assert.equal(page.status, 200)
  assert.match(page.text, /src="\/account\/ui\/sign-in\.js"/)
  assert.match(page.response.headers.get("content-security-policy") ?? "", /script-src 'self'/)
  assert.equal((await t.call("GET", "/account/ui/firebase-auth.js")).status, 200, "the Firebase SDK is served from the console")
  for (const [file, type] of [["app.css", "text/css"], ["app.js", "text/javascript"]] as const) {
    const asset = await t.call("GET", `/ui/${file}`)
    assert.equal(asset.status, 200, file)
    assert.match(asset.response.headers.get("content-type") ?? "", new RegExp(type), `${file} is served on the public host`)
  }
  assert.equal((await t.call("GET", "/ui/constructor")).status, 404)
  const bundle = readFileSync(new URL("../src/ui/vendor/firebase-auth.js", import.meta.url))
  const recorded = z.object({ version: z.string(), license: z.literal("Apache-2.0"), sha256: z.string() }).parse(JSON.parse(readFileSync(new URL("../src/ui/vendor/firebase-auth.json", import.meta.url), "utf8")))
  assert.equal(createHash("sha256").update(bundle).digest("hex"), recorded.sha256, "the bundled SDK is the one scripts/bundle-firebase.mjs records")
  assert.equal((await t.call("POST", "/account/api/session", { body: { idToken: "x".repeat(40) } })).status, 401)
  assert.equal((await t.signIn({ uid: "uid-new", email: "new@person.example", verified: false })).status, 401, "an unverified email is refused")
  const noCsrf = await t.call("POST", "/account/api/session", { body: { idToken: t.signer.sign(firebaseClaims({ uid: "u", email: "u@person.example" })) }, csrf: false })
  assert.equal(noCsrf.status, 403)

  const first = await t.signIn({ uid: "uid-new", email: "new@person.example", provider: "apple.com", appleSub: "000111.apple" })
  assert.equal(first.status, 200, first.text)
  assert.ok(first.account)
  assert.deepEqual(items(first.body, "organizations"), [])
  const user = t.platform.users.findByEmail("new@person.example")
  assert.equal(user?.firebase_uid, "uid-new")
  assert.equal(user?.apple_sub, "000111.apple", "the Apple sub is kept to match Apple's notifications")

  const personal = await t.call("POST", "/account/api/organizations", { account: first.account, body: { kind: "personal" } })
  assert.equal(personal.status, 201, personal.text)
  assert.equal((await t.call("POST", "/account/api/organizations", { account: first.account, body: { kind: "personal" } })).status, 409, "one personal workspace")
  const team = await t.call("POST", "/account/api/organizations", { account: first.account, body: { kind: "team", name: "New Team" } })
  assert.equal(team.status, 201, team.text)
  const orgs = items(team.body, "organizations").map((org) => [get(org, "kind"), get(org, "plan"), get(org, "role")])
  assert.deepEqual(orgs, [["personal", "free", "owner"], ["customer", "team", "owner"]])
  const teamId = String(get(team.body, "created"))

  const entered = await t.enter(first.account ?? "", teamId, "/desktop/sign-in?desktopScheme=seyali-agent")
  assert.equal(entered.status, 200, entered.text)
  assert.equal(get(entered.body, "redirect"), "/desktop/sign-in?desktopScheme=seyali-agent")
  assert.ok(entered.session)
  const me = await t.publicCall("GET", "/api/v1/me", { cookie: entered.session })
  assert.equal(get(me.body, "member", "email"), "new@person.example")
  assert.equal(get(me.body, "member", "role"), "owner")
  assert.deepEqual([get(me.body, "organization", "id"), get(me.body, "organization", "kind"), get(me.body, "organization", "plan")], [teamId, "customer", "team"], "the console knows which organization it shows")

  const signedOut = await t.request(PUBLIC_HOST, "GET", "/?desktopAuth=1&desktopScheme=seyali-agent")
  assert.equal(signedOut.headers.get("location"), "/desktop/sign-in?desktopScheme=seyali-agent")
  const toSignIn = await t.request(PUBLIC_HOST, "GET", "/desktop/sign-in?desktopScheme=seyali-agent")
  assert.equal(toSignIn.status, 302)
  assert.equal(toSignIn.headers.get("location"), `/account/sign-in?${new URLSearchParams({ return_to: "/desktop/sign-in?desktopScheme=seyali-agent" })}`)
  const handoff = await t.request(PUBLIC_HOST, "GET", "/desktop/sign-in?desktopScheme=seyali-agent", { cookie: entered.session })
  const html = await handoff.text()
  assert.equal(handoff.status, 200, html)
  const grant = /sgr_[A-Za-z0-9_-]+/.exec(html)?.[0] ?? ""
  assert.ok(html.includes(`seyali-agent://den-auth?grant=${grant}&amp;denBaseUrl=https%3A%2F%2F${PUBLIC_HOST}`), "the link carries the public origin")
  const exchanged = await t.publicCall("POST", "/api/den/v1/auth/desktop-handoff/exchange", { body: { grant } })
  assert.equal(exchanged.status, 200, exchanged.text)
  assert.equal(get(exchanged.body, "organization", "id"), teamId)
  const desktopKey = String(get(exchanged.body, "token"))
  assert.equal(get((await t.publicCall("GET", "/api/den/v1/me", { bearer: desktopKey })).body, "session", "activeOrganizationId"), teamId)
  assert.equal((await t.publicCall("POST", "/api/den/v1/auth/desktop-handoff/exchange", { body: { grant } })).status, 400, "a code works once")
  assert.equal((await t.publicCall("GET", "/api/den/v1/me", { bearer: desktopKey })).status, 200)
  t.platform.close()
})

test("team owners invite people, allowed domains hold, and one organization's account calls never reach another's", async () => {
  const t = accountSetup()
  const owner = await t.signIn({ uid: "uid-owner", email: "owner@team.example" })
  const team = await t.call("POST", "/account/api/organizations", { account: owner.account, body: { kind: "team", name: "Team" } })
  const teamId = String(get(team.body, "created"))
  const session = (await t.enter(owner.account ?? "", teamId)).session ?? ""
  assert.equal((await t.publicCall("PATCH", "/api/v1/settings", { cookie: session, body: { domains: ["team.example"] } })).status, 200)
  const outside = await t.call("POST", "/account/api/org/invites", { session, body: { email: "someone@elsewhere.example" } })
  assert.equal(outside.status, 403, outside.text)
  assert.match(String(get(outside.body, "error")), /Only @team\.example addresses/)
  const invited = await t.call("POST", "/account/api/org/invites", { session, body: { email: "colleague@team.example" } })
  assert.equal(invited.status, 201, invited.text)
  assert.equal(get(invited.body, "emailed"), true)
  assert.deepEqual(t.sent, [{ email: "colleague@team.example", continueUrl: `https://${PUBLIC_HOST}/account/sign-in` }], "Firebase sends the sign-in link; the console sends no mail")

  const colleague = await t.signIn({ uid: "uid-colleague", email: "colleague@team.example", provider: "google.com" })
  assert.deepEqual(items(colleague.body, "organizations").map((org) => [get(org, "id"), get(org, "role")]), [[teamId, "member"]])
  const colleagueSession = (await t.enter(colleague.account ?? "", teamId)).session ?? ""
  assert.equal((await t.call("POST", "/account/api/org/invites", { session: colleagueSession, body: { email: "x@team.example" } })).status, 403, "inviting needs members.manage")

  const other = t.customer("orgother")
  createMember(other.db, { email: "colleague@team.example" }, [])
  assert.equal((await t.enter(owner.account ?? "", other.org.id)).status, 404, "an organization you are not in is not found")
  const exported = await t.call("GET", "/account/api/org/export", { session })
  assert.equal(exported.status, 200)
  assert.ok(exported.text.includes("colleague@team.example") && !exported.text.includes(other.owner.email) && !exported.text.includes(other.org.id))
  assert.equal(get(exported.body, "organization", "id"), teamId)
  const viaKey = await t.call("GET", "/account/api/org/export", { session: other.credentials.session })
  assert.equal(get(viaKey.body, "organization", "id"), other.org.id, "each credential exports only its own organization")
  assert.equal((await t.call("DELETE", "/account/api/org", { session: other.credentials.admin })).status, 401, "an admin key is not a session")
  const mine = await t.call("GET", "/account/api/export", { account: colleague.account })
  assert.equal(mine.status, 200)
  assert.deepEqual(items(mine.body, "organizations").map((org) => get(org, "id")).sort(), [teamId, other.org.id].sort(), "an organization that added this address is a membership too")
  assert.ok(!mine.text.includes(other.owner.email) && !mine.text.includes("owner@team.example"), "the account export holds the person's own records, not other members'")

  const tooMany = []
  for (let attempt = 0; attempt < 32; attempt++) tooMany.push((await t.call("POST", "/account/api/session", { body: { idToken: "y".repeat(40) }, ip: "198.51.100.7" })).status)
  assert.ok(tooMany.slice(0, 30).every((status) => status === 401))
  assert.deepEqual(tooMany.slice(30), [429, 429], "sign-in attempts are rate limited per address")
  t.platform.close()
})

test("deleting an account or an organization signs people out now and purges after 30 days", async () => {
  let clock = Date.now()
  const t = accountSetup({ now: () => clock })
  const owner = await t.signIn({ uid: "uid-o", email: "owner@leaving.example" })
  await t.call("POST", "/account/api/organizations", { account: owner.account, body: { kind: "personal" } })
  const team = await t.call("POST", "/account/api/organizations", { account: owner.account, body: { kind: "team", name: "Leaving" } })
  const teamId = String(get(team.body, "created"))
  const personalId = String(get(items(team.body, "organizations").find((org) => get(org, "kind") === "personal"), "id"))
  const session = (await t.enter(owner.account ?? "", teamId)).session ?? ""
  await t.call("POST", "/account/api/org/invites", { session, body: { email: "stays@leaving.example" } })
  const personalSession = (await t.enter(owner.account ?? "", personalId)).session ?? ""

  const unconfirmed = await t.call("POST", "/account/api/delete-account", { account: owner.account, body: { confirm: "wrong@leaving.example" } })
  assert.equal(unconfirmed.status, 400)
  const soleOwner = await t.call("POST", "/account/api/delete-account", { account: owner.account, body: { confirm: "owner@leaving.example" } })
  assert.equal(soleOwner.status, 409, "the only owner of a team with others must hand it over first")
  clock += 11 * 60_000
  assert.equal((await t.call("POST", "/account/api/delete-account", { account: owner.account, body: { confirm: "owner@leaving.example" } })).status, 403, "deleting needs a fresh sign-in")
  clock -= 11 * 60_000

  const deletedOrg = await t.call("DELETE", "/account/api/org", { session })
  assert.equal(deletedOrg.status, 200, deletedOrg.text)
  assert.equal((await t.publicCall("GET", "/api/v1/me", { cookie: session })).status, 401, "a deleted organization's sessions stop at once")
  const deleted = await t.call("POST", "/account/api/delete-account", { account: owner.account, body: { confirm: "owner@leaving.example" } })
  assert.equal(deleted.status, 200, deleted.text)
  assert.equal((await t.publicCall("GET", "/api/v1/me", { cookie: personalSession })).status, 401)
  assert.equal(t.platform.row(personalId)?.status, "deleted")
  assert.equal((await t.call("GET", "/account/api/me", { account: owner.account })).status, 401, "the account session ended")
  assert.equal((await t.signIn({ uid: "uid-o", email: "owner@leaving.example" })).status, 403, "a deleted account cannot sign in during the 30 days")
  clock += 31 * 86_400_000
  t.platform.purgeDue()
  assert.equal(t.platform.users.findByEmail("owner@leaving.example"), undefined, "purged after 30 days")
  assert.equal(t.platform.row(personalId)?.purged_at, clock)
  const actions = listAudit(t.platform.platformDb).map((entry) => entry.action)
  for (const action of ["account.signed_in", "organization.created", "organization.deleted", "user.deleted", "user.purged", "organization.purged"]) assert.ok(actions.includes(action), action)
  t.platform.close()
})

test("the internal organization's keys and staff never sign in through the public account pages", async () => {
  const t = accountSetup()
  const staff = t.owner
  assert.ok(staff)
  const session = issueKey(t.internalDb, { memberId: staff.id, kind: "session", name: "web" }).secret
  assert.equal((await t.call("GET", "/account/api/org/export", { session })).status, 401)
  assert.equal((await t.call("POST", "/account/api/org/invites", { session, body: { email: "a@paraframes.example" } })).status, 401)
  const signedIn = await t.signIn({ uid: "uid-staff", email: staff.email })
  assert.equal(signedIn.status, 200)
  assert.deepEqual(items(signedIn.body, "organizations"), [], "a staff member's internal membership is not offered on the public host")
  assert.equal((await t.enter(signedIn.account ?? "", "org_seyali")).status, 404)
  updateSettings(t.internalDb, { orgName: "ParaFrames" })
  assert.equal((await t.internalCall("GET", "/account/sign-in")).status, 404)
  t.platform.close()
})
