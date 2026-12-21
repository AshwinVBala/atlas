import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

export const now = () => Date.now()

export function newId(prefix: string) {
  return `${prefix}_${randomBytes(12).toString("base64url")}`
}

/** Key prefixes say what a secret is when it shows up in a log or a leak scanner. */
export const KEY_PREFIX = {
  personal: "atl_",
  admin: "atl_adm_",
  scim: "atl_scim_",
  session: "atl_ses_",
} as const

export type KeyKind = keyof typeof KEY_PREFIX

export function newSecret(kind: KeyKind) {
  return `${KEY_PREFIX[kind]}${randomBytes(32).toString("base64url")}`
}

export function hashSecret(secret: string) {
  return createHash("sha256").update(secret).digest("hex")
}

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
