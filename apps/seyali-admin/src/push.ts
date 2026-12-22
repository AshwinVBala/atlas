import { createHash, createPrivateKey, sign } from "node:crypto"
import { connect } from "node:http2"
import { z } from "zod"
import type { Db } from "./db.ts"
import type { Authenticated, Member } from "./identity.ts"
import { newId, now } from "./ids.ts"
import { many, one, parseJson } from "./json.ts"
import { readSettings, type Settings } from "./settings.ts"

export const APNS_HOSTS = { production: "api.push.apple.com", sandbox: "api.sandbox.push.apple.com" } as const
export const APNS_JWT_REUSE_MS = 50 * 60_000
export const PUSH_TITLE = "Seyali Agent"
const APNS_TIMEOUT_MS = 10_000
const NOTIFICATION_LIFETIME_MS = 24 * 60 * 60_000
const GONE_REASONS = new Set(["BadDeviceToken", "Unregistered"])

export type PushKind = "permission" | "question" | "finished" | "failed" | "test"
export type PushEnvironment = "sandbox" | "production"
export type PushIntent = { kind: PushKind; sessionRef: string | null; computerId: string | null }

export const PUSH_BODIES: Record<PushKind, string> = {
  permission: "A session needs your approval",
  question: "A session has a question for you",
  finished: "A session finished",
  failed: "A session failed",
  test: "Notifications from Seyali work",
}

export type ApnsRequest = { host: string; path: string; headers: Record<string, string>; body: string }
export type ApnsResponse = { status: number; reason: string | null }
export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResponse>
export type PushResult = { sent: number; removed: number; failed: number; reason: string | null }

const DeviceRow = z.object({
  id: z.string(),
  member_id: z.string(),
  key_id: z.string(),
  platform: z.literal("ios"),
  environment: z.enum(["sandbox", "production"]),
  token: z.string(),
  name: z.string(),
  enabled: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type DeviceRecord = z.infer<typeof DeviceRow>
const AdminDeviceRow = DeviceRow.extend({ email: z.string() })
const ReasonBody = z.object({ reason: z.string() })

export const deviceInputSchema = z.object({
  token: z.string().trim().regex(/^[0-9a-fA-F]{64,200}$/, "An APNs device token is 64 or more hexadecimal characters"),
  platform: z.literal("ios").default("ios"),
  environment: z.enum(["sandbox", "production"]).optional(),
  name: z.string().trim().max(80).default(""),
  enabled: z.boolean().default(true),
})
export const devicePatchSchema = z.object({ name: z.string().trim().max(80).optional(), enabled: z.boolean().optional() })

export function deviceJson(row: DeviceRecord) {
  return {
    id: row.id,
    platform: row.platform,
    environment: row.environment,
    name: row.name,
    enabled: row.enabled === 1,
    tokenSuffix: row.token.slice(-8),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function registerDevice(db: Db, auth: Authenticated, input: z.infer<typeof deviceInputSchema>) {
  const at = now()
  const token = input.token.toLowerCase()
  const environment = input.environment ?? readSettings(db).mobileApp.environment
  const existing = one(DeviceRow, db.prepare("SELECT * FROM push_devices WHERE token = ?").get(token))
  const id = existing?.id ?? newId("dev")
  if (existing)
    db.prepare("UPDATE push_devices SET member_id = ?, key_id = ?, environment = ?, name = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
      auth.member.id, auth.key.id, environment, input.name, input.enabled ? 1 : 0, at, id,
    )
  else
    db.prepare(
      "INSERT INTO push_devices (id, member_id, key_id, platform, environment, token, name, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, auth.member.id, auth.key.id, input.platform, environment, token, input.name, input.enabled ? 1 : 0, at, at)
  return mustDevice(db, id)
}

function mustDevice(db: Db, id: string) {
  const row = one(DeviceRow, db.prepare("SELECT * FROM push_devices WHERE id = ?").get(id))
  if (!row) throw new Error("The device was not saved")
  return row
}

export function memberDevices(db: Db, memberId: string) {
  return many(DeviceRow, db.prepare("SELECT * FROM push_devices WHERE member_id = ? ORDER BY created_at").all(memberId))
}

export function ownDevice(db: Db, memberId: string, id: string) {
  return one(DeviceRow, db.prepare("SELECT * FROM push_devices WHERE id = ? AND member_id = ?").get(id, memberId))
}

export function updateDevice(db: Db, device: DeviceRecord, patch: z.infer<typeof devicePatchSchema>) {
  db.prepare("UPDATE push_devices SET name = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
    patch.name ?? device.name,
    patch.enabled === undefined ? device.enabled : patch.enabled ? 1 : 0,
    now(),
    device.id,
  )
  return mustDevice(db, device.id)
}

export function removeDevice(db: Db, id: string) {
  return Number(db.prepare("DELETE FROM push_devices WHERE id = ?").run(id).changes) > 0
}

export function allDevices(db: Db) {
  return many(AdminDeviceRow, db.prepare("SELECT d.*, m.email FROM push_devices d JOIN members m ON m.id = d.member_id ORDER BY m.email, d.created_at").all()).map(
    (row) => ({ ...deviceJson(row), memberId: row.member_id, email: row.email }),
  )
}

function forgetSignedOutDevices(db: Db, memberId: string, at: number) {
  db.prepare(
    `DELETE FROM push_devices WHERE member_id = ? AND key_id NOT IN (
       SELECT k.id FROM keys k JOIN members m ON m.id = k.member_id
       WHERE k.member_id = ? AND m.status = 'active' AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND k.created_at >= m.signed_out_at)`,
  ).run(memberId, memberId, at)
}

type ApnsConfig = { teamId: string; keyId: string; privateKey: string; bundleId: string }

export function apnsConfig(settings: Settings): ApnsConfig | null {
  const { teamId, keyId, privateKey, bundleId } = settings.mobileApp
  return teamId && keyId && privateKey ? { teamId, keyId, privateKey, bundleId } : null
}

const base64url = (value: string) => Buffer.from(value).toString("base64url")

export function apnsJwt(config: Pick<ApnsConfig, "teamId" | "keyId" | "privateKey">, at: number) {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }))
  const claims = base64url(JSON.stringify({ iss: config.teamId, iat: Math.floor(at / 1000) }))
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: createPrivateKey(config.privateKey), dsaEncoding: "ieee-p1363" })
  return `${header}.${claims}.${signature.toString("base64url")}`
}

export function pushPayload(intent: PushIntent) {
  return {
    aps: {
      alert: { title: PUSH_TITLE, body: PUSH_BODIES[intent.kind] },
      sound: "default",
      ...(intent.sessionRef ? { "thread-id": intent.sessionRef } : {}),
    },
    sessionRef: intent.sessionRef,
    computerId: intent.computerId,
    kind: intent.kind,
  }
}

function reasonOf(body: string) {
  if (!body) return null
  try {
    const parsed = ReasonBody.safeParse(parseJson(body))
    return parsed.success ? parsed.data.reason : null
  } catch {
    return null
  }
}

export const http2Transport: ApnsTransport = (request) =>
  new Promise((resolve, reject) => {
    const session = connect(`https://${request.host}`)
    const fail = (error: unknown) => {
      session.destroy()
      reject(error)
    }
    session.once("error", fail)
    const stream = session.request({ ":method": "POST", ":path": request.path, ...request.headers })
    let status = 0
    let body = ""
    stream.setEncoding("utf8")
    stream.setTimeout(APNS_TIMEOUT_MS, () => fail(new Error("APNs did not answer in time")))
    stream.on("response", (headers) => {
      status = Number(headers[":status"])
    })
    stream.on("data", (chunk: string) => {
      body += chunk
    })
    stream.once("end", () => {
      session.close()
      resolve({ status, reason: reasonOf(body) })
    })
    stream.once("error", fail)
    stream.end(request.body)
  })

export type PushOptions = { transport?: ApnsTransport; now?: () => number; onError?: (error: unknown) => void }

export function createPushService(db: Db, options: PushOptions = {}) {
  const transport = options.transport ?? http2Transport
  const clock = options.now ?? now
  const inflight = new Set<Promise<unknown>>()
  let signed: { fingerprint: string; token: string; at: number } | null = null

  const bearer = (config: ApnsConfig, at: number) => {
    const fingerprint = createHash("sha256").update(`${config.teamId}\0${config.keyId}\0${config.privateKey}`).digest("hex")
    if (signed && signed.fingerprint === fingerprint && at - signed.at < APNS_JWT_REUSE_MS) return signed.token
    signed = { fingerprint, token: apnsJwt(config, at), at }
    return signed.token
  }

  const send = async (memberId: string, intent: PushIntent): Promise<PushResult> => {
    const result: PushResult = { sent: 0, removed: 0, failed: 0, reason: null }
    const config = apnsConfig(readSettings(db))
    if (!config) return { ...result, reason: "not_configured" }
    forgetSignedOutDevices(db, memberId, clock())
    const devices = memberDevices(db, memberId).filter((device) => device.enabled === 1)
    const body = JSON.stringify(pushPayload(intent))
    for (const device of devices) {
      const at = clock()
      const headers: Record<string, string> = {
        authorization: `bearer ${bearer(config, at)}`,
        "apns-topic": config.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor((at + NOTIFICATION_LIFETIME_MS) / 1000)),
        ...(intent.sessionRef ? { "apns-collapse-id": intent.sessionRef } : {}),
      }
      let response: ApnsResponse
      try {
        response = await transport({ host: APNS_HOSTS[device.environment], path: `/3/device/${device.token}`, headers, body })
      } catch (error) {
        options.onError?.(error)
        result.failed += 1
        result.reason = "unreachable"
        continue
      }
      if (response.status === 200) {
        result.sent += 1
        continue
      }
      if (response.status === 410 || (response.status === 400 && response.reason !== null && GONE_REASONS.has(response.reason))) {
        removeDevice(db, device.id)
        result.removed += 1
        continue
      }
      if (response.status === 403) signed = null
      result.failed += 1
      result.reason = response.reason ?? `status_${response.status}`
    }
    return result
  }

  return {
    send,
    notify(memberId: string, intent: PushIntent) {
      const work = send(memberId, intent).catch((error: unknown) => options.onError?.(error))
      inflight.add(work)
      void work.finally(() => inflight.delete(work))
    },
    async test(member: Member) {
      if (!apnsConfig(readSettings(db))) return { ok: false, message: "Fill in the Team ID, Key ID and .p8 key first.", result: null }
      if (!memberDevices(db, member.id).some((device) => device.enabled === 1))
        return { ok: false, message: "You have no iPhone registered. Sign in to the Seyali Agent app on your iPhone, allow notifications, then try again.", result: null }
      const result = await send(member.id, { kind: "test", sessionRef: null, computerId: null })
      const ok = result.sent > 0
      const message = ok
        ? `Sent to ${result.sent} device${result.sent === 1 ? "" : "s"}.`
        : result.removed > 0
          ? "Apple no longer knows your device. Open the Seyali Agent app on your iPhone so it registers again."
          : `Apple refused the notification: ${result.reason ?? "unknown reason"}. Check the Team ID, Key ID, key, bundle ID and environment.`
      return { ok, message, result }
    },
    async settled() {
      while (inflight.size) await Promise.allSettled([...inflight])
    },
  }
}

export type PushService = ReturnType<typeof createPushService>
