export * as ParaframesHosts from "./paraframes-hosts.js"

/**
 * ParaFrames build of the engine (`seyali`): the hosts compiled into the binary.
 *
 * - `SEYALI_MODEL_HOSTS`: the only hosts a model provider, remote MCP server, or telemetry exporter may point at.
 * - `SEYALI_GATEWAY_ORIGIN`: the ParaFrames gateway, the one integration `seyali auth login` may connect to.
 *
 * The build script injects both with `define`, so a user or project config file cannot change them. A source run
 * (`bun dev`) has no defines and reads the same names from the environment instead.
 */

declare const SEYALI_MODEL_HOSTS: string | undefined
declare const SEYALI_GATEWAY_ORIGIN: string | undefined

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]", "::1"]

function compiled(value: string | undefined, name: string) {
  if (value !== undefined) return value
  return process.env[name]
}

function list(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

/** Allowed model and MCP hosts: exact names, or `*.example.org` for any subdomain of example.org. */
export const modelHosts: readonly string[] = list(
  compiled(typeof SEYALI_MODEL_HOSTS === "string" ? SEYALI_MODEL_HOSTS : undefined, "SEYALI_MODEL_HOSTS"),
).map((host) => host.toLowerCase())

/** The ParaFrames gateway origin, without a trailing slash, or undefined when none was compiled in. */
export const gatewayOrigin: string | undefined = (() => {
  const raw = compiled(typeof SEYALI_GATEWAY_ORIGIN === "string" ? SEYALI_GATEWAY_ORIGIN : undefined, "SEYALI_GATEWAY_ORIGIN")
  if (!raw?.trim() || !URL.canParse(raw.trim())) return undefined
  return new URL(raw.trim()).origin
})()

function hostMatches(host: string, pattern: string) {
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
  return host === pattern
}

/** True when `host` names this machine. */
export function loopbackHost(host: string) {
  return LOOPBACK.includes(host.toLowerCase())
}

/** True when `url` is an http(s) URL on an allowed host. A missing or unparsable URL is never allowed. */
export function hostAllowed(url: unknown, options?: { readonly loopback?: boolean }) {
  if (typeof url !== "string" || !URL.canParse(url)) return false
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase()
  if (options?.loopback && LOOPBACK.includes(host)) return true
  return modelHosts.some((pattern) => hostMatches(host, pattern))
}
