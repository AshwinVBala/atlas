import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"

function length(size: number) {
  if (size < 0x80) return Buffer.from([size])
  const bytes: number[] = []
  for (let left = size; left > 0; left = Math.floor(left / 256)) bytes.unshift(left % 256)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

const tlv = (tag: number, ...content: Buffer[]) => {
  const body = Buffer.concat(content)
  return Buffer.concat([Buffer.from([tag]), length(body.length), body])
}
const sequence = (...content: Buffer[]) => tlv(0x30, ...content)
const integer = (value: Buffer) => tlv(0x02, value[0] !== undefined && value[0] >= 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value)
const SHA256_WITH_RSA = sequence(Buffer.from("06092a864886f70d01010b", "hex"), Buffer.from("0500", "hex"))
const COMMON_NAME = Buffer.from("0603550403", "hex")

function utcTime(at: Date) {
  const pad = (value: number) => String(value).padStart(2, "0")
  const text = `${pad(at.getUTCFullYear() % 100)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}Z`
  return tlv(0x17, Buffer.from(text, "ascii"))
}

export function selfSignedCertificate(publicKey: KeyObject, privateKey: KeyObject, name = "securetoken.test") {
  const subject = sequence(tlv(0x31, sequence(COMMON_NAME, tlv(0x0c, Buffer.from(name, "utf8")))))
  const now = Date.now()
  const tbs = sequence(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(randomBytes(8)),
    SHA256_WITH_RSA,
    subject,
    sequence(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 30 * 86_400_000))),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
  )
  const signature = sign("RSA-SHA256", tbs, privateKey)
  const der = sequence(tbs, SHA256_WITH_RSA, tlv(0x03, Buffer.from([0]), signature))
  const lines = der.toString("base64").match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`
}

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

export function rsaSigner(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return {
    kid,
    publicKey,
    certificate: () => selfSignedCertificate(publicKey, privateKey),
    jwk: () => ({ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }),
    sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
      const head = part({ alg: "RS256", kid, typ: "JWT", ...header })
      const body = part(claims)
      return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`
    },
  }
}

export type RsaSigner = ReturnType<typeof rsaSigner>

export const FIREBASE_PROJECT = "seyali-test"

export function firebaseClaims(input: { uid: string; email: string; verified?: boolean; provider?: string; appleSub?: string; now?: number; authAgeS?: number }) {
  const now = Math.floor((input.now ?? Date.now()) / 1000)
  const identities: Record<string, string[]> = { email: [input.email] }
  if (input.appleSub) identities["apple.com"] = [input.appleSub]
  return {
    iss: `https://securetoken.google.com/${FIREBASE_PROJECT}`,
    aud: FIREBASE_PROJECT,
    sub: input.uid,
    user_id: input.uid,
    iat: now,
    exp: now + 3600,
    auth_time: now - (input.authAgeS ?? 5),
    email: input.email,
    email_verified: input.verified ?? true,
    firebase: { sign_in_provider: input.provider ?? "password", identities },
  }
}
