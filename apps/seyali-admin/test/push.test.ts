import assert from "node:assert/strict"
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { record } from "../src/json.ts"
import { apnsJwt, APNS_JWT_REUSE_MS, createPushService, pushPayload, type ApnsRequest, type ApnsResponse } from "../src/push.ts"
import { updateSettings } from "../src/settings.ts"
import { automationSetup } from "./helpers.ts"

const KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const RSA = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const MOBILE = { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: KEY }

function decode(part: string | undefined) {
  return record(JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")))
}

test("the APNs token is an ES256 JWT with the key ID and team, signed with the .p8 key", () => {
  const at = Date.parse("2026-12-22T10:00:00Z")
  const token = apnsJwt(MOBILE, at)
  const [header, claims, signature] = token.split(".")
  assert.deepEqual(decode(header), { alg: "ES256", kid: "KEY1234567" })
  assert.deepEqual(decode(claims), { iss: "TEAM123456", iat: at / 1000 })
  assert.equal(Buffer.from(signature ?? "", "base64url").length, 64, "ES256 signatures are the 64-byte r||s form Apple expects")
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key: createPublicKey(KEY), dsaEncoding: "ieee-p1363" }, Buffer.from(signature ?? "", "base64url")))
})

test("one token is reused for 50 minutes, and Apple's 410 and BadDeviceToken remove the device", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  updateSettings(t.db, { mobileApp: MOBILE })
  const tokens = { gone: "a1".repeat(32), bad: "b2".repeat(32), good: "c3".repeat(32), muted: "d4".repeat(32) }
  for (const [name, token] of Object.entries(tokens)) {
    const registered = await t.den("/v1/push/devices", dev.key, { body: { token, environment: name === "good" ? "production" : "sandbox", name } })
    assert.equal(registered.status, 201)
    assert.equal(registered.body.device.tokenSuffix, token.slice(-8), "the full token is never returned")
  }
  const listed = (await t.den("/v1/push/devices", dev.key)).body.devices
  const muted = listed.find((device: { name: string }) => device.name === "muted")
  assert.equal((await t.den(`/v1/push/devices/${muted.id}`, dev.key, { method: "PATCH", body: { enabled: false } })).body.device.enabled, false)

  let at = Date.parse("2026-12-22T10:00:00Z")
  const sent: ApnsRequest[] = []
  const replies: Record<string, ApnsResponse> = { [tokens.gone]: { status: 410, reason: "Unregistered" }, [tokens.bad]: { status: 400, reason: "BadDeviceToken" } }
  const push = createPushService(t.db, {
    now: () => at,
    transport: async (request) => {
      sent.push(request)
      return replies[request.path.slice("/3/device/".length)] ?? { status: 200, reason: null }
    },
  })
  const result = await push.send(dev.record.id, { kind: "failed", sessionRef: "srf_abc", computerId: "runner-dev-mac" })
  assert.deepEqual(result, { sent: 1, removed: 2, failed: 0, reason: null })
  assert.deepEqual(sent.map((request) => request.host).sort(), ["api.push.apple.com", "api.sandbox.push.apple.com", "api.sandbox.push.apple.com"], "each device goes to the environment it registered with")
  assert.ok(!sent.some((request) => request.path.endsWith(tokens.muted)), "a muted device gets nothing")
  const request = sent.find((item) => item.path.endsWith(tokens.good))
  assert.deepEqual(
    [request?.headers["apns-topic"], request?.headers["apns-push-type"], request?.headers["apns-collapse-id"]],
    ["org.paraframes.seyali-agent.ios", "alert", "srf_abc"],
  )
  assert.deepEqual(JSON.parse(request?.body ?? "{}"), pushPayload({ kind: "failed", sessionRef: "srf_abc", computerId: "runner-dev-mac" }))
  assert.deepEqual((await t.den("/v1/push/devices", dev.key)).body.devices.map((device: { name: string }) => device.name).sort(), ["good", "muted"])

  const first = request?.headers.authorization
  at += APNS_JWT_REUSE_MS - 1_000
  await push.send(dev.record.id, { kind: "finished", sessionRef: "srf_abc", computerId: "runner-dev-mac" })
  assert.equal(sent.at(-1)?.headers.authorization, first, "the token is reused inside 50 minutes")
  at += 2_000
  await push.send(dev.record.id, { kind: "finished", sessionRef: "srf_abc", computerId: "runner-dev-mac" })
  assert.notEqual(sent.at(-1)?.headers.authorization, first, "and signed again after")

  const other = t.member("other@paraframes.org")
  const muteOther = await t.den(`/v1/push/devices/${muted.id}`, other.key, { method: "DELETE" })
  assert.deepEqual([muteOther.status, muteOther.body.error], [404, "unknown_device"], "nobody can touch another person's devices")
  assert.equal((await t.den(`/v1/push/devices/${muted.id}`, dev.key, { method: "DELETE" })).status, 204)
})

test("the payload has the generic alert, a thread per session, and only opaque ids", () => {
  const payload = pushPayload({ kind: "permission", sessionRef: "srf_xyz", computerId: "runner-1" })
  assert.deepEqual(payload, {
    aps: { alert: { title: "Seyali Agent", body: "A session needs your approval" }, sound: "default", "thread-id": "srf_xyz" },
    sessionRef: "srf_xyz",
    computerId: "runner-1",
    kind: "permission",
  })
  assert.equal(pushPayload({ kind: "failed", sessionRef: null, computerId: null }).aps.alert.body, "A session failed")
})

test("the mobile app settings keep the .p8 key secret, and the test says what is missing", async () => {
  const t = automationSetup()
  const empty = record(await (await t.admin("POST", "/mobile-app/test")).json())
  assert.deepEqual([empty.ok, empty.message], [false, "Fill in the Team ID, Key ID and .p8 key first."])
  const refused = await t.admin("PATCH", "/settings", { mobileApp: { privateKey: RSA } })
  assert.equal(refused.status, 400, "only an Apple P-256 key is accepted")
  const saved = record(await (await t.admin("PATCH", "/settings", { mobileApp: { ...MOBILE, environment: "sandbox" } })).json())
  assert.deepEqual(saved.mobileApp, { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: "set", bundleId: "org.paraframes.seyali-agent.ios", environment: "sandbox" })
  assert.doesNotMatch(JSON.stringify(record(await (await t.admin("GET", "/settings")).json())), /PRIVATE KEY/)

  const noPhone = record(await (await t.admin("POST", "/mobile-app/test")).json())
  assert.equal(noPhone.ok, false)
  assert.match(String(noPhone.message), /no iPhone registered/)

  const ownerKey = issueKey(t.db, { memberId: t.owner.id, kind: "personal", name: "iPhone" }).secret
  await t.den("/v1/push/devices", ownerKey, { body: { token: "ee".repeat(32) } })
  const ok = record(await (await t.admin("POST", "/mobile-app/test")).json())
  assert.deepEqual([ok.ok, ok.message], [true, "Sent to 1 device."])
  assert.equal(t.pushed.at(-1)?.host, "api.sandbox.push.apple.com", "a device without its own environment uses the console's")
  assert.equal(JSON.parse(t.pushed.at(-1)?.body ?? "{}").aps.alert.body, "Notifications from Seyali work")

  t.apnsReplies.set("ee".repeat(32), { status: 403, reason: "InvalidProviderToken" })
  const bad = record(await (await t.admin("POST", "/mobile-app/test")).json())
  assert.equal(bad.ok, false)
  assert.match(String(bad.message), /InvalidProviderToken/)
  const member = t.member("viewer@paraframes.org")
  const memberAdminKey = issueKey(t.db, { memberId: member.record.id, kind: "admin", name: "x" }).secret
  assert.equal((await t.admin("POST", "/mobile-app/test", undefined, memberAdminKey)).status, 403)
  assert.equal((await t.admin("PATCH", "/settings", { mobileApp: { teamId: "OTHER12345" } }, memberAdminKey)).status, 403)
})
