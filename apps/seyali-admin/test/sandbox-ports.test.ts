import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { networkInterfaces, tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openDb } from "../src/db.ts"
import { createProvider, updateProvider } from "../src/providers.ts"
import { createSandbox, endSession, prepareLayout, SandboxUnavailable, sessionCommand, sessionLayout, toolboxState, type SandboxHost, type SandboxPlan, type SessionCommand } from "../src/sandbox.ts"
import { allocatePorts, DEFAULT_PORTS, releasePorts } from "../src/sandbox-cgroup.ts"
import { checkConfig, isThisHost, listeningPorts, parsePortList, portProtection, PROTECTED_PORTS_ENV, ProtectedPortsError, providerSources, type ProviderSource } from "../src/sandbox-ports.ts"
import { updateSettings } from "../src/settings.ts"
import { fakeHost, probe, skipReason, testHost } from "./sandbox-host.ts"

const CONSOLE = 8787
const skip = skipReason || ((probe.abi ?? 0) >= 4 ? false : "needs Landlock ABI 4")

function listen(host = "127.0.0.1", port = 0): Promise<Server & { port: number }> {
  const server = createServer((socket) => {
    socket.on("error", () => undefined)
    socket.end("model")
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      const address = server.address()
      resolve(Object.assign(server, { port: address !== null && typeof address === "object" ? address.port : 0 }))
    })
  })
}

function collect(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => void (stdout += chunk.toString("utf8")))
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")))
    child.once("close", (code) => resolve({ code, stdout, stderr }))
  })
}

function providersDb() {
  return openDb(":memory:")
}

test("the protected ports setting takes ports and ranges, and names a bad value", () => {
  assert.deepEqual(parsePortList(" 5432, 9000-9010 ,,11434 "), [
    { from: 5432, to: 5432 },
    { from: 9000, to: 9010 },
    { from: 11434, to: 11434 },
  ])
  assert.deepEqual(parsePortList(""), [])
  for (const [value, message] of [
    ["abc", /"abc", which is not a port/],
    ["0", /"0", which is not a port from 1 to 65535/],
    ["70000", /"70000"/],
    ["9010-9000", /starts above its end/],
    ["8000-", /"8000-"/],
    ["8000:8010", /range such as 8000-8010/],
    ["-5", /"-5"/],
  ] as const)
    assert.throws(() => parsePortList(`5432,${value}`), (error: unknown) => error instanceof ProtectedPortsError && message.test(error.message) && error.message.includes(PROTECTED_PORTS_ENV))
})

test("the console's own port and the runs' ports are never protected; configuring them is refused", async () => {
  assert.throws(() => checkConfig(parsePortList("8000-9000"), CONSOLE, DEFAULT_PORTS), /includes 8787, the console's own port/)
  assert.throws(() => checkConfig(parsePortList("19990-20010"), CONSOLE, DEFAULT_PORTS), /overlaps the ports cloud runs get \(20000 to 29999\)/)
  assert.doesNotThrow(() => checkConfig(parsePortList("5432,30000-30010"), CONSOLE, DEFAULT_PORTS))

  const db = providersDb()
  const protection = portProtection({ config: "5432,8787", consolePort: CONSOLE, plan: DEFAULT_PORTS, providers: () => [], services: () => [] })
  assert.match(protection.configError ?? "", /SEYALI_SANDBOX_PROTECTED_PORTS protects 8787, which includes 8787, the console's own port/)
  const host: SandboxHost = { ...fakeHost({ ...probe, ok: true, landlock: true, abi: 4 }), protection }
  const sandbox = createSandbox(db, host)
  const plan = sandbox.plan()
  assert.equal(plan.kind, "blocked", "a run never starts with protection it was told to keep but cannot")
  assert.match(plan.kind === "blocked" ? plan.reason : "", /console's own port/)
  await assert.rejects(sessionCommand({ kind: "on", host, toolbox: toolboxState("/nonexistent") }, sessionLayout("/nonexistent"), ["/bin/true"], {}), (error: unknown) => error instanceof SandboxUnavailable && /console's own port/.test(error.message))
  assert.match(sandbox.status().protectedPorts?.error ?? "", /console's own port/)
  updateSettings(db, { sandbox: { enabled: false } })
  assert.equal(sandbox.plan().kind, "off")
})

test("model providers on this host are protected automatically, and changes apply to the next run", async () => {
  const internal = providersDb()
  const platform = providersDb()
  const loopback = createProvider(internal, { name: "seyali-cyber", kind: "openai", baseURL: "http://127.0.0.1:18081/v1", apiKey: "k" })
  createProvider(internal, { name: "Local by name", kind: "openai", baseURL: "http://localhost:18082/v1" })
  createProvider(internal, { name: "IPv6 loopback", kind: "openai", baseURL: "http://[::1]:18083/v1" })
  createProvider(internal, { name: "Remote", kind: "openai", baseURL: "https://api.example.test/v1" })
  createProvider(internal, { name: "Through this host's name", kind: "openai", baseURL: "http://models.example.test:18084/v1" })
  createProvider(internal, { name: "On the web port", kind: "openai", baseURL: "https://localhost/v1" })
  createProvider(internal, { name: "Guard itself", kind: "openai", baseURL: "http://127.0.0.1:8787/v1" })
  createProvider(platform, { name: "seyali-cyber", kind: "openai", baseURL: "http://127.0.0.2:18081/v1", apiKey: "k" })
  createProvider(platform, { name: "On our address", kind: "openai", baseURL: "http://10.9.8.7:18085/v1" })
  const lookups: string[] = []
  const answers: Record<string, string[]> = { "api.example.test": ["203.0.113.5"], "models.example.test": ["10.9.8.7"] }
  const protection = portProtection({
    config: "5432",
    consolePort: CONSOLE,
    plan: DEFAULT_PORTS,
    providers: () => providerSources(internal, platform),
    services: () => [{ source: "cloudflared", port: 20241 }],
    addresses: () => ["127.0.0.1", "::1", "10.9.8.7"],
    resolve: async (hostname) => {
      lookups.push(hostname)
      return answers[hostname] ?? []
    },
  })
  assert.equal(protection.configError, null)
  const first = await protection.current()
  assert.deepEqual(
    first.ports.map((entry) => [entry.from, entry.to, entry.sources]),
    [
      [5432, 5432, [PROTECTED_PORTS_ENV]],
      [18081, 18081, ["provider seyali-cyber", "platform provider seyali-cyber"]],
      [18082, 18082, ["provider Local by name"]],
      [18083, 18083, ["provider IPv6 loopback"]],
      [18084, 18084, ["provider Through this host's name"]],
      [18085, 18085, ["platform provider On our address"]],
      [20241, 20241, ["cloudflared"]],
    ],
  )
  assert.deepEqual(lookups.sort(), ["api.example.test", "models.example.test"], "only names that are not addresses are looked up")
  assert.ok(first.warnings.some((line) => /provider On the web port is on this host at port 443, which runs need to reach websites/.test(line)))
  assert.ok(first.warnings.some((line) => /provider Guard itself is on this host at port 8787, the console's own port, so it is not protected/.test(line)))

  updateProvider(internal, loopback.id, { baseURL: "http://localhost:18090/v1" })
  createProvider(internal, { name: "Added later", kind: "openai", baseURL: "http://127.0.0.1:18091/v1" })
  const next = protection.now().ports.map((entry) => entry.from)
  assert.ok(next.includes(18090) && next.includes(18091), "a changed or added provider is protected at once")
  assert.ok(next.includes(18081), "the platform provider still uses 18081")
  updateProvider(platform, providerSources(platform, null)[0]?.provider.id ?? "", { baseURL: "https://api.example.test/v1" })
  assert.ok(!protection.now().ports.some((entry) => entry.from === 18081), "a port no provider uses any more is released")
})

test("an address is this host's when it is loopback, unspecified or one of the host's own addresses", () => {
  for (const address of ["127.0.0.1", "127.9.9.9", "::1", "[::1]", "::ffff:7f00:1", "0.0.0.0", "::", "10.9.8.7"]) assert.ok(isThisHost(address, ["10.9.8.7"]), address)
  for (const address of ["10.9.8.8", "203.0.113.5", "2001:db8::1", "example.test"]) assert.ok(!isThisHost(address, ["10.9.8.7"]), address)
})

test("a run is never given the slot that holds a protected port", () => {
  const plan = { base: 40_000, size: 2, slots: 3 }
  const seen = new Set<number>()
  for (let i = 0; i < 20; i++) {
    const range = allocatePorts(plan, [{ from: 40_001, to: 40_002 }])
    assert.ok(range)
    seen.add(range.slot)
    releasePorts(range)
  }
  assert.deepEqual([...seen], [2])
  assert.equal(allocatePorts(plan, [{ from: 40_000, to: 40_005 }]), null)
})

test("the cloudflared metrics port is found from the process that listens on it", { skip: process.platform === "linux" && existsSync("/usr/bin/python3") ? false : "needs Linux and /usr/bin/python3", timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seyali-cloudflared-"))
  const fake = path.join(dir, "cloudflared")
  await symlink("/usr/bin/python3", fake)
  const child = spawn(fake, ["-c", "import socket, time\ns = socket.socket()\ns.bind(('127.0.0.1', 0))\ns.listen()\nprint(s.getsockname()[1], flush=True)\ntime.sleep(30)"], { stdio: ["ignore", "pipe", "inherit"] })
  try {
    const port = await new Promise<number>((resolve) => child.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk.toString("utf8").trim()))))
    assert.ok(port > 0)
    assert.ok(listeningPorts("cloudflared").includes(port), `port ${port} is listed`)
    const protection = portProtection({ config: undefined, consolePort: CONSOLE, plan: DEFAULT_PORTS, providers: () => [] })
    assert.ok(protection.now().ports.some((entry) => entry.from === port && entry.sources.includes("cloudflared")))
  } finally {
    child.kill("SIGKILL")
    await rm(dir, { recursive: true, force: true })
  }
})

const hasIpv6Loopback = Object.values(networkInterfaces()).some((list) => (list ?? []).some((entry) => entry.address === "::1"))

test("a sandboxed run cannot connect to a model server on a protected port, on any address, but still reaches the console and other ports", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-protected-"))
  const servers = await Promise.all([listen(), listen(), listen(), listen()])
  const [byAddress, byName, consoleServer, outside] = servers
  const commands: SessionCommand[] = []
  try {
    const db = providersDb()
    createProvider(db, { name: "seyali-cyber", kind: "openai", baseURL: `http://127.0.0.1:${byAddress.port}/v1`, apiKey: "k" })
    createProvider(db, { name: "Local model", kind: "openai", baseURL: `http://localhost:${byName.port}/v1`, apiKey: "k" })
    const sources = (): ProviderSource[] => providerSources(db, null)
    const host: SandboxHost = { ...testHost({ toolbox: path.join(root, "toolbox"), maxAbi: 4 }), protection: portProtection({ config: undefined, consolePort: consoleServer.port, plan: DEFAULT_PORTS, providers: sources, services: () => [] }) }
    const plan: SandboxPlan = { kind: "on", host, toolbox: toolboxState(host.toolbox) }
    const layout = sessionLayout(path.join(root, "run"))
    await prepareLayout(layout)
    const script = [
      "import errno, socket, sys",
      "def attempt(host, port, family=socket.AF_INET):",
      "    s = socket.socket(family)",
      "    s.settimeout(5)",
      "    try:",
      "        s.connect((host, port))",
      "        return 'OK:' + s.recv(16).decode()",
      "    except OSError as e:",
      "        return errno.errorcode.get(e.errno, str(e))",
      "    finally:",
      "        s.close()",
      "def fastopen(port):",
      "    s = socket.socket()",
      "    try:",
      "        s.sendto(b'GET / HTTP/1.0\\r\\n\\r\\n', socket.MSG_FASTOPEN, ('127.0.0.1', port))",
      "        return 'OK'",
      "    except OSError as e:",
      "        return errno.errorcode.get(e.errno, str(e))",
      "    finally:",
      "        s.close()",
      `p, n, c, o = ${byAddress.port}, ${byName.port}, ${consoleServer.port}, ${outside.port}`,
      "print('MODEL', attempt('127.0.0.1', p), 'OTHER_LOOPBACK', attempt('127.0.0.2', p), 'NAMED', attempt('127.0.0.1', n), 'CONSOLE', attempt('127.0.0.1', c), 'OUTSIDE', attempt('127.0.0.1', o), 'FASTOPEN', fastopen(p))",
      ...(hasIpv6Loopback ? ["print('IPV6', attempt('::1', p, socket.AF_INET6))"] : []),
    ].join("\n")
    await writeFile(path.join(layout.work, "reach.py"), script)
    const command = await sessionCommand(plan, layout, ["/bin/sh", "-c", "python3 reach.py"], {})
    commands.push(command)
    const policy: unknown = JSON.parse(await readFile(layout.policy, "utf8"))
    assert.ok(JSON.stringify(policy).includes(`{"from":${byAddress.port},"to":${byAddress.port}}`), "the policy lists the protected ports")
    const result = await collect(spawn(command.command, command.args, { cwd: layout.work, env: command.env, stdio: ["ignore", "pipe", "pipe"] }))
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /MODEL (EACCES|EPERM) OTHER_LOOPBACK (EACCES|EPERM) NAMED (EACCES|EPERM) CONSOLE OK:model OUTSIDE OK:model FASTOPEN (EOPNOTSUPP|ENOTSUP)/, result.stderr)
    if (hasIpv6Loopback) assert.match(result.stdout, /IPV6 (EACCES|EPERM)/)
  } finally {
    for (const command of commands) await endSession(command)
    for (const server of servers) server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("sandbox status lists the protected ports and where each came from", () => {
  const db = providersDb()
  createProvider(db, { name: "seyali-cyber", kind: "openai", baseURL: "http://127.0.0.1:18081/v1", apiKey: "k" })
  const protection = portProtection({ config: "5432,9000-9002", consolePort: CONSOLE, plan: DEFAULT_PORTS, providers: () => providerSources(db, null), services: () => [] })
  const host: SandboxHost = { ...fakeHost({ ...probe, ok: true, landlock: true, abi: 6 }), protection }
  const status = createSandbox(db, host).status()
  assert.deepEqual(status.protectedPorts, {
    ports: [
      { from: 5432, to: 5432, sources: [PROTECTED_PORTS_ENV] },
      { from: 9000, to: 9002, sources: [PROTECTED_PORTS_ENV] },
      { from: 18081, to: 18081, sources: ["provider seyali-cyber"] },
    ],
    enforced: true,
    error: null,
  })
  const old = createSandbox(db, { ...host, probe: { ...probe, ok: true, landlock: true, abi: 3 } }).status()
  assert.equal(old.protectedPorts?.enforced, false)
  assert.ok(old.warnings.some((line) => /protected ports included/.test(line)))
})
