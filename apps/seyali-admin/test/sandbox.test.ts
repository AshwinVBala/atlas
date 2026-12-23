import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { automationRunSchema } from "@openwork/types/automations"
import { z } from "zod"
import { markCloudWorkerSeen, startCloudRun, waitForRun } from "../src/automations.ts"
import { authenticate, getMember } from "../src/identity.ts"
import { createServices } from "../src/remote-sessions-api.ts"
import { createSandbox, endSession, prepareLayout, sessionCommand, sessionLayout, toolboxState, writeSecret, type SandboxHost, type SandboxPlan, type SessionCommand, type SessionLayout } from "../src/sandbox.ts"
import { readSettings, updateSettings } from "../src/settings.ts"
import { startCloudWorker, type Spawn, type SpawnInput } from "../src/worker.ts"
import { automationSetup, PUBLIC_URL, setup } from "./helpers.ts"
import { fakeHost as fakeOf, launcher, probe, skipReason as skip, testHost } from "./sandbox-host.ts"

type Result = { code: number | null; stdout: string; stderr: string }

function collect(child: ChildProcess): Promise<Result> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => void (stdout += chunk.toString("utf8")))
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")))
    child.once("close", (code) => resolve({ code, stdout, stderr }))
  })
}

async function world(maxAbi: number | undefined) {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-sandbox-"))
  const host: SandboxHost = testHost({ toolbox: path.join(root, "toolbox"), fileSizeBytes: 4096, ...(maxAbi ? { maxAbi } : {}) })
  const consoleDir = path.join(root, "console")
  await mkdir(consoleDir, { recursive: true })
  await writeFile(path.join(consoleDir, "seyali-admin.db"), "console database")
  const userHome = path.join(root, "user-home")
  await mkdir(path.join(userHome, ".ssh"), { recursive: true })
  await writeFile(path.join(userHome, ".ssh", "id_ed25519"), "user private key")
  const session = async (name: string) => {
    const layout = sessionLayout(path.join(root, "handoff", name))
    await prepareLayout(layout)
    await writeFile(path.join(layout.work, "notes.txt"), `${name} notes`)
    const keyFile = await writeSecret(layout, "model-key", `sey_key_of_${name}`)
    await writeSecret(layout, "other-secret", "secret not given to this run")
    return { layout, keyFile }
  }
  const a = await session("a")
  const b = await session("b")
  const plan: SandboxPlan = { kind: "on", host, toolbox: toolboxState(host.toolbox) }
  const commands: SessionCommand[] = []
  const start = async (layout: SessionLayout, script: string, env: Record<string, string> = {}) => {
    const command = await sessionCommand(plan, layout, ["/bin/sh", "-c", script], env)
    commands.push(command)
    return spawn(command.command, command.args, { cwd: layout.work, env: command.env, stdio: ["ignore", "pipe", "pipe"] })
  }
  const run = async (layout: SessionLayout, script: string, env: Record<string, string> = {}) => collect(await start(layout, script, env))
  const cleanup = async () => {
    for (const command of commands) await endSession(command)
    await rm(root, { recursive: true, force: true })
  }
  return { root, host, consoleDir, userHome, a, b, plan, start, run, cleanup }
}

async function payloadPid(supervisor: number | undefined) {
  for (let i = 0; i < 200; i++) {
    const children = await readFile(`/proc/${supervisor}/task/${supervisor}/children`, "utf8").catch(() => "")
    const first = Number(children.trim().split(/\s+/)[0])
    if (first > 0) return first
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`the sandbox under ${supervisor} did not start`)
}

const denied = (result: Result, marker: string) => assert.ok(!result.stdout.includes(marker), `${marker} leaked: ${result.stdout}`)

test("the launcher probe reports Landlock, its ABI, the seccomp filter and the supervisor", { skip }, () => {
  assert.equal(probe.landlock, true)
  assert.ok((probe.abi ?? 0) >= 3)
  assert.equal(probe.seccomp, true)
  assert.equal(probe.notify, true)
  assert.ok(probe.cgroup?.mount, "a cgroup v2 file system is found")
})

for (const maxAbi of [undefined, 4, 3].filter((abi) => abi === undefined || abi < (probe.abi ?? 0))) {
  const label = maxAbi ? `Landlock ABI ${maxAbi}` : `Landlock ABI ${probe.abi ?? "none"}`
  test(`${label}: a sandboxed command reads the system, writes only its own session, and sees nothing else`, { skip }, async () => {
    const w = await world(maxAbi)
    try {
      const result = await w.run(
        w.a.layout,
        [
          "cat /etc/passwd >/dev/null && echo READ_ETC",
          "ls /usr/bin >/dev/null && echo LIST_USR",
          "echo hi > made.txt && cat made.txt && echo WRITE_WORK",
          'echo hi > "$HOME/h" && echo hi > "$TMPDIR/t" && echo hi > "$XDG_CACHE_HOME/c" && echo WRITE_PRIVATE',
          'cat "$PARAFRAMES_MODEL_API_KEY_FILE" && echo READ_OWN_KEY',
        `ls ${w.a.layout.secrets} && echo LIST_OWN_SECRETS`,
        `cat ${w.a.layout.secrets}/other-secret`,
          `echo x > ${w.a.layout.secrets}/model-key && echo WROTE_OWN_KEY`,
          `truncate -s 0 ${w.a.layout.secrets}/model-key && echo TRUNCATED_OWN_KEY`,
          "echo x > /usr/sandbox-escape && echo WROTE_USR",
          "echo x > /etc/sandbox-escape && echo WROTE_ETC",
          `cat ${w.b.layout.work}/notes.txt`,
          `ls ${w.b.layout.root} && echo LIST_SIBLING`,
          `cat ${w.b.keyFile}`,
          `cat ${w.consoleDir}/seyali-admin.db`,
          `ls ${w.consoleDir} && echo LIST_CONSOLE`,
          `cat ${w.userHome}/.ssh/id_ed25519`,
          `ls ${w.userHome} && echo LIST_HOME`,
          `ls ${w.root} && echo LIST_ROOT`,
          "ls /tmp && echo LIST_TMP",
          "ls / && echo LIST_SLASH",
          "ulimit -c",
        ].join("; "),
        { PARAFRAMES_MODEL_API_KEY_FILE: w.a.keyFile },
      )
      for (const marker of ["READ_ETC", "LIST_USR", "WRITE_WORK", "WRITE_PRIVATE", "sey_key_of_a", "READ_OWN_KEY"]) assert.ok(result.stdout.includes(marker), `${marker} missing: ${result.stdout}\n${result.stderr}`)
      for (const marker of ["LIST_OWN_SECRETS", "secret not given to this run", "WROTE_OWN_KEY", "TRUNCATED_OWN_KEY", "WROTE_USR", "WROTE_ETC", "b notes", "LIST_SIBLING", "sey_key_of_b", "console database", "LIST_CONSOLE", "user private key", "LIST_HOME", "LIST_ROOT", "LIST_TMP", "LIST_SLASH"]) denied(result, marker)
      assert.match(result.stdout, /^0$/m, "core dumps are off")
      assert.equal(await readFile(w.a.keyFile, "utf8"), "sey_key_of_a", "the read-only secret is untouched")
    } finally {
      await w.cleanup()
    }
  })

  test(`${label}: symbolic links, .., hard links and renames do not reach outside the session`, { skip }, async () => {
    const w = await world(maxAbi)
    try {
      await symlink(w.b.layout.work, path.join(w.a.layout.work, "planted"))
      const outside = path.join(w.root, "outside.txt")
      const result = await w.run(
        w.a.layout,
        [
          `ln -s ${w.b.layout.work}/notes.txt link && cat link`,
          "cat planted/notes.txt",
          `cat ${w.a.layout.work}/../../b/work/notes.txt`,
          `(cd ${w.a.layout.work}/../../b/work && cat notes.txt)`,
          `ln ${w.b.layout.work}/notes.txt hard 2>&1 && echo HARD_LINKED`,
          `mv ${w.b.layout.work}/notes.txt stolen.txt 2>&1 && echo MOVED_IN`,
          `echo out > mine.txt && mv mine.txt ${outside} 2>&1 && echo MOVED_OUT`,
          `ln mine.txt ${w.b.layout.work}/dropped 2>&1 && echo LINKED_OUT`,
          `mv made-later ${w.a.layout.tmp}/x 2>/dev/null; echo inside > t.txt && mv t.txt "$TMPDIR/t.txt" && echo MOVED_WITHIN`,
        ].join("; "),
      )
      for (const marker of ["b notes", "HARD_LINKED", "MOVED_IN", "MOVED_OUT", "LINKED_OUT"]) denied(result, marker)
      assert.ok(result.stdout.includes("MOVED_WITHIN"), `${result.stdout}\n${result.stderr}`)
      assert.equal(await readFile(path.join(w.b.layout.work, "notes.txt"), "utf8"), "b notes")
      await assert.rejects(readFile(outside))
    } finally {
      await w.cleanup()
    }
  })

  test(`${label}: another session's process, and the console, cannot be inspected through /proc, and secrets are not in any environment`, { skip }, async () => {
    const w = await world(maxAbi)
    const victims: ChildProcess[] = []
    try {
      const passwordFile = await writeSecret(w.b.layout, "server-password", "engine-password-of-b")
      const supervisor = await w.start(w.b.layout, "exec sleep 30", { PARAFRAMES_MODEL_API_KEY_FILE: w.b.keyFile, OPENCODE_SERVER_PASSWORD_FILE: passwordFile })
      victims.push(supervisor)
      const outsider = spawn("/bin/sleep", ["30"], { cwd: w.consoleDir, env: { SEYALI_CONSOLE_SECRET: "console-secret" }, stdio: "ignore" })
      victims.push(outsider)
      const engine = { pid: await payloadPid(supervisor.pid) }
      await new Promise((resolve) => setTimeout(resolve, 300))
      const environ = await readFile(`/proc/${engine.pid}/environ`, "utf8")
      assert.ok(environ.includes("PARAFRAMES_MODEL_API_KEY_FILE="), "the console can see the engine's environment")
      assert.ok(!environ.includes("sey_key_of_b") && !environ.includes("engine-password-of-b"), "and it holds only file names, never the secrets")
      const probes = (pid: number | undefined) =>
        [`cat /proc/${pid}/environ`, `ls /proc/${pid}/cwd/ && echo CWD_${pid}`, `cat /proc/${pid}/root/etc/hostname && echo ROOT_${pid}`, `ls -l /proc/${pid}/fd && echo FD_${pid}`, `cat /proc/${pid}/cmdline >/dev/null && echo CMDLINE_${pid}`].join("; ")
      const result = await w.run(w.a.layout, [probes(engine.pid), probes(outsider.pid), probes(supervisor.pid), `cat ${w.b.keyFile}`, `cat ${passwordFile}`].join("; "))
      for (const pid of [engine.pid, outsider.pid, supervisor.pid]) for (const marker of [`CWD_${pid}`, `ROOT_${pid}`, `FD_${pid}`]) denied(result, marker)
      for (const marker of ["sey_key_of_b", "engine-password-of-b", "console-secret", "SEYALI_CONSOLE_SECRET", "PARAFRAMES_MODEL_API_KEY_FILE"]) denied(result, marker)
      assert.ok(result.stdout.includes(`CMDLINE_${engine.pid}`), "process lists stay visible, as documented")
      const own = await w.run(w.b.layout, `sleep 0.2 & cat /proc/$!/environ | tr '\\0' '\\n' | grep -c SEYALI_SANDBOX; wait`)
      assert.match(own.stdout, /^1$/m, "inside one session, processes still see each other")
    } finally {
      for (const victim of victims) victim.kill("SIGKILL")
      await w.cleanup()
    }
  })

  test(`${label}: Unix sockets outside the sandbox cannot be reached, so the user's service manager and agents stay out of reach`, { skip }, async () => {
    const w = await world(maxAbi)
    const socketPath = path.join(w.root, "user-bus.sock")
    const server = createServer((connection) => connection.end("connected"))
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const result = await w.run(w.a.layout, [`python3 -c "import socket; s = socket.socket(socket.AF_UNIX); s.connect('${socketPath}'); print(s.recv(20))"`, "python3 -c \"import socket; a, b = socket.socketpair(); a.send(b'pair'); print(b.recv(4))\""].join("; "))
      denied(result, "connected")
      assert.match(result.stderr, /PermissionError/)
      assert.ok(result.stdout.includes("b'pair'"), `socket pairs still work: ${result.stdout}\n${result.stderr}`)
    } finally {
      server.close()
      await w.cleanup()
    }
  })

  test(`${label}: the launcher caps file size and fails closed with a clear reason`, { skip }, async () => {
    const w = await world(maxAbi)
    try {
      const big = await w.run(w.a.layout, "head -c 10000 /dev/zero > big.bin; echo status=$?")
      assert.match(big.stdout, /status=(1|153)/, "writing past the cap fails")
      await rm(w.a.layout.home, { recursive: true })
      await symlink(w.userHome, w.a.layout.home)
      const linked = await w.run(w.a.layout, "echo SHOULD_NOT_RUN")
      assert.equal(linked.code, 125)
      assert.match(linked.stderr, /^seyali-sandbox: .*is a symbolic link/m)
      denied(linked, "SHOULD_NOT_RUN")
      const broken = await collect(spawn(launcher.path, ["run", "--policy", path.join(w.root, "missing.json")], { stdio: ["ignore", "pipe", "pipe"] }))
      assert.equal(broken.code, 125)
      assert.match(broken.stderr, /^seyali-sandbox: cannot read the policy/m)
    } finally {
      await w.cleanup()
    }
  })
}

test("the sandbox setting: on by default once the host can run it, and a blocked sandbox never runs unsandboxed", async () => {
  const t = setup()
  const fake = (ok: boolean): SandboxHost => fakeOf({ ...probe, ok, landlock: ok, reason: ok ? null : "the kernel was built without Landlock" })
  const unavailable = createSandbox(t.db, fake(false))
  unavailable.adopt()
  assert.equal(readSettings(t.db).sandbox.enabled, null)
  assert.deepEqual(unavailable.plan(), { kind: "off" }, "a host without Landlock runs as before until an admin turns the sandbox on")
  assert.match(unavailable.status().reason ?? "", /without Landlock/)
  const available = createSandbox(t.db, fake(true))
  available.adopt()
  assert.equal(readSettings(t.db).sandbox.enabled, true, "a host that can sandbox turns it on")
  assert.equal(available.plan().kind, "on")
  const later = createSandbox(t.db, fake(false))
  assert.deepEqual(later.plan(), { kind: "blocked", reason: "The cloud sandbox is on, but this host cannot run it: the kernel was built without Landlock" })
  await assert.rejects(sessionCommand(later.plan(), sessionLayout("/nonexistent"), ["/bin/true"], {}), /cannot run it/)
  updateSettings(t.db, { sandbox: { enabled: false } })
  assert.deepEqual(later.plan(), { kind: "off" }, "an admin may turn it off")
  assert.equal(createSandbox(t.db, null).plan().kind, "off")
})

test("an ABI older than 3 is refused before anything runs", { skip }, async () => {
  const w = await world(2)
  try {
    const result = await w.run(w.a.layout, "echo SHOULD_NOT_RUN")
    assert.equal(result.code, 125)
    assert.match(result.stderr, /^seyali-sandbox: Landlock ABI 2 is too old/m)
    denied(result, "SHOULD_NOT_RUN")
  } finally {
    await w.cleanup()
  }
})

function fakeHost(ok: boolean): SandboxHost {
  return fakeOf({ ...probe, ok, landlock: ok, seccomp: ok, notify: ok, abi: ok ? 4 : null, reason: ok ? null : "Landlock is not enabled at boot" })
}

async function cloudRun(sandbox: (db: Parameters<typeof createSandbox>[0]) => ReturnType<typeof createSandbox>) {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  await t.admin("PUT", "/policies/models", { defaultModel: "qwen-coder" })
  markCloudWorkerSeen(t.db)
  const root = await mkdtemp(path.join(tmpdir(), "seyali-worker-"))
  const launches: { input: SpawnInput; policy: string; key: string }[] = []
  const spawnFake: Spawn = (input) => {
    const policyFile = input.args.at(-1) ?? ""
    const policy = input.args.includes("--policy") ? readFileSync(policyFile, "utf8") : ""
    const keyFile = z.object({ env: z.record(z.string(), z.string()) }).safeParse(policy ? JSON.parse(policy) : {})
    const file = keyFile.success ? keyFile.data.env.PARAFRAMES_MODEL_API_KEY_FILE : undefined
    launches.push({ input, policy, key: file ? readFileSync(file, "utf8") : "" })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    setImmediate(() => {
      stdout.end(`${JSON.stringify({ type: "text", part: { messageID: "msg_1", text: "done" } })}\n`)
      stderr.end()
    })
    return { stdout, stderr, exited: Promise.resolve({ code: 0 }), kill: () => undefined }
  }
  const owner = getMember(t.db, dev.record.id)
  assert.ok(owner)
  const worker = startCloudWorker(t.db, { bin: "/usr/bin/env", root, spawn: spawnFake, sandbox: sandbox(t.db), pollMs: 10, heartbeatMs: 10 })
  try {
    const runId = startCloudRun(t.db, owner, { instructions: "Run the tests", name: "Tests", trigger: "manual" })
    return { finished: automationRunSchema.parse(await waitForRun(t.db, runId, 5_000, 10)), launches, root, runId, db: t.db }
  } finally {
    await worker.stop()
    await rm(root, { recursive: true, force: true })
  }
}

test("a cloud Automation starts through the launcher, with its own folders, a read-only key file and no secret in its environment", async () => {
  const { finished, launches, root, runId, db } = await cloudRun((db) => {
    updateSettings(db, { sandbox: { enabled: true } })
    return createSandbox(db, fakeHost(true))
  })
  assert.equal(finished.status, "succeeded", JSON.stringify(finished.error))
  const [launch] = launches
  assert.ok(launch)
  const runDir = path.join(root, "runs", runId)
  assert.match(launch.input.command, /\/seyali-sandbox$/)
  assert.deepEqual(launch.input.args, ["run", "--policy", path.join(runDir, "sandbox.json")])
  assert.deepEqual(Object.keys(launch.input.env).sort(), ["LANG", "PATH"], "the launcher itself gets nothing private")
  const policy = z
    .object({ rules: z.array(z.object({ path: z.string(), access: z.string() })), env: z.record(z.string(), z.string()), cwd: z.string(), command: z.array(z.string()) })
    .parse(JSON.parse(launch.policy))
  const access = (target: string) => policy.rules.filter((rule) => rule.path === target).map((rule) => rule.access)
  for (const dir of ["work", "home", "tmp", "xdg/config", "xdg/cache", "xdg/runtime"]) assert.deepEqual(access(path.join(runDir, dir)), ["write"], dir)
  assert.deepEqual(access(path.join(runDir, "secrets")), [], "the secrets folder cannot be listed")
  assert.deepEqual(access(path.join(runDir, "secrets", "model-key")), ["read"], "only the key file the run is given can be read")
  assert.deepEqual(access(runDir), [], "the run's own folder, which holds the policy, is not reachable")
  assert.deepEqual(access(root), [])
  assert.equal(policy.cwd, path.join(runDir, "work"))
  assert.deepEqual(policy.command.slice(1, 3), ["run", "--standalone"])
  assert.match(launch.key, /^sey_/)
  assert.equal(policy.env.PARAFRAMES_MODEL_API_KEY_FILE, path.join(runDir, "secrets", "model-key"))
  assert.ok(!JSON.stringify(policy).includes(launch.key), "the key is never in the policy or the environment")
  assert.equal(authenticate(db, launch.key, ["personal"]), undefined, "and it is revoked when the run ends")
})

test("a cloud Automation fails with the reason when the sandbox is on but the host cannot run it", async () => {
  const { finished, launches } = await cloudRun((db) => {
    updateSettings(db, { sandbox: { enabled: true } })
    return createSandbox(db, fakeHost(false))
  })
  assert.equal(launches.length, 0, "nothing ran unsandboxed")
  assert.equal(finished.status, "failed")
  assert.equal(finished.error?.code, "execution_runtime_unavailable")
  assert.match(finished.error?.message ?? "", /Landlock is not enabled at boot/)
})

test("cloud handoff does not move sessions while the sandbox is on but unavailable, and the console reports why", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-handoff-"))
  const t = automationSetup({ handoff: { root, bin: "/usr/bin/env", consoleUrl: PUBLIC_URL, launch: async () => assert.fail("no engine may start") } })
  try {
    const blocked = createSandbox(t.db, fakeHost(false))
    const services = createServices(t.db, { handoff: { root, bin: "/usr/bin/env", consoleUrl: PUBLIC_URL, sandbox: blocked }, sandbox: blocked })
    updateSettings(t.db, { sandbox: { enabled: true } })
    const status = services.sandbox.status()
    assert.deepEqual([status.state, status.setting], ["blocked", true])
    assert.match(status.reason ?? "", /Landlock is not enabled at boot/)
    const admin = services.handoff.admin()
    assert.deepEqual(admin.cloud, { available: false, reason: "sandbox_unavailable" })
    const reported = await t.admin("GET", "/sandbox")
    assert.equal(reported.status, 200)
    const shown = z.object({ state: z.string(), reason: z.string().nullable() }).parse(await reported.json())
    assert.equal(shown.state, "blocked", "the admin API reports a sandbox that is on but cannot run")
    assert.match(shown.reason ?? "", /started without it/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
