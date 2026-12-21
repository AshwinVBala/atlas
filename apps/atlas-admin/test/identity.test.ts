import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { setup, type Setup } from "./helpers.ts"

const ISSUER = "https://idp.test"
const PUBLIC_URL = "https://atlas.paraframes.org"

function fakeIdp(t: Setup) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }
  const state = { challenge: "", nonce: "", email: "dev@paraframes.org", verified: true as boolean | string, tokenNonce: undefined as string | undefined }
  const idToken = () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1" })).toString("base64url")
    const payload = Buffer.from(
      JSON.stringify({ iss: ISSUER, aud: "atlas-console", exp: Math.floor(Date.now() / 1000) + 300, nonce: state.tokenNonce ?? state.nonce, email: state.email, email_verified: state.verified, name: "Dev Person" }),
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
  updateSettings(t.db, { sso: { issuer: ISSUER, clientId: "atlas-console", clientSecret: "client-secret", publicUrl: PUBLIC_URL } })

  const signIn = async (returnTo = "/members") => {
    const login = await t.app.request(`/auth/login?return_to=${encodeURIComponent(returnTo)}`, {}, { incoming: { socket: { remoteAddress: "10.0.0.1" } } })
    assert.equal(login.status, 302)
    const authorize = new URL(login.headers.get("location") ?? "")
    state.challenge = authorize.searchParams.get("code_challenge") ?? ""
    state.nonce = authorize.searchParams.get("nonce") ?? ""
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
  const created = await t.app.request("/api/v1/me/keys", { method: "POST", headers: { cookie, "x-atlas-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ name: "laptop" }) })
  assert.equal(created.status, 201)
  const { secret } = (await created.json()) as { secret: string }
  assert.equal((await t.guard(secret, "/models")).status, 200, "the self-service key works with Atlas Guard")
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
