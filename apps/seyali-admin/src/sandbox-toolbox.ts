import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { parseJson } from "./json.ts"
import { toolboxNode, toolboxPython, toolboxUv, type ToolboxManifest } from "./sandbox.ts"
import { buildLauncher, toolboxLauncher } from "./sandbox-launcher.ts"

const PYTHON_SERIES = "3.12"
const PYTHON_PACKAGES = ["pip", "pytest", "uv"]
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"

const PypiRelease = z.object({
  info: z.object({ version: z.string() }),
  urls: z.array(z.object({ filename: z.string(), url: z.string().url(), packagetype: z.string(), digests: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }) })),
})
const NodeIndex = z.array(z.object({ version: z.string(), lts: z.union([z.string(), z.boolean()]) }))

export type PrepareOptions = {
  toolbox: string
  python: string
  hooks?: readonly string[]
  fetcher?: typeof fetch
  log?: (line: string) => void
  arch?: string
}

export class ToolboxError extends Error {}

const ARCH: Record<string, { wheel: string; node: string }> = {
  x64: { wheel: "manylinux2014_x86_64", node: "linux-x64" },
  arm64: { wheel: "manylinux2014_aarch64", node: "linux-arm64" },
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex")

async function download(fetcher: typeof fetch, url: string) {
  const response = await fetcher(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) })
  if (!response.ok) throw new ToolboxError(`${url} answered ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

function run(command: string, args: readonly string[], env: Record<string, string>, cwd?: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, [...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => void (err = `${err}${chunk.toString("utf8")}`.slice(-4_000)))
    child.once("error", (error) => reject(new ToolboxError(`${command} could not start: ${error.message}`)))
    child.once("close", (code) => (code === 0 ? resolve(out) : reject(new ToolboxError(`${path.basename(command)} ${args.slice(0, 3).join(" ")} failed with code ${code ?? "unknown"}: ${err.trim()}`))))
  })
}

function hostEnv(extra: Record<string, string> = {}) {
  const pass = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]
  const kept = Object.fromEntries(pass.flatMap((name) => (process.env[name] ? [[name, process.env[name] ?? ""]] : [])))
  return { PATH: SYSTEM_PATH, LANG: "C.UTF-8", HOME: process.env.HOME ?? "/", ...kept, ...extra }
}

async function replace(from: string, to: string) {
  await rm(to, { recursive: true, force: true })
  await rename(from, to)
}

async function installUv(options: Required<Omit<PrepareOptions, "hooks" | "log">>, staging: string, log: (line: string) => void) {
  const pinned = process.env.SEYALI_TOOLBOX_UV_VERSION?.trim()
  const meta = PypiRelease.parse(parseJson((await download(options.fetcher, pinned ? `https://pypi.org/pypi/uv/${encodeURIComponent(pinned)}/json` : "https://pypi.org/pypi/uv/json")).toString("utf8")))
  const arch = ARCH[options.arch]
  if (!arch) throw new ToolboxError(`The toolbox supports x64 and arm64 Linux, not ${options.arch}`)
  const wheel = meta.urls.find((file) => file.packagetype === "bdist_wheel" && file.filename.includes(arch.wheel))
  if (!wheel) throw new ToolboxError(`uv ${meta.info.version} has no wheel for ${arch.wheel}`)
  log(`uv ${meta.info.version}: downloading ${wheel.filename}`)
  const data = await download(options.fetcher, wheel.url)
  if (sha256(data) !== wheel.digests.sha256) throw new ToolboxError(`${wheel.filename} does not match the checksum PyPI publishes`)
  const file = path.join(staging, wheel.filename)
  await writeFile(file, data)
  const unpacked = path.join(staging, "uv-wheel")
  await run(options.python, ["-I", "-m", "zipfile", "-e", file, unpacked], hostEnv())
  const scripts = path.join(unpacked, `uv-${meta.info.version}.data`, "scripts")
  const target = path.join(staging, "uv")
  await mkdir(target, { recursive: true })
  for (const name of ["uv", "uvx"]) {
    await copyFile(path.join(scripts, name), path.join(target, name))
    await chmod(path.join(target, name), 0o755)
  }
  await replace(target, path.dirname(toolboxUv(options.toolbox)))
  return meta.info.version
}

async function installPython(options: Required<Omit<PrepareOptions, "hooks" | "log">>, staging: string, log: (line: string) => void) {
  const uv = toolboxUv(options.toolbox)
  const installs = path.join(staging, "python-installs")
  const env = hostEnv({ UV_CACHE_DIR: path.join(staging, "uv-cache"), UV_PYTHON_INSTALL_DIR: installs, UV_PYTHON_BIN_DIR: path.join(staging, "python-bin"), UV_NO_CONFIG: "1" })
  log(`Python ${PYTHON_SERIES}: installing with uv`)
  await run(uv, ["python", "install", "--no-bin", PYTHON_SERIES], env)
  const found: string[] = []
  for (const name of await readdir(installs)) {
    if (!name.startsWith(`cpython-${PYTHON_SERIES}.`)) continue
    if ((await lstat(path.join(installs, name))).isDirectory()) found.push(name)
  }
  const chosen = found.sort().at(-1)
  if (!chosen) throw new ToolboxError(`uv did not install Python ${PYTHON_SERIES}`)
  const home = path.join(options.toolbox, "python")
  await replace(path.join(installs, chosen), home)
  log(`Python ${PYTHON_SERIES}: adding ${PYTHON_PACKAGES.join(", ")}`)
  await run(uv, ["pip", "install", "--python", toolboxPython(options.toolbox), "--system", "--break-system-packages", ...PYTHON_PACKAGES], env)
  return (await run(toolboxPython(options.toolbox), ["-I", "-c", "import platform; print(platform.python_version())"], hostEnv())).trim()
}

async function installNode(options: Required<Omit<PrepareOptions, "hooks" | "log">>, staging: string, log: (line: string) => void) {
  const arch = ARCH[options.arch]
  if (!arch) throw new ToolboxError(`The toolbox supports x64 and arm64 Linux, not ${options.arch}`)
  const pinned = process.env.SEYALI_TOOLBOX_NODE_VERSION?.trim()
  const version = pinned
    ? pinned.startsWith("v") ? pinned : `v${pinned}`
    : NodeIndex.parse(parseJson((await download(options.fetcher, "https://nodejs.org/dist/index.json")).toString("utf8"))).find((release) => release.lts !== false)?.version
  if (!version) throw new ToolboxError("nodejs.org lists no LTS release")
  const name = `node-${version}-${arch.node}`
  log(`Node.js ${version}: downloading ${name}.tar.gz`)
  const sums = (await download(options.fetcher, `https://nodejs.org/dist/${version}/SHASUMS256.txt`)).toString("utf8")
  const expected = sums.split("\n").map((line) => line.trim().split(/\s+/)).find((parts) => parts[1] === `${name}.tar.gz`)?.[0]
  if (!expected) throw new ToolboxError(`SHASUMS256.txt for ${version} has no ${name}.tar.gz`)
  const data = await download(options.fetcher, `https://nodejs.org/dist/${version}/${name}.tar.gz`)
  if (sha256(data) !== expected) throw new ToolboxError(`${name}.tar.gz does not match the checksum nodejs.org publishes`)
  const file = path.join(staging, `${name}.tar.gz`)
  await writeFile(file, data)
  await run("tar", ["-xzf", file, "-C", staging, "--no-same-owner"], hostEnv())
  await replace(path.join(staging, name), path.dirname(path.dirname(toolboxNode(options.toolbox))))
  return version.replace(/^v/, "")
}

async function runHooks(toolbox: string, hooks: readonly string[], log: (line: string) => void) {
  const names: string[] = []
  for (const hook of hooks) {
    const file = path.resolve(hook)
    log(`Hook ${file}`)
    const env = hostEnv({ SEYALI_TOOLBOX: toolbox, PATH: [path.join(toolbox, "python", "bin"), path.join(toolbox, "node", "bin"), path.join(toolbox, "bin"), SYSTEM_PATH].join(":") })
    await run(file, [], env, toolbox)
    names.push(path.basename(file))
  }
  return names
}

export async function prepareToolbox(options: PrepareOptions): Promise<ToolboxManifest> {
  const log = options.log ?? (() => undefined)
  const full = { toolbox: path.resolve(options.toolbox), python: options.python, fetcher: options.fetcher ?? fetch, arch: options.arch ?? process.arch }
  if (process.platform !== "linux") throw new ToolboxError("The toolbox is for the console's Linux host.")
  await mkdir(full.toolbox, { recursive: true, mode: 0o755 })
  await chmod(full.toolbox, 0o755)
  await rm(path.join(full.toolbox, "manifest.json"), { force: true })
  const staging = path.join(full.toolbox, ".staging")
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    log(`Sandbox launcher: compiling ${toolboxLauncher(full.toolbox)}`)
    const launcher = await buildLauncher(path.dirname(toolboxLauncher(full.toolbox)))
    const uv = await installUv(full, staging, log)
    const python = await installPython(full, staging, log)
    const node = await installNode(full, staging, log)
    await mkdir(path.join(full.toolbox, "bin"), { recursive: true, mode: 0o755 })
    const hooks = await runHooks(full.toolbox, options.hooks ?? [], log)
    const manifest: ToolboxManifest = { version: 1, preparedAt: Date.now(), python: { version: python }, node: { version: node }, uv: { version: uv }, hooks, launcher: launcher.digest }
    await writeFile(path.join(full.toolbox, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })
    return manifest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
