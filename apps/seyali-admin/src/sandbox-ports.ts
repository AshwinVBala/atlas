import { lookup } from "node:dns/promises"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { BlockList, isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { z } from "zod"
import type { Db } from "./db.ts"
import { listProviders, type Provider } from "./providers.ts"
import type { PortPlan } from "./sandbox-cgroup.ts"

export const PROTECTED_PORTS_ENV = "SEYALI_SANDBOX_PROTECTED_PORTS"
export const WEB_PORTS: readonly number[] = [80, 443]
const DNS_TTL_MS = 60_000
const DNS_TIMEOUT_MS = 3_000
const SERVICE_SCAN_MS = 10_000

export type PortSpan = { from: number; to: number }
export type ProtectedPort = PortSpan & { sources: string[] }
export type ProtectedPorts = { ports: ProtectedPort[]; warnings: string[] }
export type ProviderSource = { label: string; provider: Provider }
export type ServicePort = { source: string; port: number }
export type PortProtection = { configError: string | null; now: () => ProtectedPorts; current: () => Promise<ProtectedPorts> }

export class ProtectedPortsError extends Error {}

const Port = z.coerce.number().int().min(1).max(65_535)

export function parsePortList(text: string, name = PROTECTED_PORTS_ENV): PortSpan[] {
  const spans: PortSpan[] = []
  for (const raw of text.split(",")) {
    const item = raw.trim()
    if (!item) continue
    const parts = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(item)
    const from = Port.safeParse(parts?.[1])
    const to = Port.safeParse(parts?.[2] ?? parts?.[1])
    if (!parts || !from.success || !to.success) throw new ProtectedPortsError(`${name} has "${item}", which is not a port from 1 to 65535 or a range such as 8000-8010.`)
    if (from.data > to.data) throw new ProtectedPortsError(`${name} has the range ${item}, which starts above its end.`)
    spans.push({ from: from.data, to: to.data })
  }
  return spans
}

export const runPorts = (plan: PortPlan): PortSpan => ({ from: plan.base, to: plan.base + plan.size * plan.slots - 1 })

const overlaps = (a: PortSpan, b: PortSpan) => a.from <= b.to && b.from <= a.to
const inSpan = (port: number, span: PortSpan) => port >= span.from && port <= span.to
const spanText = (span: PortSpan) => (span.from === span.to ? String(span.from) : `${span.from}-${span.to}`)

export function checkConfig(spans: readonly PortSpan[], consolePort: number, plan: PortPlan | null, name = PROTECTED_PORTS_ENV) {
  for (const span of spans) {
    if (inSpan(consolePort, span))
      throw new ProtectedPortsError(`${name} protects ${spanText(span)}, which includes ${consolePort}, the console's own port. Sandboxed runs reach Seyali Guard there, so it cannot be protected. Take it out of ${name}.`)
    const runs = plan ? runPorts(plan) : null
    if (runs && overlaps(span, runs))
      throw new ProtectedPortsError(`${name} protects ${spanText(span)}, which overlaps the ports cloud runs get (${runs.from} to ${runs.to}). Runs already cannot connect to other runs' ports; move the service outside that range.`)
  }
}

function addressBlock(addresses: readonly string[]) {
  const block = new BlockList()
  block.addSubnet("127.0.0.0", 8, "ipv4")
  block.addAddress("0.0.0.0", "ipv4")
  block.addAddress("::1", "ipv6")
  block.addAddress("::", "ipv6")
  for (const address of addresses) {
    const family = isIP(address)
    if (family) block.addAddress(address, family === 6 ? "ipv6" : "ipv4")
  }
  return block
}

export function hostAddresses() {
  return Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address.replace(/%.*$/, "")))
}

export function bareHost(hostname: string) {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
}

export function isLoopbackName(hostname: string) {
  const host = bareHost(hostname)
  return host === "localhost" || host.endsWith(".localhost")
}

export function isThisHost(address: string, local: readonly string[] = hostAddresses()) {
  const host = bareHost(address)
  const family = isIP(host)
  return family !== 0 && addressBlock(local).check(host, family === 6 ? "ipv6" : "ipv4")
}

export function providerEndpoint(provider: Provider): { host: string; port: number } | null {
  if (!provider.baseURL) return null
  let url: URL
  try {
    url = new URL(provider.baseURL)
  } catch {
    return null
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 0
  return port ? { host: bareHost(url.hostname), port } : null
}

function socketInodes(pid: string) {
  const inodes: string[] = []
  let fds: string[]
  try {
    fds = readdirSync(`/proc/${pid}/fd`)
  } catch {
    return inodes
  }
  for (const fd of fds) {
    try {
      const target = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))
      if (target?.[1]) inodes.push(target[1])
    } catch {
      continue
    }
  }
  return inodes
}

function listeningByInode() {
  const ports = new Map<string, number>()
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string
    try {
      text = readFileSync(table, "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/)
      const port = fields[1]?.split(":")[1]
      const inode = fields[9]
      if (fields[3] === "0A" && port && inode) ports.set(inode, Number.parseInt(port, 16))
    }
  }
  return ports
}

export function listeningPorts(command: string): number[] {
  if (process.platform !== "linux") return []
  let pids: string[]
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name))
  } catch {
    return []
  }
  const owned = pids.filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").trim() === command
    } catch {
      return false
    }
  })
  if (!owned.length) return []
  const listening = listeningByInode()
  const found = new Set<number>()
  for (const pid of owned) for (const inode of socketInodes(pid)) {
    const port = listening.get(inode)
    if (port) found.add(port)
  }
  return [...found].sort((a, b) => a - b)
}

export const localServices = (): ServicePort[] => listeningPorts("cloudflared").map((port) => ({ source: "cloudflared", port }))

export function providerSources(internal: Db, platform: Db | null): ProviderSource[] {
  return [
    ...listProviders(internal).map((provider) => ({ label: `provider ${provider.name}`, provider })),
    ...(platform ? listProviders(platform).map((provider) => ({ label: `platform provider ${provider.name}`, provider })) : []),
  ]
}

export function avoidsPorts(range: PortSpan, ports: readonly PortSpan[]) {
  return !ports.some((span) => overlaps(span, range))
}

export function portProtection(options: {
  config: string | undefined
  consolePort: number
  plan: PortPlan | null
  providers: () => ProviderSource[]
  services?: () => ServicePort[]
  addresses?: () => string[]
  resolve?: (hostname: string) => Promise<string[]>
}): PortProtection {
  let config: PortSpan[] = []
  let configError: string | null = null
  try {
    config = parsePortList(options.config ?? "")
    checkConfig(config, options.consolePort, options.plan)
  } catch (error) {
    if (!(error instanceof ProtectedPortsError)) throw error
    config = []
    configError = error.message
  }
  const addresses = options.addresses ?? hostAddresses
  const scan = options.services ?? localServices
  let scanned: { at: number; found: ServicePort[] } | null = null
  const services = () => {
    if (!scanned || Date.now() - scanned.at > SERVICE_SCAN_MS) scanned = { at: Date.now(), found: scan() }
    return scanned.found
  }
  const resolve = options.resolve ?? (async (hostname: string) => (await lookup(hostname, { all: true })).map((entry) => entry.address))
  const resolved = new Map<string, { addresses: string[]; at: number }>()
  const pending = new Map<string, Promise<void>>()

  const refresh = (hostname: string) => {
    const running = pending.get(hostname)
    if (running) return running
    const timeout = new Promise<null>((done) => setTimeout(done, DNS_TIMEOUT_MS, null).unref())
    const keep = () => resolved.get(hostname)?.addresses ?? []
    const task = Promise.race([resolve(hostname), timeout])
      .catch(() => null)
      .then((found) => void resolved.set(hostname, { addresses: found ?? keep(), at: Date.now() }))
      .finally(() => pending.delete(hostname))
    pending.set(hostname, task)
    return task
  }

  const stale = (hostname: string) => {
    const entry = resolved.get(hostname)
    return !entry || Date.now() - entry.at > DNS_TTL_MS
  }

  const named = () =>
    options
      .providers()
      .flatMap((source) => {
        const endpoint = providerEndpoint(source.provider)
        return endpoint && !isIP(endpoint.host) && !isLoopbackName(endpoint.host) ? [endpoint.host] : []
      })

  const local = (host: string, own: readonly string[]) => {
    if (isLoopbackName(host)) return true
    if (isIP(host)) return isThisHost(host, own)
    return (resolved.get(host)?.addresses ?? []).some((address) => isThisHost(address, own))
  }

  const build = (): ProtectedPorts => {
    const own = addresses()
    const byPort = new Map<string, ProtectedPort>()
    const warnings: string[] = []
    const add = (span: PortSpan, source: string) => {
      const key = spanText(span)
      const entry = byPort.get(key) ?? { ...span, sources: [] }
      if (!entry.sources.includes(source)) entry.sources.push(source)
      byPort.set(key, entry)
    }
    const auto = (port: number, source: string, where: string) => {
      if (port === options.consolePort) warnings.push(`${source} is ${where} at port ${port}, the console's own port, so it is not protected.`)
      else if (WEB_PORTS.includes(port)) warnings.push(`${source} is ${where} at port ${port}, which runs need to reach websites, so runs can still connect to it directly. Serve it on a port of its own.`)
      else add({ from: port, to: port }, source)
    }
    for (const span of config) add(span, PROTECTED_PORTS_ENV)
    for (const source of options.providers()) {
      const endpoint = providerEndpoint(source.provider)
      if (endpoint && local(endpoint.host, own)) auto(endpoint.port, source.label, "on this host")
    }
    for (const service of services()) auto(service.port, service.source, "listening on this host")
    const ports = [...byPort.values()].sort((a, b) => a.from - b.from || a.to - b.to)
    return { ports, warnings }
  }

  return {
    configError,
    now: () => {
      for (const hostname of named()) if (stale(hostname)) void refresh(hostname)
      return build()
    },
    current: async () => {
      await Promise.all(named().filter(stale).map(refresh))
      return build()
    },
  }
}

export function describePorts(ports: readonly ProtectedPort[]) {
  return ports.map((entry) => `${spanText(entry)} (${entry.sources.join(", ")})`)
}
