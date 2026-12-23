import assert from "node:assert/strict"
import { test } from "node:test"
import { accountRoutes } from "../src/account-api.ts"
import { APPLE_ISSUER, APPLE_KEYS_URL, APPLE_NOTIFICATIONS_PATH, appleRoutes } from "../src/apple.ts"
import { listAudit } from "../src/events.ts"
import { getMember } from "../src/identity.ts"
import { firebaseClaims, FIREBASE_PROJECT, rsaSigner } from "./token-helpers.ts"
import { get, INTERNAL_HOST, platformSetup, PUBLIC_HOST } from "./platform-helpers.ts"

const SERVICES_ID = "com.example.seyali.web"
const APP_ID = "com.example.seyali"

function appleSetup() {
  const firebase = rsaSigner("fb-1")
  const apple = rsaSigner("apple-1")
  const certs = { [firebase.kid]: firebase.certificate() }
  let keyFetches = 0
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input) === APPLE_KEYS_URL) {
      keyFetches++
      return Response.json({ keys: [apple.jwk(), { kty: "EC", kid: "ignored", crv: "P-256", x: "x", y: "y" }] }, { headers: { "cache-control": "max-age=86400" } })
    }
    return t.network.fetcher(input, init)
  }
  const t = platformSetup({
    extra: {
      account: (platform, runtimeFor) => accountRoutes(platform, runtimeFor, { firebase: { projectId: FIREBASE_PROJECT, apiKey: "k", authDomain: "auth.example" }, certs: async () => certs, fetcher }),
      apple: (platform) => appleRoutes(platform, { clientIds: [SERVICES_ID, APP_ID], fetcher }),
    },
  })
  const post = async (body: unknown, host = PUBLIC_HOST) => {
    const response = await t.request(host, "POST", APPLE_NOTIFICATIONS_PATH, { body })
    const text = await response.text()
    return { status: response.status, text, body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text }
  }
  const notify = (event: Record<string, unknown>, claims: Record<string, unknown> = {}, signer = apple) =>
    signer.sign({ iss: APPLE_ISSUER, aud: SERVICES_ID, iat: Math.floor(Date.now() / 1000), jti: `jti-${Math.random()}`, events: JSON.stringify(event), ...claims })
  const signIn = async (uid: string, email: string, appleSub: string) => {
    const idToken = firebase.sign(firebaseClaims({ uid, email, provider: "apple.com", appleSub }))
    const response = await t.request(PUBLIC_HOST, "POST", "/account/api/session", { body: { idToken }, headers: { "x-seyali-csrf": "1" } })
    assert.equal(response.status, 200, await response.clone().text())
    const account = /seyali_account=([^;]+)/.exec(response.headers.getSetCookie().join("\n"))?.[1] ?? ""
    return account
  }
  const call = (method: string, path: string, account: string, body?: unknown) =>
    t.request(PUBLIC_HOST, method, path, { body, headers: { cookie: `seyali_account=${account}`, "x-seyali-csrf": "1" } })
  return { ...t, apple, post, notify, signIn, call, keyFetches: () => keyFetches }
}

test("Apple's server-to-server notifications are verified against Apple's keys and refuse anything else with 400", async () => {
  const t = appleSetup()
  await t.signIn("uid-a", "relay@privaterelay.appleid.example", "001.apple-a")
  const event = { type: "email-disabled", sub: "001.apple-a", email: "relay@privaterelay.appleid.example", is_private_email: "true", event_time: Date.now() }
  const stranger = rsaSigner(t.apple.kid)
  const refused: [string, unknown][] = [
    ["no payload", {}],
    ["not a JWS", { payload: "x".repeat(40) }],
    ["signed by someone else under Apple's key id", { payload: t.notify(event, {}, stranger) }],
    ["unknown key id", { payload: t.notify(event, {}, rsaSigner("other-kid")) }],
    ["another app", { payload: t.notify(event, { aud: "com.example.other" }) }],
    ["another issuer", { payload: t.notify(event, { iss: "https://appleid.apple.example" }) }],
    ["issued in the future", { payload: t.notify(event, { iat: Math.floor(Date.now() / 1000) + 3_600 }) }],
    ["unknown event", { payload: t.notify({ ...event, type: "account-merged" }) }],
    ["events not a string", { payload: t.apple.sign({ iss: APPLE_ISSUER, aud: SERVICES_ID, iat: Math.floor(Date.now() / 1000), events: event }) }],
  ]
  for (const [label, body] of refused) assert.equal((await t.post(body)).status, 400, label)
  assert.equal(t.platform.users.findByEmail("relay@privaterelay.appleid.example")?.apple_mail, null, "nothing changed")
  assert.ok(t.keyFetches() <= 2, "Apple's keys are cached")
  assert.equal((await t.post({ payload: t.notify(event) }, INTERNAL_HOST)).status, 404, "the endpoint is only on the public host")
  t.platform.close()
})

test("email-disabled and email-enabled record whether the relay address takes mail, once and in order", async () => {
  const t = appleSetup()
  await t.signIn("uid-a", "relay@privaterelay.appleid.example", "001.apple-a")
  const at = Date.now()
  const disabled = { payload: t.notify({ type: "email-disabled", sub: "001.apple-a", email: "relay@privaterelay.appleid.example", is_private_email: "true", event_time: at }) }
  const first = await t.post(disabled)
  assert.equal(first.status, 200, first.text)
  assert.equal(t.platform.users.findByEmail("relay@privaterelay.appleid.example")?.apple_mail, "disabled")
  assert.deepEqual((await t.post(disabled)).body, { ok: true, duplicate: true }, "a repeated delivery is acknowledged and ignored")
  const late = await t.post({ payload: t.notify({ type: "email-enabled", sub: "001.apple-a", event_time: at - 60_000 }) })
  assert.equal(late.status, 200)
  assert.equal(t.platform.users.findByEmail("relay@privaterelay.appleid.example")?.apple_mail, "disabled", "an older event arriving late does not win")
  assert.equal((await t.post({ payload: t.notify({ type: "email-enabled", sub: "001.apple-a", event_time: at + 60_000 }, { aud: [APP_ID] }) })).status, 200, "the App ID is an audience too")
  assert.equal(t.platform.users.findByEmail("relay@privaterelay.appleid.example")?.apple_mail, "enabled")
  assert.equal((await t.post({ payload: t.notify({ type: "email-disabled", sub: "999.nobody", event_time: at }) })).status, 200, "an unknown sub is acknowledged")
  const audit = listAudit(t.platform.platformDb).filter((entry) => entry.actor === "apple")
  assert.deepEqual(audit.map((entry) => entry.action), ["apple.relay_mail_changed", "apple.relay_mail_changed", "apple.relay_mail_changed", "apple.notification_unmatched"])
  assert.ok(audit.every((entry) => !JSON.stringify(entry).includes("privaterelay")), "the audit keeps no address")
  t.platform.close()
})

test("consent-revoked and account-delete sign the person out everywhere and start the account deletion", async () => {
  const t = appleSetup()
  const account = await t.signIn("uid-a", "leaver@apple.example", "001.leaver")
  const personal = await (await t.call("POST", "/account/api/organizations", account, { kind: "personal" })).json()
  const personalId = String(get(personal, "created"))
  const team = t.customer("teamapple")
  const member = team.colleague
  const memberUser = t.platform.users.findByEmail(member.email)
  assert.ok(memberUser)
  t.platform.users.linkApple(memberUser.id, "001.member")
  const ownerUser = t.platform.users.findByEmail(team.owner.email)
  assert.ok(ownerUser)
  t.platform.users.linkApple(ownerUser.id, "001.owner")

  const revoked = await t.post({ payload: t.notify({ type: "consent-revoked", sub: "001.leaver", event_time: Date.now() }) })
  assert.equal(revoked.status, 200, revoked.text)
  assert.equal((await t.call("GET", "/account/api/me", account)).status, 401, "the account session ended")
  assert.equal(t.platform.row(personalId)?.status, "deleted", "the personal workspace is deleted")
  assert.ok(t.platform.users.findByEmail("leaver@apple.example")?.deleted_at)


  assert.equal((await t.post({ payload: t.notify({ type: "account-delete", sub: "001.owner", event_time: Date.now() }) })).status, 200, "Apple is never refused")
  assert.equal((await t.publicCall("GET", "/api/v1/me", { bearer: team.credentials.admin })).status, 401, "even an admin key stops")
  assert.equal(getMember(team.db, team.owner.id)?.status, "suspended", "a sole owner is held for staff to hand the team over")
  assert.ok(listAudit(t.platform.platformDb).some((entry) => entry.action === "account.sole_owner_left" && entry.target === team.org.id))
  assert.equal((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).status, 200)
  assert.equal((await t.post({ payload: t.notify({ type: "account-delete", sub: "001.member", event_time: Date.now() }) })).status, 200)
  assert.equal((await t.publicCall("GET", "/v1/models", { bearer: team.colleagueKey })).status, 401, "their keys stop working")
  assert.equal(getMember(team.db, member.id), undefined, "they left the team")
  assert.equal(t.platform.row(team.org.id)?.status, "active", "the team itself stays for staff to resolve")
  t.platform.close()
})
