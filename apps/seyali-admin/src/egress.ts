import { lookup } from "node:dns/promises"
import { request } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { networkInterfaces } from "node:os"

export const REFUSED_ADDRESS = "That address can't be used for a model provider."

export type Resolve = (hostname: string) => Promise<string[]>
export type Transport = (url: URL, init: RequestInit, address: string) => Promise<Response>

export interface EgressOptions {
  resolve: Resolve
  transport: Transport
  ownAddresses: () => string[]
  selfHosts: readonly string[]
}

export class EgressError extends Error {
  readonly detail: Record<string, unknown>
  constructor(detail: Record<string, unknown>) {
    super(REFUSED_ADDRESS)
    this.detail = detail
  }
}

const v4 = new BlockList()
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  v4.addSubnet(network, prefix, "ipv4")

const v6 = new BlockList()
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
] as const)
  v6.addSubnet(network, prefix, "ipv6")

function hextets(address: string): number[] | undefined {
  let text = address.toLowerCase()
  const tail: number[] = []
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted?.[1]) {
    if (isIP(dotted[1]) !== 4) return undefined
    const parts = dotted[1].split(".").map(Number)
    tail.push(((parts[0] ?? 0) << 8) | (parts[1] ?? 0), ((parts[2] ?? 0) << 8) | (parts[3] ?? 0))
    text = `${text.slice(0, -dotted[1].length)}0:0`
  }
  const halves = text.split("::")
  if (halves.length > 2) return undefined
  const read = (part: string | undefined) => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : [])
  const head = read(halves[0])
  const rest = read(halves[1])
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  const groups = [...head, ...Array.from({ length: fill }, () => 0), ...rest]
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return undefined
  if (tail.length) groups.splice(6, 2, ...tail)
  return groups
}

const quad = (high: number, low: number) => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`

function embeddedV4(groups: number[]): string | undefined {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) return quad(g, h)
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff && f === 0) return quad(g, h)
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return quad(g, h)
  if (a === 0x2002) return quad(b, c)
  return undefined
}

function canonical(address: string) {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0] ?? ""
  if (isIP(bare) === 4) return bare
  const groups = hextets(bare)
  return groups ? groups.map((group) => group.toString(16)).join(":") : bare.toLowerCase()
}

export function addressRefusal(address: string, own: readonly string[] = []): string | undefined {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0] ?? ""
  const family = isIP(bare)
  if (family === 0) return "not an address"
  const mine = new Set(own.map(canonical))
  if (mine.has(canonical(bare))) return "one of this host's own addresses"
  if (family === 4) return v4.check(bare, "ipv4") ? "a loopback, private, link-local, shared (CGNAT, Tailscale) or reserved address" : undefined
  if (v6.check(bare, "ipv6")) return "a loopback, private, link-local or reserved IPv6 address"
  const groups = hextets(bare)
  if (!groups) return "not an address"
  const inner = embeddedV4(groups)
  if (inner) {
    const refused = addressRefusal(inner, own)
    if (refused) return `an IPv6 form of ${inner}, ${refused}`
  }
  return undefined
}

export function hostnameOf(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
}

const isLocalName = (host: string) => host === "localhost" || host.endsWith(".localhost")

export function urlRefusal(url: URL, options: Pick<EgressOptions, "selfHosts" | "ownAddresses">): string | undefined {
  if (url.protocol !== "https:") return "only https:// addresses are allowed"
  if (url.username || url.password) return "the address carries a user name or password"
  if (url.port !== "" && Number(url.port) < 1024) return `port ${url.port} is below 1024`
  const host = hostnameOf(url)
  if (isLocalName(host)) return "localhost"
  if (options.selfHosts.map((name) => name.toLowerCase()).includes(host)) return "the console's own host name"
  if (isIP(host)) return addressRefusal(host, options.ownAddresses())
  return undefined
}

export async function verifiedAddresses(url: URL, options: EgressOptions): Promise<string[]> {
  const host = hostnameOf(url)
  const refused = urlRefusal(url, options)
  if (refused) throw new EgressError({ host, reason: refused })
  if (isIP(host)) return [host]
  let answers: string[]
  try {
    answers = await options.resolve(host)
  } catch (error) {
    throw new EgressError({ host, reason: `the name did not resolve: ${error instanceof Error ? error.message : String(error)}` })
  }
  if (!answers.length) throw new EgressError({ host, reason: "the name did not resolve" })
  const own = options.ownAddresses()
  for (const answer of answers) {
    const reason = addressRefusal(answer, own)
    if (reason) throw new EgressError({ host, address: answer, reason })
  }
  return answers
}

export function egressFetch(options: EgressOptions): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const [address] = await verifiedAddresses(url, options)
    if (!address) throw new EgressError({ host: hostnameOf(url), reason: "the name did not resolve" })
    const response = await options.transport(url, { ...init, redirect: "error" }, address)
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      throw new EgressError({ host: hostnameOf(url), address, reason: `the provider answered with a redirect (${response.status})` })
    }
    return response
  }
}

export const systemResolve: Resolve = async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map((answer) => answer.address)

export function hostAddresses() {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address))
}

function bodyText(body: RequestInit["body"]) {
  if (body === undefined || body === null) return undefined
  if (typeof body === "string") return body
  if (body instanceof URLSearchParams) return body.toString()
  throw new TypeError("Only text request bodies can go to a customer's model provider")
}

export function pinnedTransport(tls: { ca?: string } = {}): Transport {
  return (url, init, address) =>
    new Promise<Response>((resolve, reject) => {
      const family = isIP(address)
      const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) callback(null, [{ address, family }])
        else callback(null, address, family)
      }
      const host = hostnameOf(url)
      const headers = new Headers(init.headers)
      headers.set("accept-encoding", "identity")
      const body = bodyText(init.body)
      if (body !== undefined) headers.set("content-length", String(Buffer.byteLength(body)))
      const outgoing = request(
        {
          protocol: "https:",
          host,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET",
          headers: Object.fromEntries(headers.entries()),
          servername: isIP(host) ? undefined : host,
          lookup: pinned,
          ...(tls.ca ? { ca: tls.ca } : {}),
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502
          const replyHeaders = new Headers()
          for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) replyHeaders.append(incoming.rawHeaders[index] ?? "", incoming.rawHeaders[index + 1] ?? "")
          if (status === 204 || status === 304 || init.method === "HEAD") {
            incoming.resume()
            resolve(new Response(null, { status, headers: replyHeaders }))
            return
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              incoming.on("data", (chunk: Buffer) => {
                controller.enqueue(new Uint8Array(chunk))
                if ((controller.desiredSize ?? 1) <= 0) incoming.pause()
              })
              incoming.on("end", () => controller.close())
              incoming.on("error", (error) => controller.error(error))
            },
            pull() {
              incoming.resume()
            },
            cancel() {
              incoming.destroy()
            },
          })
          resolve(new Response(stream, { status, statusText: incoming.statusMessage, headers: replyHeaders }))
        },
      )
      outgoing.on("error", reject)
      if (body !== undefined) outgoing.write(body)
      outgoing.end()
    })
}

export function defaultEgress(selfHosts: readonly string[], overrides: Partial<EgressOptions> = {}): EgressOptions {
  return { resolve: systemResolve, transport: pinnedTransport(), ownAddresses: hostAddresses, ...overrides, selfHosts: overrides.selfHosts ?? selfHosts }
}

const LOOPBACK_NAMES = new Set(["localhost", "0.0.0.0", "::", "::1"])

export function pointsAtConsole(raw: string, target: { hosts: readonly string[]; port: number }) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  const host = hostnameOf(url)
  if (target.hosts.map((name) => name.toLowerCase()).includes(host)) return true
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80))
  if (port !== target.port) return false
  if (LOOPBACK_NAMES.has(host) || host.endsWith(".localhost")) return true
  const inner = isIP(host) === 6 ? embeddedV4(hextets(host) ?? []) : undefined
  const address = inner ?? host
  return isIP(address) === 4 && (address.startsWith("127.") || address === "0.0.0.0")
}
