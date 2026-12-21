import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

export const now = () => Date.now()

export function newId(prefix: string) {
  return `${prefix}_${randomBytes(12).toString("base64url")}`
}

export const KEY_PREFIX = {
  personal: "sey_",
  admin: "sey_adm_",
  scim: "sey_scim_",
  session: "sey_ses_",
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
