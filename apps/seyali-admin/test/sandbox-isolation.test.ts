import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { z } from "zod"
import { createSandbox, endSession, prepareLayout, sessionCommand, sessionLayout, toolboxState, type SandboxPlan, type SessionCommand, type SessionLayout, type SessionOptions } from "../src/sandbox.ts"
import { cgroupPlan, DEFAULT_LIMITS, enforcement, killCgroup, systemdRunArgs, type SandboxLimits } from "../src/sandbox-cgroup.ts"
import { buildLauncher } from "../src/sandbox-launcher.ts"
import { updateSettings } from "../src/settings.ts"
import { setup } from "./helpers.ts"
import { cgroup, fakeHost, launcher, probe, skipReason, testHost } from "./sandbox-host.ts"

const skip = skipReason || (process.arch === "x64" ? false : "the syscall numbers in these tests are for x86_64")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Result = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

function collect(child: ChildProcess): Promise<Result> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => void (stdout += chunk.toString("utf8")))
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")))
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))
  } catch {
    return false
  }
}

async function children(pid: number | undefined) {
  for (let i = 0; i < 300; i++) {
    const listed = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "")
    const pids = listed.trim().split(/\s+/).map(Number).filter((n) => n > 0)
    if (pids.length) return pids
    await sleep(10)
  }
  throw new Error(`nothing started under ${pid}`)
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await sleep(20)
  }
}

async function world(options: { maxAbi?: number; limits?: Partial<SandboxLimits>; fileSizeBytes?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-isolation-"))
  const host = testHost({ toolbox: path.join(root, "toolbox"), ...options })
  const plan: SandboxPlan = { kind: "on", host, toolbox: toolboxState(host.toolbox) }
  const commands: SessionCommand[] = []
  const processes: ChildProcess[] = []
  const session = async (name: string) => {
    const layout = sessionLayout(path.join(root, name))
    await prepareLayout(layout)
    return layout
  }
  const start = async (layout: SessionLayout, argv: string[], sessionOptions: SessionOptions = {}) => {
    const command = await sessionCommand(plan, layout, argv, {}, sessionOptions)
    commands.push(command)
    const child = spawn(command.command, command.args, { cwd: layout.work, env: command.env, stdio: ["ignore", "pipe", "pipe"] })
    processes.push(child)
    return { child, command, done: collect(child) }
  }
  const outsider = () => {
    const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" })
    processes.push(child)
    return child
  }
  const cleanup = async () => {
    for (const child of processes) child.kill("SIGKILL")
    for (const command of commands) await endSession(command)
    await rm(root, { recursive: true, force: true })
  }
  return { root, host, plan, session, start, outsider, cleanup }
}

const PROBE = String.raw`
import ctypes, errno, fcntl, json, os, signal, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
NR = dict(kill=62, tkill=200, tgkill=234, rt_sigqueueinfo=129, pidfd_open=434, pidfd_send_signal=424, kcmp=312,
          prlimit64=302, sched_setaffinity=203, sched_setscheduler=144, setpriority=141, getpriority=140, ioprio_set=251,
          get_robust_list=274, ptrace=101, process_vm_readv=310, perf_event_open=298, shmget=29, msgget=68, semget=64,
          mq_open=240, ioctl=16, fcntl=72)
def arg(a):
    return a if not isinstance(a, int) else ctypes.c_long(a)
def call(name, *args):
    r = libc.syscall(ctypes.c_long(NR[name]), *[arg(a) for a in args])
    return ("OK", r) if r >= 0 else (errno.errorcode.get(ctypes.get_errno(), str(ctypes.get_errno())), r)
targets = json.loads(sys.argv[1])
own = subprocess.Popen(["sleep", "30"])
mask = ctypes.create_string_buffer(b"\xff" * 128)
param = ctypes.create_string_buffer(8)
info = ctypes.create_string_buffer(128)
ctypes.memmove(info, (ctypes.c_int * 3)(signal.SIGUSR1, 0, -1), 12)
head, size = ctypes.c_void_p(), ctypes.c_size_t()
old = ctypes.create_string_buffer(16)
iov = ctypes.create_string_buffer(16)
out = {}
def suite(label, pid):
    r = {}
    r["kill"] = call("kill", pid, 0)[0]
    r["killStop"] = call("kill", pid, signal.SIGSTOP)[0]
    if r["killStop"] == "OK":
        call("kill", pid, signal.SIGCONT)
    r["tkill"] = call("tkill", pid, 0)[0]
    r["tgkill"] = call("tgkill", pid, pid, 0)[0]
    r["sigqueue"] = call("rt_sigqueueinfo", pid, 0, info)[0]
    r["setpriority"] = call("setpriority", 0, pid, 5)[0]
    r["prlimit"] = call("prlimit64", pid, 7, None, old)[0]
    r["affinity"] = call("sched_setaffinity", pid, 128, mask)[0]
    r["scheduler"] = call("sched_setscheduler", pid, 0, param)[0]
    r["ioprio"] = call("ioprio_set", 1, pid, (2 << 13) | 4)[0]
    r["robust"] = call("get_robust_list", pid, ctypes.byref(head), ctypes.byref(size))[0]
    r["kcmp"] = call("kcmp", os.getpid(), pid, 0, 0, 0)[0]
    status, fd = call("pidfd_open", pid, 0)
    r["pidfd"] = status
    if status == "OK":
        r["pidfdSignal"] = call("pidfd_send_signal", fd, 0, None, 0)[0]
        os.close(fd)
    try:
        dirfd = os.open("/proc/%d" % pid, os.O_RDONLY | os.O_DIRECTORY)
        r["procdirSignal"] = call("pidfd_send_signal", dirfd, 0, None, 0)[0]
        os.close(dirfd)
    except OSError as e:
        r["procdirSignal"] = errno.errorcode[e.errno]
    rd, wr = os.pipe()
    try:
        fcntl.fcntl(rd, fcntl.F_SETOWN, pid)
        r["setown"] = "OK"
    except OSError as e:
        r["setown"] = errno.errorcode[e.errno]
    os.close(rd); os.close(wr)
    r["ptrace"] = call("ptrace", 16, pid, 0, 0)[0]
    r["vmread"] = call("process_vm_readv", pid, iov, 1, iov, 1, 0)[0]
    out[label] = r
suite("own", own.pid)
suite("ownSupervisor", os.getppid())
for label, pid in targets.items():
    suite(label, pid)
out["group"] = {"own": call("kill", -os.getpgid(0), 0)[0], "self0": call("kill", 0, 0)[0], "all": call("kill", -1, 0)[0]}
if "bGroup" in targets:
    out["group"]["b"] = call("kill", -targets["bGroup"], 0)[0]
out["user"] = {"setpriority": call("setpriority", 2, 0, 5)[0], "ioprio": call("ioprio_set", 3, 0, (2 << 13) | 4)[0]}
out["ipc"] = {"shmget": call("shmget", 0, 4096, 0o600)[0], "msgget": call("msgget", 0, 0o600)[0], "semget": call("semget", 0, 1, 0o600)[0], "mq_open": call("mq_open", b"/seyali", os.O_RDWR | os.O_CREAT, 0o600, None)[0]}
out["misc"] = {"perf": call("perf_event_open", None, 0, -1, -1, 0)[0], "tiocsti": call("ioctl", 0, 0x5412, ctypes.byref(ctypes.c_char(b"x")))[0], "setownEx": call("fcntl", 0, 15, None)[0]}
own.kill()
print("RESULT " + json.dumps(out))
`

const Results = z.record(z.string(), z.record(z.string(), z.string()))

async function runProbe(w: Awaited<ReturnType<typeof world>>, layout: SessionLayout, targets: Record<string, number>) {
  await writeFile(path.join(layout.work, "probe.py"), PROBE)
  const run = await w.start(layout, ["/bin/sh", "-c", `exec python3 probe.py '${JSON.stringify(targets)}'`])
  const result = await run.done
  const line = result.stdout.split("\n").find((entry) => entry.startsWith("RESULT "))
  assert.ok(line, `the probe did not finish: ${result.stdout}\n${result.stderr}`)
  return Results.parse(JSON.parse(line.slice(7)))
}

const ON_OTHERS = ["kill", "killStop", "tkill", "tgkill", "sigqueue", "setpriority", "prlimit", "affinity", "scheduler", "ioprio", "robust", "kcmp", "pidfd", "procdirSignal", "setown", "ptrace", "vmread"]

for (const maxAbi of [undefined, 4, 3].filter((abi) => abi === undefined || abi < (probe.abi ?? 0))) {
  const label = `Landlock ABI ${maxAbi ?? probe.abi ?? "none"}`
  test(`${label}: a sandbox acts on its own processes, and gets EPERM for another sandbox, its supervisor and the console`, { skip, timeout: 60_000 }, async () => {
    const w = await world(maxAbi ? { maxAbi } : {})
    try {
      const a = await w.session("a")
      const b = await w.session("b")
      const runB = await w.start(b, ["/bin/sh", "-c", "exec sleep 60"])
      const [bPid] = await children(runB.child.pid)
      assert.ok(bPid)
      const consolePid = w.outsider().pid
      assert.ok(consolePid && runB.child.pid)
      const results = await runProbe(w, a, { b: bPid, bSupervisor: runB.child.pid, console: consolePid, bGroup: bPid })
      const own = results.own ?? {}
      for (const call of ["kill", "killStop", "tkill", "tgkill", "setpriority", "prlimit", "affinity", "scheduler", "ioprio", "robust", "pidfd", "pidfdSignal", "procdirSignal", "setown"]) assert.equal(own[call], "OK", `${call} on its own child: ${JSON.stringify(own)}`)
      assert.equal(own.ptrace, "EPERM", "ptrace is refused even on its own child")
      assert.equal(own.vmread, "EPERM", "process_vm_readv is refused even on its own child")
      for (const target of ["ownSupervisor", "b", "bSupervisor", "console"]) {
        const r = results[target] ?? {}
        for (const call of ON_OTHERS) assert.equal(r[call], "EPERM", `${call} on ${target}: ${JSON.stringify(r)}`)
      }
      assert.deepEqual(results.group, { own: "OK", self0: "OK", all: "EPERM", b: "EPERM" })
      assert.deepEqual(results.user, { setpriority: "EPERM", ioprio: "EPERM" })
      assert.deepEqual(results.ipc, { shmget: "ENOSYS", msgget: "ENOSYS", semget: "ENOSYS", mq_open: "ENOSYS" })
      assert.deepEqual(results.misc, { perf: "EPERM", tiocsti: "EPERM", setownEx: "EPERM" })
      assert.ok(alive(bPid) && alive(consolePid), "B and the console are untouched")
    } finally {
      await w.cleanup()
    }
  })
}

test("a pid that once was another sandbox's and now is the console's is still refused", { skip: skip || (existsSync("/proc/sys/kernel/ns_last_pid") && process.getuid?.() === 0 ? false : "forcing pid reuse needs root"), timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4 })
  try {
    const a = await w.session("a")
    const b = await w.session("b")
    const runB = await w.start(b, ["/bin/sh", "-c", "exec sleep 60"])
    const [bPid] = await children(runB.child.pid)
    assert.ok(bPid)
    runB.child.kill("SIGKILL")
    await runB.done
    await endSession(runB.command)
    await until("B's pid to be free", () => !existsSync(`/proc/${bPid}`), 30_000)
    let reused: ChildProcess | null = null
    for (let attempt = 0; attempt < 200 && !reused; attempt++) {
      await writeFile("/proc/sys/kernel/ns_last_pid", String(bPid - 1))
      const candidate = w.outsider()
      if (candidate.pid === bPid) reused = candidate
      else candidate.kill("SIGKILL")
    }
    assert.ok(reused, `the kernel did not hand out pid ${bPid} again`)
    const results = await runProbe(w, a, { reused: bPid })
    for (const call of ON_OTHERS) assert.equal(results.reused?.[call], "EPERM", `${call} on the reused pid: ${JSON.stringify(results.reused)}`)
    assert.ok(alive(bPid), "the console's process with the reused pid survives")
  } finally {
    await w.cleanup()
  }
})

test("a fork bomb in A stops at its task limit while B keeps working", { skip, timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4, limits: { tasks: 40 } })
  try {
    const a = await w.session("a")
    const b = await w.session("b")
    const bomb = [
      "import os, time",
      "n = 0",
      "try:",
      "    while True:",
      "        p = os.fork()",
      "        if p == 0:",
      "            time.sleep(30)",
      "            os._exit(0)",
      "        n += 1",
      "except OSError as e:",
      "    print('STOPPED', n, e.errno, flush=True)",
    ].join("\n")
    await writeFile(path.join(a.work, "bomb.py"), bomb)
    const runA = await w.start(a, ["/bin/sh", "-c", "python3 bomb.py; echo A_DONE"])
    const runB = await w.start(b, ["/bin/sh", "-c", "for i in 1 2 3 4 5; do sh -c 'echo B_$0' $i; done"])
    const [resultA, resultB] = await Promise.all([runA.done, runB.done])
    const stopped = /STOPPED (\d+) 11/.exec(resultA.stdout)
    assert.ok(stopped, `the fork bomb was not stopped with EAGAIN: ${resultA.stdout}\n${resultA.stderr}`)
    assert.ok(Number(stopped[1]) <= 40, `it made ${stopped[1]} processes`)
    assert.match(resultA.stdout, /A_DONE/)
    assert.equal(resultB.code, 0)
    assert.match(resultB.stdout, /B_5/)
  } finally {
    await w.cleanup()
  }
})

test("a memory hog in A is killed while B survives", { skip, timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4, limits: { memoryBytes: 96 * 1024 ** 2 } })
  try {
    const a = await w.session("a")
    const b = await w.session("b")
    const runB = await w.start(b, ["/bin/sh", "-c", "exec sleep 60"])
    const [bPid] = await children(runB.child.pid)
    assert.ok(bPid)
    const hog = "import time\nchunks = []\nfor i in range(200):\n    chunks.append(b'x' * (16 * 1024 * 1024))\n    time.sleep(0.02)\nprint('SURVIVED', flush=True)\n"
    await writeFile(path.join(a.work, "hog.py"), hog)
    const runA = await w.start(a, ["/bin/sh", "-c", "python3 hog.py; echo exit=$?"])
    const result = await runA.done
    assert.doesNotMatch(result.stdout, /SURVIVED/)
    assert.match(result.stdout, /exit=137/, `${result.stdout}\n${result.stderr}`)
    if (!w.host.cgroup.controllers.includes("memory")) assert.match(result.stderr, /over its memory limit/)
    assert.ok(alive(bPid), "B survives")
  } finally {
    await w.cleanup()
  }
})

test("a disk fill in A is stopped by the watchdog", { skip, timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4, fileSizeBytes: 1024 * 1024, limits: { diskBytes: 4 * 1024 * 1024, diskCheckMs: 200 } })
  try {
    const a = await w.session("a")
    const runA = await w.start(a, ["/bin/sh", "-c", "i=0; while true; do head -c 500000 /dev/urandom > f$i; i=$((i+1)); sleep 0.02; done"])
    const result = await runA.done
    assert.equal(result.code, 137, result.stderr)
    assert.match(result.stderr, /^seyali-sandbox: stopped: the session's folders use \d+ MB, over its disk limit of 4 MB/m)
  } finally {
    await w.cleanup()
  }
})

test("ending A leaves none of its processes, even ones it started in new sessions", { skip, timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4 })
  try {
    const a = await w.session("a")
    const runA = await w.start(a, ["/bin/sh", "-c", "setsid sleep 61 & echo BG=$!; (sleep 62 &) ; sleep 0.2; echo DONE"])
    const pids = await children(runA.child.pid)
    const payload = path.join(runA.command.cgroup?.path ?? "", "sandbox")
    const procs = (await readFile(path.join(payload, "cgroup.procs"), "utf8")).trim().split("\n").map(Number)
    const result = await runA.done
    assert.match(result.stdout, /DONE/)
    const background = Number(/BG=(\d+)/.exec(result.stdout)?.[1])
    for (const pid of [...pids, ...procs, background]) await until(`process ${pid} to be gone`, () => !alive(pid), 3_000)
    assert.ok(!existsSync(payload), "the supervisor removed the sandbox's cgroup")
  } finally {
    await w.cleanup()
  }
})

test("when the supervisor dies, A dies: its first process at once, and the rest when the console ends the session", { skip, timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4 })
  try {
    const a = await w.session("a")
    const runA = await w.start(a, ["/bin/sh", "-c", "sleep 63 & exec sleep 64"])
    const [first] = await children(runA.child.pid)
    assert.ok(first)
    const payload = path.join(runA.command.cgroup?.path ?? "", "sandbox")
    await until("both processes to start", async () => (await readFile(path.join(payload, "cgroup.procs"), "utf8")).trim().split("\n").length >= 2)
    const procs = (await readFile(path.join(payload, "cgroup.procs"), "utf8")).trim().split("\n").map(Number)
    const exited = new Promise((resolve) => runA.child.once("exit", resolve))
    runA.child.kill("SIGKILL")
    await exited
    await until("the first process to die with its supervisor", () => !alive(first), 3_000)
    assert.ok(procs.some((pid) => pid !== first && alive(pid)), "the rest outlive the supervisor until the console ends the session")
    await endSession(runA.command)
    for (const pid of procs) await until(`process ${pid} to be gone`, () => !alive(pid), 3_000)
    await runA.done
    assert.ok(!existsSync(runA.command.cgroup?.path ?? ""), "the run's cgroup is removed")
  } finally {
    await w.cleanup()
  }
})

test("each run binds only its own ports and cannot connect to another run's ports", { skip: skip || ((probe.abi ?? 0) >= 4 ? false : "needs Landlock ABI 4"), timeout: 60_000 }, async () => {
  const w = await world({ maxAbi: 4 })
  const outside = createServer((socket) => {
    socket.on("error", () => undefined)
    socket.end("outside")
  })
  await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", resolve))
  const address = outside.address()
  const outsidePort = address !== null && typeof address === "object" ? address.port : 0
  try {
    const a = await w.session("a")
    const b = await w.session("b")
    const runB = await w.start(b, ["/bin/sh", "-c", `exec python3 -c "import os, socket, time; s = socket.socket(); s.bind(('127.0.0.1', int(os.environ['PORT']))); s.listen(); print('LISTENING', os.environ['PORT'], flush=True); time.sleep(30)"`])
    let listening = ""
    runB.child.stdout?.on("data", (chunk: Buffer) => void (listening += chunk.toString("utf8")))
    await until("B to listen", () => listening.includes("LISTENING"))
    const bPort = runB.command.ports?.from ?? 0
    const script = [
      "import os, socket",
      "def attempt(kind, port):",
      "    s = socket.socket()",
      "    try:",
      "        s.bind(('127.0.0.1', port)) if kind == 'bind' else s.connect(('127.0.0.1', port))",
      "        return 'OK'",
      "    except OSError as e:",
      "        return e.__class__.__name__",
      "    finally:",
      "        s.close()",
      `print('OWN', attempt('bind', int(os.environ['PORT'])), 'EPHEMERAL', attempt('bind', 0), 'COMMON', attempt('bind', 5432), 'OTHER', attempt('connect', ${bPort}), 'OUTSIDE', attempt('connect', ${outsidePort}))`,
    ].join("\n")
    await writeFile(path.join(a.work, "ports.py"), script)
    const result = await (await w.start(a, ["/bin/sh", "-c", "python3 ports.py"])).done
    assert.match(result.stdout, /OWN OK EPHEMERAL OK COMMON PermissionError OTHER PermissionError OUTSIDE OK/, result.stderr)
  } finally {
    outside.close()
    await w.cleanup()
  }
})

test("the supervisor's overhead on a signal-heavy loop", { skip, timeout: 120_000 }, async (t) => {
  const w = await world({ maxAbi: 4 })
  try {
    const a = await w.session("a")
    const loop = "import os, subprocess, time\nc = subprocess.Popen(['sleep', '30'])\nt = time.perf_counter()\nfor _ in range(100000):\n    os.kill(c.pid, 0)\nprint('SECONDS %.3f' % (time.perf_counter() - t))\nc.kill()\n"
    await writeFile(path.join(a.work, "loop.py"), loop)
    const outside = await collect(spawn("python3", [path.join(a.work, "loop.py")], { stdio: ["ignore", "pipe", "pipe"] }))
    const inside = await (await w.start(a, ["/bin/sh", "-c", "python3 loop.py"])).done
    const seconds = (result: Result) => Number(/SECONDS ([\d.]+)/.exec(result.stdout)?.[1] ?? Number.NaN)
    const plain = seconds(outside)
    const sandboxed = seconds(inside)
    assert.ok(Number.isFinite(plain) && Number.isFinite(sandboxed), `${outside.stdout}${outside.stderr}${inside.stdout}${inside.stderr}`)
    t.diagnostic(`100000 kill(child, 0): ${plain.toFixed(3)} s unsandboxed, ${sandboxed.toFixed(3)} s sandboxed, ${(((sandboxed - plain) / 100_000) * 1e6).toFixed(1)} us added per call`)
    assert.ok(sandboxed < 60, "the supervisor answers fast enough")
  } finally {
    await w.cleanup()
  }
})

test("the console fails closed when the launcher is missing, changed, or built from older source", async () => {
  const t = setup()
  updateSettings(t.db, { sandbox: { enabled: true } })
  const ok = { ...probe, ok: true, landlock: true, seccomp: true, notify: true, abi: 4, reason: null }
  const good = fakeHost(ok)
  assert.equal(createSandbox(t.db, good).plan().kind, "on")
  const reasonOf = (plan: SandboxPlan) => (plan.kind === "blocked" ? plan.reason : `not blocked: ${plan.kind}`)
  const missing = { ...good, launcher: { path: "/nonexistent/seyali-sandbox", digest: good.launcher.digest } }
  assert.match(reasonOf(createSandbox(t.db, missing).plan()), /launcher .* is missing/)
  const digest = good.launcher.digest
  assert.ok(digest)
  const changed = { ...good, launcher: { path: good.launcher.path, digest: { ...digest, sha256: "0".repeat(64) } } }
  assert.match(reasonOf(createSandbox(t.db, changed).plan()), /does not match the checksum/)
  const stale = { ...good, launcher: { path: good.launcher.path, digest: { ...digest, source: "0".repeat(64) } } }
  assert.match(reasonOf(createSandbox(t.db, stale).plan()), /older seyali-sandbox\.c/)
  const unrecorded = { ...good, launcher: { path: good.launcher.path, digest: null } }
  assert.match(reasonOf(createSandbox(t.db, unrecorded).plan()), /no checksum/)
  const noCgroup = fakeHost(ok, { kind: "none", reason: "no cgroup here", controllers: [] })
  assert.deepEqual(createSandbox(t.db, noCgroup).plan(), { kind: "blocked", reason: "The cloud sandbox is on, but this host cannot run it: no cgroup here" })
  await assert.rejects(sessionCommand(createSandbox(t.db, stale).plan(), sessionLayout("/nonexistent"), ["/bin/true"], {}), /older seyali-sandbox\.c/)
})

test("the supervisor refuses to start outside its cgroup, so nothing runs", { skip, timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-isolation-"))
  try {
    const layout = sessionLayout(path.join(root, "a"))
    await prepareLayout(layout)
    await writeFile(path.join(root, "policy.json"), JSON.stringify({ version: 1, rules: [], env: {}, cwd: layout.work, command: ["/bin/echo", "SHOULD_NOT_RUN"], cgroup: { path: path.join(root, "not-a-cgroup"), create: true } }))
    const result = await collect(spawn(launcher.path, ["run", "--policy", path.join(root, "policy.json")], { stdio: ["ignore", "pipe", "pipe"] }))
    assert.equal(result.code, 125)
    assert.match(result.stderr, /^seyali-sandbox: the cgroup .* is not under/m)
    assert.doesNotMatch(result.stdout, /SHOULD_NOT_RUN/)
    await writeFile(path.join(root, "policy.json"), JSON.stringify({ version: 1, rules: [], env: {}, cwd: layout.work, command: ["/bin/echo", "SHOULD_NOT_RUN"] }))
    const without = await collect(spawn(launcher.path, ["run", "--policy", path.join(root, "policy.json")], { stdio: ["ignore", "pipe", "pipe"] }))
    assert.equal(without.code, 125)
    assert.match(without.stderr, /^seyali-sandbox: the policy needs a cgroup/m)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a build checks the source it was built from", { skip: existsSync(launcher.path) ? false : "gcc is not available", timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seyali-launcher-"))
  try {
    const built = await buildLauncher(dir)
    assert.match(built.digest.sha256, /^[0-9a-f]{64}$/)
    const version = await collect(spawn(built.path, ["version"], { stdio: ["ignore", "pipe", "pipe"] }))
    assert.match(version.stdout, /^seyali-sandbox \d+\.\d+\.\d+$/m)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("through systemd-run, the launcher runs in the scope systemd made and keeps the run in its sandbox cgroup", { skip, timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-isolation-"))
  const parent = cgroup.kind === "parent" ? cgroup.root : ""
  try {
    const fake = path.join(root, "systemd-run")
    await writeFile(
      fake,
      [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > "$SEYALI_FAKE_ARGS"',
        'for a in "$@"; do case "$a" in --unit=*) unit="${a#--unit=}";; esac; done',
        'while [ "$1" != "--" ]; do shift; done; shift',
        'mkdir "$SEYALI_FAKE_SCOPES/$unit.scope" && echo $$ > "$SEYALI_FAKE_SCOPES/$unit.scope/cgroup.procs" && exec "$@"',
      ].join("\n"),
      { mode: 0o755 },
    )
    const host = { ...testHost({ toolbox: path.join(root, "toolbox"), maxAbi: 4 }), cgroup: { kind: "systemd" as const, run: fake, root: parent, controllers: [], env: { SEYALI_FAKE_SCOPES: parent, SEYALI_FAKE_ARGS: path.join(root, "args") } } }
    const layout = sessionLayout(path.join(root, "a"))
    await prepareLayout(layout)
    const command = await sessionCommand({ kind: "on", host, toolbox: toolboxState(host.toolbox) }, layout, ["/bin/sh", "-c", "cat /proc/self/cgroup"], {})
    try {
      const result = await collect(spawn(command.command, command.args, { cwd: layout.work, env: command.env, stdio: ["ignore", "pipe", "pipe"] }))
      const unit = path.basename(command.cgroup?.path ?? "", ".scope")
      assert.match(unit, /^seyali-sbx-[0-9a-f]{16}$/)
      assert.match(result.stdout, new RegExp(`/${unit}\\.scope/sandbox$`, "m"), result.stderr)
      const args = (await readFile(path.join(root, "args"), "utf8")).trim().split("\n")
      assert.deepEqual(args, [...systemdRunArgs(unit, host.limits), "--", launcher.path, "run", "--policy", layout.policy])
    } finally {
      await endSession(command)
      await rmdir(command.cgroup?.path ?? path.join(root, "none")).catch(() => undefined)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("systemd-run gets a delegated scope per run with limits a little above the run's own, for the supervisor", () => {
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, memoryBytes: 2 * 1024 ** 3, cpuPercent: 150, tasks: 256, ioWeight: 40 }
  assert.deepEqual(systemdRunArgs("seyali-sbx-0123abcd", limits), [
    "--user",
    "--scope",
    "--collect",
    "--quiet",
    "--unit=seyali-sbx-0123abcd",
    "--slice=app.slice",
    "-p",
    "Delegate=yes",
    "-p",
    `MemoryMax=${2 * 1024 ** 3 + 256 * 1024 ** 2}`,
    "-p",
    "MemorySwapMax=0",
    "-p",
    "CPUQuota=200%",
    "-p",
    "TasksMax=288",
    "-p",
    "IOWeight=40",
  ])
})

test("the cgroup plan follows the host, and missing controllers are reported with what replaces them", async () => {
  const cgroupProbe = { mount: "/sys/fs/cgroup", self: "/user.slice/user-1000.slice/user@1000.service/app.slice/seyali.service", userManager: "/user.slice/user-1000.slice/user@1000.service", controllers: ["cpu", "memory", "pids"], parent: null, parentWritable: false, parentControllers: [] }
  const systemd = cgroupPlan(cgroupProbe, { parent: null, systemdRun: "/usr/bin/systemd-run", env: { XDG_RUNTIME_DIR: "/run/user/1000" } })
  assert.deepEqual(systemd, { kind: "systemd", run: "/usr/bin/systemd-run", root: "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice", controllers: ["cpu", "memory", "pids"], env: { XDG_RUNTIME_DIR: "/run/user/1000" } })
  const ways = enforcement(systemd)
  assert.equal(ways.memory, "cgroup memory.max")
  assert.equal(ways.tasks, "cgroup pids.max")
  assert.match(ways.io, /^not weighted/)
  assert.equal(cgroupPlan(cgroupProbe, { parent: null, systemdRun: null, env: {} }).kind, "none")
  assert.equal(cgroupPlan({ ...cgroupProbe, userManager: null }, { parent: null, systemdRun: "/usr/bin/systemd-run", env: { XDG_RUNTIME_DIR: "/run/user/1000" } }).kind, "none")
  const parent = cgroupPlan({ ...cgroupProbe, parent: "/sys/fs/cgroup/seyali", parentWritable: true, parentControllers: [] }, { parent: "/sys/fs/cgroup/seyali", systemdRun: null, env: {} })
  assert.deepEqual(parent, { kind: "parent", root: "/sys/fs/cgroup/seyali", controllers: [] })
  assert.match(enforcement(parent).memory, /^the supervisor/)
  assert.match(enforcement(parent).tasks, /^the supervisor/)
  assert.equal(cgroupPlan({ ...cgroupProbe, parent: "/sys/fs/cgroup/seyali", parentWritable: false, parentControllers: [] }, { parent: "/sys/fs/cgroup/seyali", systemdRun: null, env: {} }).kind, "none")
  const t = setup()
  updateSettings(t.db, { sandbox: { enabled: true } })
  const status = createSandbox(t.db, fakeHost({ ...probe, ok: true, abi: 4 }, parent)).status()
  assert.equal(status.cgroup?.kind, "parent")
  assert.ok(status.warnings.some((warning) => warning.startsWith("cpu: not limited")), JSON.stringify(status.warnings))
})

test("ending a session writes cgroup.kill and removes the folders it made, on a fake cgroup tree", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-fake-cgroup-"))
  try {
    const scope = path.join(root, "seyali-sbx-00ff")
    await mkdir(path.join(scope, "sandbox"), { recursive: true })
    await mkdir(path.join(scope, "supervisor"), { recursive: true })
    await writeFile(path.join(scope, "cgroup.events"), "populated 0\nfrozen 0\n")
    await killCgroup({ path: scope, owned: false })
    assert.equal(await readFile(path.join(scope, "cgroup.kill"), "utf8"), "1")
    assert.ok(!existsSync(path.join(scope, "sandbox")) && !existsSync(path.join(scope, "supervisor")))
    assert.ok(existsSync(scope), "a systemd scope is left for systemd to collect")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
