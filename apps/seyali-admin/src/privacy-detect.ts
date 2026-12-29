import { isRecord } from "./json.ts"

export const KINDS = ["secret", "placeholder", "email", "card", "iban", "ssn", "phone", "user", "ip", "host", "name"] as const
export type Kind = (typeof KINDS)[number]

export const LABELS: Record<Kind, string> = {
  secret: "SECRET",
  placeholder: "PLACEHOLDER",
  email: "EMAIL",
  card: "CARD",
  iban: "IBAN",
  ssn: "SSN",
  phone: "PHONE",
  user: "USER",
  ip: "IP",
  host: "HOST",
  name: "NAME",
}

const SECRET = KINDS.indexOf("secret")
const PLACEHOLDER = KINDS.indexOf("placeholder")
const EMAIL = KINDS.indexOf("email")
const CARD = KINDS.indexOf("card")
const IBAN = KINDS.indexOf("iban")
const SSN = KINDS.indexOf("ssn")
const PHONE = KINDS.indexOf("phone")
const USER = KINDS.indexOf("user")
const IP = KINDS.indexOf("ip")
const HOST = KINDS.indexOf("host")
const NAME = KINDS.indexOf("name")

export interface DetectRequest {
  segments: string[]
  keys?: string[]
  personal: boolean
  names: string[]
}

export function parseDetectRequest(value: unknown): DetectRequest | undefined {
  if (!isRecord(value)) return undefined
  const { segments, keys, personal, names } = value
  if (!Array.isArray(segments) || !segments.every((item) => typeof item === "string")) return undefined
  if (!Array.isArray(names) || !names.every((item) => typeof item === "string")) return undefined
  if (keys !== undefined && (!Array.isArray(keys) || keys.length !== segments.length || !keys.every((item) => typeof item === "string"))) return undefined
  if (typeof personal !== "boolean") return undefined
  return {
    segments: segments.filter((item) => typeof item === "string"),
    keys: Array.isArray(keys) ? keys.filter((item) => typeof item === "string") : undefined,
    personal,
    names: names.filter((item) => typeof item === "string"),
  }
}

interface Span {
  start: number
  end: number
  kind: number
}

const BASE64_MEDIA = /data:[\w.+-]{1,64}\/[\w.+-]{1,128}(?:;[\w.+-]{1,64}=[\w.+-]{1,128}){0,4};base64,([A-Za-z0-9+/=\r\n]{16,})/dg

export function maskMedia(text: string) {
  let out = ""
  let last = 0
  for (const match of text.matchAll(BASE64_MEDIA)) {
    const range = match.indices?.[1]
    if (!range) continue
    out += text.slice(last, range[0]) + " ".repeat(range[1] - range[0])
    last = range[1]
  }
  return last === 0 ? text : out + text.slice(last)
}

const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?)-----/g

function pemBlocks(text: string, add: (start: number, end: number, kind: number) => void) {
  const begin = new RegExp(PEM_BEGIN)
  for (let match = begin.exec(text); match; match = begin.exec(text)) {
    const closing = `-----END ${match[1] ?? ""}-----`
    const found = text.indexOf(closing, match.index)
    const end = found === -1 ? text.length : found + closing.length
    add(match.index, end, SECRET)
    if (found === -1) return
    begin.lastIndex = end
  }
}

const HAS_DIGIT = /\d/

const TOKENS: { pattern: RegExp; digit: boolean }[] = [
  { pattern: /(?<![\w-])sk-[A-Za-z0-9_-]{20,400}(?![\w-])/g, digit: true },
  { pattern: /(?<![\w-])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,250}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])github_pat_[A-Za-z0-9_]{30,250}(?![\w-])/g, digit: false },
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, digit: false },
  { pattern: /(?<![\w-])(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,250}(?![\w-])/g, digit: true },
  { pattern: /(?<![\w-])AIza[0-9A-Za-z_-]{35}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,250}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])whsec_[A-Za-z0-9]{20,250}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])sey_[A-Za-z0-9_-]{40,64}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])glpat-[A-Za-z0-9_-]{20,250}(?:\.[A-Za-z0-9_-]{2,250}){0,4}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])hf_[A-Za-z0-9]{30,40}(?![\w-])/g, digit: false },
  { pattern: /(?<![\w-])eyJ[A-Za-z0-9_-]{8,4000}\.eyJ[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{0,4000}(?![\w-])/g, digit: false },
]

const BEARER = /(?<![\w-])bearer[ \t]{1,4}([A-Za-z0-9._~+/-]{12,4000}=*)/dgi
const AUTHORIZATION = /(?<![\w-])(?:proxy-)?authorization(?:\\?["'])?[ \t]{0,4}[:=][ \t]{0,4}(?:\\?["'])?(?:(?:bearer|basic|token|digest|bot|apikey|key)[ \t]{1,4})?([^\s"'\\,;]{6,4000})/dgi
const URL_PASSWORD = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,30}:\/\/[^\s:/@"'<>]{0,256}:([^\s/@"'<>]{1,512})@/dg
const SECRET_WORDS = String.raw`password|passwd|passphrase|pwd|[_.-]pass|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|secret[_-]?key(?:[_-]?base)?`
const QUOTED = String.raw`"((?:[^"\\\r\n]|\\.){1,1024})"|'((?:[^'\\\r\n]|\\.){1,1024})'`
const ESCAPED = String.raw`\\"((?:[^"\\\r\n]|\\\\(?:[^"\\\r\n]|\\"|\\\\)){1,1024})\\"`
const ASSIGNMENT = new RegExp(
  String.raw`(?<![A-Za-z0-9_$.-])(?:\\?["'])?([A-Za-z0-9_.-]{0,40}?(?:${SECRET_WORDS}))(?:\\?["'])?([ \t]{0,4}(?::=|=>|=|:)[ \t]{0,4})(?:${QUOTED}|${ESCAPED}|` +
    String.raw`\x60([^\x60\\\r\n]{1,1024})\x60|([^\s"'\x60,;&{}()[\]<>]{1,256}))`,
  "dgi",
)
const FLAG = new RegExp(String.raw`(?<![\w-])--?([\w-]{0,40}?(?:${SECRET_WORDS}))(=|[ \t]{1,4})(?:${QUOTED}|([^\s"'\x60;&|<>(){}[\],-][^\s"'\x60;&|<>(){}[\],]{0,255}))`, "dgi")
const SECRET_NAME = new RegExp(String.raw`^[A-Za-z0-9_. -]{0,60}?(?:${SECRET_WORDS})$`, "i")
const AUTHORIZATION_NAME = /^(?:proxy-)?authorization$/i
const AUTHORIZATION_SCHEME = /^(?:bearer|basic|token|digest|bot|apikey|key)[ \t]{1,4}/i
const DIRECTORY_NAMES = new Set(["PWD", "OLDPWD"])
const FLAG_WORDS = new Set(["flag", "option", "options", "argument", "arg", "parameter", "param", "value", "field", "is", "was", "and", "or", "with", "for", "from", "the", "when", "if", "instead", "only", "on", "in", "of", "as"])

function secretName(key: string) {
  return key.length <= 100 && !DIRECTORY_NAMES.has(key) && SECRET_NAME.test(key)
}

const SCHEMES = new Set(["bearer", "basic", "token", "digest", "bot", "apikey", "key"])
const KEYWORDS = new Set([
  "null",
  "none",
  "nil",
  "undefined",
  "true",
  "false",
  "string",
  "str",
  "number",
  "int",
  "integer",
  "bool",
  "boolean",
  "any",
  "object",
  "required",
  "optional",
  "redacted",
  "[redacted]",
  "hidden",
  "example",
  "secret",
  "password",
  "token",
])
const REFERENCE = /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%\(?[A-Za-z_]*\)?s?|%[A-Za-z_][A-Za-z0-9_]*%|\{\{.*\}\}|<[^>]*>|(?:process\.env|os\.environ|import\.meta\.env|env)\b.*)$/
const TEMPLATE = /\$\{|\{\{/
const REPEATED = /^(.)\1*$/
const BARE_NAME = /^[A-Za-z_$][A-Za-z_$]*$/
const MEMBER_CHAIN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/
const ENV_KEY = /^[A-Z0-9_]+$/
const PLACEHOLDER_WORDS = /^(?:your|my|insert|replace|enter)[-_ ]/i

function referenceOrPlaceholder(value: string) {
  const trimmed = value.trim()
  if (trimmed.length < 3) return true
  if (REFERENCE.test(trimmed) || TEMPLATE.test(trimmed) || REPEATED.test(trimmed) || PLACEHOLDER_WORDS.test(trimmed)) return true
  return KEYWORDS.has(trimmed.toLowerCase())
}

const LINE_LOOKAROUND = 16

function startsLine(text: string, at: number) {
  for (let back = at - 1; back >= Math.max(0, at - LINE_LOOKAROUND); back--) {
    const char = text[back]
    if (char === "\n") return true
    if (char !== " " && char !== "\t" && char !== "-") return false
  }
  return at <= LINE_LOOKAROUND
}

function endsLine(text: string, at: number) {
  for (let ahead = at; ahead < Math.min(text.length, at + LINE_LOOKAROUND); ahead++) {
    const char = text[ahead]
    if (char === "\n" || char === "\r") return true
    if (char !== " " && char !== "\t") return false
  }
  return at + LINE_LOOKAROUND >= text.length
}

type Assignment = { value: string; quoted: boolean; key: string; separator: string; ownLine: boolean }

function assignedSecret({ value, quoted, key, separator, ownLine }: Assignment) {
  if (referenceOrPlaceholder(value)) return false
  if (quoted) return true
  if (MEMBER_CHAIN.test(value)) return false
  if (!BARE_NAME.test(value)) return true
  if (separator === "=" && ENV_KEY.test(key)) return true
  return ownLine && (separator === "=" || separator.trim() === ":")
}

function secrets(text: string, add: (start: number, end: number, kind: number) => void) {
  pemBlocks(text, add)
  for (const { pattern, digit } of TOKENS)
    for (const match of text.matchAll(pattern)) if (!digit || HAS_DIGIT.test(match[0])) add(match.index, match.index + match[0].length, SECRET)
  for (const match of text.matchAll(BEARER)) {
    const range = match.indices?.[1]
    if (range && HAS_DIGIT.test(match[1] ?? "")) add(range[0], range[1], SECRET)
  }
  for (const match of text.matchAll(AUTHORIZATION)) {
    const range = match.indices?.[1]
    const value = match[1] ?? ""
    if (range && !SCHEMES.has(value.toLowerCase()) && !referenceOrPlaceholder(value)) add(range[0], range[1], SECRET)
  }
  for (const match of text.matchAll(URL_PASSWORD)) {
    const range = match.indices?.[1]
    if (range && !referenceOrPlaceholder(match[1] ?? "")) add(range[0], range[1], SECRET)
  }
  for (const match of text.matchAll(ASSIGNMENT)) {
    const key = match[1] ?? ""
    const separator = match[2] ?? ""
    if (DIRECTORY_NAMES.has(key)) continue
    for (const group of [3, 4, 5, 6, 7]) {
      const range = match.indices?.[group]
      const value = match[group]
      if (!range || value === undefined) continue
      const ownLine = startsLine(text, match.index) && endsLine(text, range[1])
      if (assignedSecret({ value, quoted: group !== 7, key, separator, ownLine })) add(range[0], range[1], SECRET)
      break
    }
  }
  for (const match of text.matchAll(FLAG)) {
    for (const group of [3, 4, 5]) {
      const range = match.indices?.[group]
      const value = match[group]
      if (!range || value === undefined) continue
      const prose = group === 5 && match[2] !== "=" && FLAG_WORDS.has(value.toLowerCase())
      if (!prose && !referenceOrPlaceholder(value)) add(range[0], range[1], SECRET)
      break
    }
  }
}

function keyedSecret(text: string, key: string, add: (start: number, end: number, kind: number) => void) {
  const authorization = AUTHORIZATION_NAME.test(key)
  if (!authorization && !secretName(key)) return
  const start = text.length - text.trimStart().length
  const end = text.trimEnd().length
  const from = authorization ? start + (AUTHORIZATION_SCHEME.exec(text.slice(start, end))?.[0].length ?? 0) : start
  const value = text.slice(from, end)
  if (end > from && !SCHEMES.has(value.toLowerCase()) && !referenceOrPlaceholder(value)) add(from, end, SECRET)
}

const EMAIL_PATTERN = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@((?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24})(?![A-Za-z0-9-])/g
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i

const PHONE_INTERNATIONAL = /(?<![\w+])\+\d[\d \-.()]{6,22}\d(?!\d)/g
const PHONE_SHAPE = /^\+\d{1,3}(?:[ .-]?(?:\(\d{1,4}\)|\d{1,6})){1,7}$/
const PHONE_NORTH_AMERICA = /(?<![\w+.-])(?:1[ .-])?(?:\((\d{3})\) ?|(\d{3})[ .-])(\d{3})[ .-]\d{4}(?![\w-]|\.\d)/g
const CARD_PATTERN = /(?<![\d.-])[2-6]\d{3}(?:[ -]?\d){9,15}(?!\d|[.-]\d)/g
const SSN_PATTERN = /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/g
const IBAN_PATTERN = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/g
const HOME_UNIX = /(?<![A-Za-z0-9_.-])(?:\/Users\/|\/home\/)([A-Za-z0-9_][A-Za-z0-9._-]{0,63})/dg
const HOME_WINDOWS = /(?<![A-Za-z0-9_.-])[A-Za-z]:(?:\\{1,2}|\/)[Uu]sers(?:\\{1,2}|\/)([A-Za-z0-9_][A-Za-z0-9._-]{0,63}(?: [A-Za-z0-9_][A-Za-z0-9._-]{0,63}(?=\\))?)/dg
const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g
const IPV6 = /(?<![0-9A-Za-z:])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?![0-9A-Za-z:])/gi
const INTERNAL_HOST = /(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]{1,63}\.){1,10}(?:internal|local|corp|lan)(?![A-Za-z0-9-]|\.[A-Za-z0-9])/gi
const PLACEHOLDER_PATTERN = /SEYALI_[A-Z]{2,12}_\d{4}(?!\d)/g

const SHARED_HOMES = new Set([
  "shared",
  "public",
  "default",
  "default user",
  "all users",
  "guest",
  "runner",
  "ubuntu",
  "ec2-user",
  "root",
  "user",
  "username",
  "admin",
  "administrator",
  "vagrant",
  "linuxbrew",
  "node",
  "me",
  "you",
  "name",
])

const IBAN_LENGTHS: Record<string, number> = {
  AD: 24, AE: 23, AT: 20, BE: 16, BG: 22, BH: 22, BR: 29, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27, GB: 22, GI: 23,
  GR: 27, HR: 21, HU: 28, IE: 22, IL: 23, IS: 26, IT: 27, KW: 30, KZ: 20, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MT: 31, NL: 18, NO: 15, PL: 28,
  PT: 25, QA: 29, RO: 24, SA: 24, SE: 24, SI: 19, SK: 24, SM: 27, TR: 26, UA: 29,
}

export function luhn(digits: string) {
  let sum = 0
  for (let index = 0; index < digits.length; index++) {
    let digit = digits.charCodeAt(digits.length - 1 - index) - 48
    if (index % 2 === 1) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
  }
  return digits.length > 0 && sum % 10 === 0
}

export function ibanValid(compact: string) {
  const expected = IBAN_LENGTHS[compact.slice(0, 2)]
  if (expected === undefined ? compact.length < 15 || compact.length > 34 : compact.length !== expected) return false
  const rearranged = compact.slice(4) + compact.slice(0, 4)
  let remainder = 0
  for (const char of rearranged) {
    const code = char.charCodeAt(0)
    const value = code >= 65 ? code - 55 : code - 48
    remainder = value >= 10 ? (remainder * 100 + value) % 97 : (remainder * 10 + value) % 97
  }
  return remainder === 1
}

function cardValid(match: string) {
  const digits = match.replace(/[ -]/g, "")
  if (digits.length < 13 || digits.length > 19 || !luhn(digits)) return false
  const separators = new Set(match.replace(/\d/g, ""))
  if (separators.size === 0) return true
  if (separators.size > 1) return false
  const groups = match.split(/[ -]/).map((group) => group.length)
  if (groups.join(",") === "4,6,5" || groups.join(",") === "4,6,4") return true
  return groups.slice(0, -1).every((length) => length === 4) && (groups.at(-1) ?? 0) >= 1 && (groups.at(-1) ?? 0) <= 4
}

function ssnValid(area: string, group: string, serial: string) {
  return area !== "000" && area !== "666" && !area.startsWith("9") && group !== "00" && serial !== "0000"
}

function privateIPv4(parts: number[]) {
  const [a = 0, b = 0] = parts
  if (parts.some((part) => part > 255)) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

function ipv6Valid(value: string) {
  const colons = value.split(":").length - 1
  return value.includes("::") || colons === 7
}

function personal(text: string, add: (start: number, end: number, kind: number) => void) {
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const local = match[1] ?? ""
    const domain = match[2] ?? ""
    if (RESERVED_DOMAIN.test(domain) || local.toLowerCase() === "git") continue
    add(match.index, match.index + match[0].length, EMAIL)
  }
  for (const match of text.matchAll(CARD_PATTERN)) if (cardValid(match[0])) add(match.index, match.index + match[0].length, CARD)
  for (const match of text.matchAll(IBAN_PATTERN)) if (ibanValid(match[0].replace(/ /g, ""))) add(match.index, match.index + match[0].length, IBAN)
  for (const match of text.matchAll(SSN_PATTERN)) if (ssnValid(match[1] ?? "", match[2] ?? "", match[3] ?? "")) add(match.index, match.index + match[0].length, SSN)
  for (const match of text.matchAll(PHONE_INTERNATIONAL)) {
    const digits = match[0].replace(/\D/g, "").length
    if (digits >= 8 && digits <= 15 && PHONE_SHAPE.test(match[0])) add(match.index, match.index + match[0].length, PHONE)
  }
  for (const match of text.matchAll(PHONE_NORTH_AMERICA)) {
    const area = match[1] ?? match[2] ?? ""
    const exchange = match[3] ?? ""
    if (/^[2-9]/.test(area) && /^[2-9]/.test(exchange)) add(match.index, match.index + match[0].length, PHONE)
  }
  for (const pattern of [HOME_UNIX, HOME_WINDOWS])
    for (const match of text.matchAll(pattern)) {
      const range = match.indices?.[1]
      if (range && !SHARED_HOMES.has((match[1] ?? "").toLowerCase())) add(range[0], range[1], USER)
    }
  for (const match of text.matchAll(IPV4)) if (privateIPv4([match[1], match[2], match[3], match[4]].map(Number))) add(match.index, match.index + match[0].length, IP)
  for (const match of text.matchAll(IPV6)) if (ipv6Valid(match[0])) add(match.index, match.index + match[0].length, IP)
  for (const match of text.matchAll(INTERNAL_HOST)) add(match.index, match.index + match[0].length, HOST)
}

const WORD = /[\p{L}\p{M}][\p{L}\p{M}'\u2019-]*/gu
const GAP = /^[ \t]{1,3}$/
const GAP_AFTER_INITIAL = /^\.?[ \t]{1,3}$/
const POSSESSIVE_LONGEST = 4
const APOSTROPHES = new Set(["'", "\u2019"])

function withoutPossessive(word: string) {
  let end = word.length
  while (end > 0 && APOSTROPHES.has(word[end - 1] ?? "")) end--
  if (end >= 2 && (word[end - 1] === "s" || word[end - 1] === "S") && APOSTROPHES.has(word[end - 2] ?? "")) end -= 2
  return word.slice(0, end)
}

export type NameIndex = Map<string, string[][]>

const normalWord = (word: string) => word.toLowerCase().replaceAll("\u2019", "'")

export function nameIndex(names: readonly string[]): NameIndex {
  const index: NameIndex = new Map()
  const seen = new Set<string>()
  const keep = (tokens: string[]) => {
    const key = tokens.join(" ")
    if (seen.has(key)) return
    seen.add(key)
    const first = tokens[0] ?? ""
    const list = index.get(first) ?? []
    list.push(tokens)
    index.set(first, list)
  }
  for (const name of names) {
    const tokens = [...name.matchAll(WORD)].map((match) => normalWord(match[0]))
    const full = tokens.filter((token) => token.length >= 2)
    if (full.length < 2 || (tokens[0]?.length ?? 0) < 2 || (tokens.at(-1)?.length ?? 0) < 2) continue
    keep(tokens)
    if (full.length !== tokens.length) keep(full)
  }
  for (const list of index.values()) list.sort((left, right) => right.length - left.length)
  return index
}

function memberNames(text: string, index: NameIndex, add: (start: number, end: number, kind: number) => void) {
  if (!index.size) return
  const words = [...text.matchAll(WORD)].map((match) => ({ start: match.index, end: match.index + match[0].length, text: match[0], lower: normalWord(match[0]) }))
  for (let at = 0; at < words.length; at++) {
    const word = words[at]
    if (!word) continue
    const candidates = index.get(word.lower)
    if (!candidates) continue
    for (const tokens of candidates) {
      let matched = true
      let end = word.end
      for (let offset = 1; offset < tokens.length && matched; offset++) {
        const next = words[at + offset]
        const previous = words[at + offset - 1]
        const token = tokens[offset] ?? ""
        const gap = (tokens[offset - 1]?.length ?? 0) === 1 ? GAP_AFTER_INITIAL : GAP
        if (!next || !previous || !gap.test(text.slice(previous.end, next.start))) matched = false
        else if (next.lower === token) end = next.end
        else if (offset === tokens.length - 1 && next.text.length <= token.length + POSSESSIVE_LONGEST && normalWord(withoutPossessive(next.text)) === token) end = next.start + withoutPossessive(next.text).length
        else matched = false
      }
      if (!matched) continue
      add(word.start, end, NAME)
      at += tokens.length - 1
      break
    }
  }
}

function resolve(spans: Span[]): Span[] {
  spans.sort((left, right) => left.start - right.start || left.kind - right.kind || right.end - left.end)
  const kept: Span[] = []
  for (const span of spans) {
    if (span.end <= span.start) continue
    const last = kept.at(-1)
    if (!last || span.start >= last.end) kept.push({ ...span })
    else {
      last.end = Math.max(last.end, span.end)
      last.kind = Math.min(last.kind, span.kind)
    }
  }
  return kept
}

const PROPAGATE_MIN = 8
const PROPAGATE_MAX = 512

export function literalMatcher(patterns: readonly string[]) {
  const next: Map<number, number>[] = [new Map()]
  const fail: number[] = [0]
  const longest: number[] = [0]
  const step = (state: number, code: number) => next[state]?.get(code)
  for (const pattern of patterns) {
    let state = 0
    for (let at = 0; at < pattern.length; at++) {
      const code = pattern.charCodeAt(at)
      let to = step(state, code)
      if (to === undefined) {
        to = next.length
        next.push(new Map())
        fail.push(0)
        longest.push(0)
        next[state]?.set(code, to)
      }
      state = to
    }
    longest[state] = Math.max(longest[state] ?? 0, pattern.length)
  }
  const queue = [...(next[0]?.values() ?? [])]
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head] ?? 0
    for (const [code, to] of next[state] ?? []) {
      let back = fail[state] ?? 0
      while (back !== 0 && step(back, code) === undefined) back = fail[back] ?? 0
      const target = step(back, code)
      const link = target !== undefined && target !== to ? target : 0
      fail[to] = link
      longest[to] = Math.max(longest[to] ?? 0, longest[link] ?? 0)
      queue.push(to)
    }
  }
  return (text: string, kind: number): Span[] => {
    const spans: Span[] = []
    let state = 0
    for (let at = 0; at < text.length; at++) {
      const code = text.charCodeAt(at)
      while (state !== 0 && step(state, code) === undefined) state = fail[state] ?? 0
      state = step(state, code) ?? 0
      const length = longest[state] ?? 0
      if (!length) continue
      const start = at + 1 - length
      const last = spans.at(-1)
      if (last && start <= last.end) last.end = at + 1
      else spans.push({ start, end: at + 1, kind })
    }
    return spans
  }
}

function propagate(texts: string[], found: Span[][]) {
  const values = new Set<string>()
  found.forEach((spans, segment) => {
    const text = texts[segment] ?? ""
    for (const span of spans) if (span.kind === SECRET && span.end - span.start >= PROPAGATE_MIN && span.end - span.start <= PROPAGATE_MAX) values.add(text.slice(span.start, span.end))
  })
  if (!values.size) return found
  const find = literalMatcher([...values])
  return found.map((spans, segment) => {
    const extra = find(texts[segment] ?? "", SECRET)
    return extra.length ? resolve([...spans, ...extra]) : spans
  })
}

export function detectSegment(text: string, options: { personal: boolean; names: NameIndex }): Span[] {
  return scan(maskMedia(text), options)
}

function scan(masked: string, options: { personal: boolean; names: NameIndex; key?: string }): Span[] {
  const spans: Span[] = []
  const add = (start: number, end: number, kind: number) => void spans.push({ start, end, kind })
  if (options.key) keyedSecret(masked, options.key, add)
  secrets(masked, add)
  for (const match of masked.matchAll(PLACEHOLDER_PATTERN)) add(match.index, match.index + match[0].length, PLACEHOLDER)
  if (options.personal) {
    personal(masked, add)
    memberNames(masked, options.names, add)
  }
  return resolve(spans)
}

export function detect(request: DetectRequest): Int32Array {
  const names = request.personal ? nameIndex(request.names) : new Map<string, string[][]>()
  const masked = request.segments.map(maskMedia)
  const found = propagate(
    masked,
    masked.map((text, segment) => scan(text, { personal: request.personal, names, key: request.keys?.[segment] })),
  )
  const total = found.reduce((sum, spans) => sum + spans.length, 0)
  const out = new Int32Array(total * 4)
  let at = 0
  found.forEach((spans, segment) => {
    for (const span of spans) {
      out.set([segment, span.start, span.end, span.kind], at)
      at += 4
    }
  })
  return out
}
