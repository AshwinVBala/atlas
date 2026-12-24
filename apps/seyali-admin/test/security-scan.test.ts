import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { readBuiltinSkill } from "../src/builtin-skills.ts"
import { withModels } from "../src/library.ts"
import { issueKey } from "../src/identity.ts"
import { isRecord } from "../src/json.ts"
import { updateSettings } from "../src/settings.ts"
import { PUBLIC_URL, setup } from "./helpers.ts"

const SKILL_DIR = fileURLToPath(new URL("../skills/security-scan/", import.meta.url))
const CLIENT = path.join(SKILL_DIR, "secscan.sh")
const RUNNER = fileURLToPath(new URL("../sandbox/security-scan/scan.py", import.meta.url))
const RULES_DIR = fileURLToPath(new URL("../sandbox/security-scan/rules", import.meta.url))
const FAKE_KEY = ["AKIA", "FAKEFAKEFAKE0000"].join("")
const HOOK = fileURLToPath(new URL("../sandbox/hooks/security-scanners.sh", import.meta.url))
const DESKTOP_DIST = new URL("../../server/dist/", import.meta.url)
const DESKTOP_BUILT = ["connect-skill-catalog.js", "connect-mcp-transport.js", "cloud-skill-folders.js"].every((file) => existsSync(new URL(file, DESKTOP_DIST)))
const ENGINE = process.env.SEYALI_ENGINE?.trim() || fileURLToPath(new URL("../../../dist/seyali/cli/linux-x64/seyali", import.meta.url))
const PYTHON = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/python3"
const sha = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`

const VULNERABLE = [
  "import subprocess",
  "",
  `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"`,
  "",
  "",
  "def run(command):",
  "    return subprocess.call(command, shell=True)",
  "",
].join("\n")

async function project() {
  const root = await mkdtemp(path.join(tmpdir(), "seyali-secscan-"))
  await mkdir(path.join(root, "project", "app"), { recursive: true })
  await writeFile(path.join(root, "project", "app", "run.py"), VULNERABLE)
  await writeFile(path.join(root, "project", "requirements.txt"), "jinja2==2.10\n")
  await mkdir(path.join(root, "work"))
  assert.equal(spawnSync("tar", ["-czf", path.join(root, "work", "upload.tar.gz"), "-C", path.join(root, "project"), "."]).status, 0)
  return root
}

function runner(root: string, env: Record<string, string>) {
  const result = spawnSync(PYTHON, ["-I", RUNNER, "upload.tar.gz", "project", "out"], { cwd: path.join(root, "work"), env: { PATH: "/usr/bin:/bin", HOME: path.join(root, "work"), LANG: "C.UTF-8", ...env }, encoding: "utf8", timeout: 600_000 })
  const status = z.object({ ok: z.boolean(), error: z.string().optional(), files: z.number(), severity: z.record(z.string(), z.number()), scanners: z.record(z.string(), z.object({ status: z.string(), findings: z.number() })) }).parse(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}"))
  return { code: result.status, status, err: result.stderr, out: path.join(root, "work", "out") }
}

function client(cwd: string, args: string[], env: Record<string, string> = {}, input = "") {
  const result = spawnSync("sh", [CLIENT, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd, LANG: "C.UTF-8", ...env }, encoding: "utf8", timeout: 600_000, input })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

async function fakeScanners(root: string, which: readonly string[]) {
  const bin = path.join(root, "fake-bin")
  const data = path.join(root, "fake-data")
  await mkdir(bin)
  await mkdir(data)
  const semgrep = {
    results: [
      {
        check_id: `${RULES_DIR.slice(1).replaceAll("/", ".")}.seyali.python.subprocess-shell-true`,
        path: "app/run.py",
        start: { line: 7, col: 12 },
        end: { line: 7, col: 46 },
        extra: { severity: "ERROR", message: "A subprocess runs through the shell.", metadata: { confidence: "MEDIUM" }, lines: "    return subprocess.call(command, shell=True)" },
      },
      {
        check_id: "dangerous-subprocess-use-audit",
        path: "app/run.py",
        start: { line: 7, col: 12 },
        end: { line: 7, col: 46 },
        extra: { severity: "ERROR", message: "Detected subprocess function with a non-literal argument.", metadata: { confidence: "LOW" } },
      },
      {
        check_id: "seyali.secrets.aws-access-key-id",
        path: "app/run.py",
        start: { line: 3, col: 22 },
        end: { line: 3, col: 42 },
        extra: { severity: "ERROR", message: "This looks like an AWS access key ID.", metadata: { subcategory: "secrets" }, lines: `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"`, metavars: { $X: { abstract_content: FAKE_KEY } } },
      },
    ],
    errors: [],
  }
  const gitleaks = [
    { RuleID: "aws-access-token", Description: "AWS access key", StartLine: 3, EndLine: 3, StartColumn: 23, EndColumn: 42, Match: "REDACTED", Secret: "REDACTED", File: "app/run.py" },
  ]
  const osv = {
    results: [
      {
        source: { path: path.join(root, "work", "project", "requirements.txt"), type: "lockfile" },
        packages: [
          {
            package: { name: "jinja2", version: "2.10.0", ecosystem: "PyPI" },
            vulnerabilities: [{ id: "PYSEC-2019-217", summary: "Sandbox escape via string formatting", affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "2.10.1" }] }] }] }],
            groups: [{ ids: ["PYSEC-2019-217"], aliases: ["CVE-2019-10906", "PYSEC-2019-217"], max_severity: "8.6" }],
          },
        ],
      },
    ],
  }
  await writeFile(path.join(data, "semgrep.json"), JSON.stringify(semgrep))
  await writeFile(path.join(data, "gitleaks.json"), JSON.stringify(gitleaks))
  await writeFile(path.join(data, "osv-scanner.json"), JSON.stringify(osv))
  await mkdir(path.join(root, "osv-db", "osv-scalibr", "PyPI"), { recursive: true })
  await writeFile(path.join(root, "osv-db", "osv-scalibr", "PyPI", "all.zip"), "")
  const script = (name: string, outputFlags: string, version: string, help: string) =>
    [
      "#!/bin/sh",
      `echo "$0 $*" >> "${data}/calls.log"`,
      `case "$*" in *--version*|version) echo "${name} ${version}"; exit 0 ;; help|*--help*) echo "${help}"; exit 0 ;; esac`,
      ...(outputFlags
        ? ['out=""', "while [ $# -gt 0 ]; do", `  case "$1" in ${outputFlags}) out="$2"; shift ;; esac`, "  shift", "done", `cat "${data}/${name}.json" > "$out"`]
        : [`cat "${data}/${name}.json"`]),
    ].join("\n")
  const scripts: Record<string, string> = {
    semgrep: script("semgrep", "", "1.2.3", ""),
    gitleaks: script("gitleaks", "--report-path", "8.0.0", "Available Commands:\n  dir         scan directories or files for secrets"),
    "osv-scanner": script("osv-scanner", "--output-file|--output", "2.0.0", "--output-file string"),
  }
  for (const name of which) {
    const file = path.join(bin, name)
    await writeFile(file, `${scripts[name] ?? ""}\n`)
    await chmod(file, 0o755)
  }
  return { bin, data, env: { PATH: `${bin}:/usr/bin:/bin`, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: path.join(root, "osv-db") } }
}

async function every(folder: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name)
    if (entry.isDirectory()) found.push(...(await every(full)))
    else found.push(full)
  }
  return found
}

test("the console's scan runner unpacks the upload, runs every scanner offline, dedupes, and deletes the copy", async () => {
  const root = await project()
  try {
    const fake = await fakeScanners(root, ["semgrep", "gitleaks", "osv-scanner"])
    const run = runner(root, fake.env)
    assert.equal(run.code, 0, run.err)
    assert.equal(run.status.ok, true)
    assert.equal(run.status.files, 2)
    assert.deepEqual(run.status.severity, { high: 3 })
    assert.deepEqual(Object.keys(run.status.scanners), ["semgrep", "gitleaks", "osv-scanner"])
    assert.equal(existsSync(path.join(root, "work", "project")), false, "the unpacked copy is gone")
    assert.equal(existsSync(path.join(root, "work", "upload.tar.gz")), false, "the upload is gone")

    const calls = await readFile(path.join(fake.data, "calls.log"), "utf8")
    assert.match(calls, /semgrep scan --json --metrics=off --disable-version-check/)
    assert.match(calls, /--config \S*security-scan\/rules\/seyali-baseline\.yml/)
    assert.doesNotMatch(calls, /--config auto|--config p\/|--config r\//)
    assert.match(calls, /gitleaks dir \. --config \S+gitleaks\.toml .*--redact/)
    assert.match(calls, /osv-scanner scan source --offline --offline-vulnerabilities/)

    const rows = (await readFile(path.join(run.out, "findings.tsv"), "utf8")).trim().split("\n").map((line) => line.split("\t"))
    assert.deepEqual(rows.map((row) => [row[2], row[3], row[4], row[5]]), [
      ["semgrep", "seyali.secrets.aws-access-key-id", "app/run.py", "3"],
      ["semgrep", "seyali.python.subprocess-shell-true", "app/run.py", "7"],
      ["osv-scanner", "PYSEC-2019-217", "requirements.txt", "1"],
    ])
    assert.equal(rows[0]?.[7], "gitleaks:aws-access-token")
    assert.equal(rows[1]?.[7], "semgrep:dangerous-subprocess-use-audit")
    assert.match(rows[2]?.[6] ?? "", /jinja2 2\.10\.0 \(PyPI\): CVE-2019-10906.*Fixed in 2\.10\.1/)
    const secretContext = await readFile(path.join(run.out, "context", `${rows[0]?.[0]}.txt`), "utf8")
    assert.match(secretContext, /> 3 \| AWS_ACCESS_KEY_ID = "\[REDACTED\]/)
    for (const file of await every(run.out)) assert.equal((await readFile(file, "utf8")).includes(FAKE_KEY), false, `${file} holds no secret value`)
    assert.equal(existsSync(path.join(run.out, "raw", "gitleaks.toml")), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the runner refuses a project over the file limit and names scanners the toolbox lacks", async () => {
  const root = await project()
  try {
    const fake = await fakeScanners(root, ["semgrep"])
    const limited = runner(root, { ...fake.env, SEYALI_SCAN_MAX_FILES: "1" })
    assert.deepEqual([limited.status.ok, limited.status.error], [false, "limit"])
    assert.equal(existsSync(path.join(root, "work", "project")), false)
    await rm(path.join(root, "work"), { recursive: true, force: true })
    await mkdir(path.join(root, "work"))
    spawnSync("tar", ["-czf", path.join(root, "work", "upload.tar.gz"), "-C", path.join(root, "project"), "."])
    const partial = runner(root, fake.env)
    assert.equal(partial.status.ok, true)
    assert.deepEqual(partial.status.scanners.gitleaks, { status: "missing", findings: 0 })
    assert.match(await readFile(path.join(partial.out, "summary.txt"), "utf8"), /gitleaks: missing \(not in the console's toolbox; an admin adds it with the security scanners hook\)/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the client shows three findings at a time, records triage and notes, gathers report material and appends report sections, with sh alone", async () => {
  const root = await project()
  try {
    const fake = await fakeScanners(root, ["semgrep", "gitleaks", "osv-scanner"])
    const run = runner(root, fake.env)
    const mine = path.join(root, "project")
    await mkdir(path.join(mine, ".seyali", "security"), { recursive: true })
    spawnSync("cp", ["-R", `${run.out}/.`, path.join(mine, ".seyali", "security")])
    const shown = client(mine, ["next"])
    assert.equal(shown.code, 0, shown.err)
    assert.equal(shown.out.includes(FAKE_KEY), false, "the secret never reaches the model")
    assert.match(shown.out, /> 3 \| AWS_ACCESS_KEY_ID = "\[REDACTED\]/)
    assert.match(shown.out, /> 7 \|     return subprocess\.call\(command, shell=True\)/)
    assert.equal((shown.out.match(/^\[f[0-9a-f]{8}\]/gm) ?? []).length, 3)
    assert.ok(shown.out.length < 2_500, `a batch stays small (${shown.out.length} characters)`)

    const ids = (await readFile(path.join(mine, ".seyali", "security", "findings.tsv"), "utf8")).trim().split("\n").map((line) => line.split("\t")[0] ?? "")
    const [secret = "", shell = "", dependency = ""] = ids
    assert.match(client(mine, ["triage", shell, "confirmed", "command comes from the request"]).out, /marked confirmed\. 2 untriaged left/)
    assert.equal(client(mine, ["triage", secret, "needs-review", "rotate it first"]).code, 0)
    assert.equal(client(mine, ["triage", dependency, "wrong-status", "x"]).code, 1)
    assert.equal(client(mine, ["triage", "f00000000", "confirmed", "x"]).code, 1)
    assert.equal(client(mine, ["note", shell, "Pass an argument list and drop shell=True."]).code, 0)
    assert.equal(client(mine, ["next"]).out.match(/^\[f[0-9a-f]{8}\]/gm)?.length, 1)
    assert.match(client(mine, ["status"]).out, /confirmed 1, false-positive 0, needs-review 1, untriaged 1/)

    const gathered = client(mine, ["report"])
    assert.equal(gathered.code, 0, gathered.err)
    assert.match(gathered.out, /Confirmed findings, one per report section:\n- f[0-9a-f]{8} high seyali\.python\.subprocess-shell-true app\/run\.py:7\n/)
    const security = path.join(mine, ".seyali", "security")
    assert.equal(existsSync(path.join(security, "SECURITY-REPORT.md")), false, "gathering writes no report")
    const material = await readFile(path.join(security, "report-material.md"), "utf8")
    assert.match(material, new RegExp(`## confirmed\\n- ${shell} \\| high \\| seyali\\.python\\.subprocess-shell-true \\| app/run\\.py:7 \\| semgrep \\| .* \\| Review: command comes from the request \\| Fix: Pass an argument list and drop shell=True\\.\\n`))
    assert.match(material, new RegExp(`## needs-review\\n- ${secret} \\| high \\| seyali\\.secrets\\.aws-access-key-id`))
    assert.match(material, new RegExp(`## untriaged\\n- ${dependency} \\| `))
    assert.match(material, /## method\n- semgrep: ran, version 1\.2\.3\n- gitleaks: ran, version 8\.0\.0\n- osv-scanner: ran, version 2\.0\.0\nScan date: \d{4}-\d\d-\d\dT/)
    assert.equal(material.includes(FAKE_KEY), false)

    const finding = client(mine, ["report", "finding", shell])
    assert.match(finding.out, /> 7 \|     return subprocess\.call\(command, shell=True\)/)
    assert.ok(finding.out.length < 1_500, `one finding's material stays small (${finding.out.length} characters)`)
    assert.match(client(mine, ["report", "review"]).out, new RegExp(`^- ${secret} \\|`))
    assert.equal(client(mine, ["report", "false-positives"]).out, "None.\n")
    assert.match(client(mine, ["report", "method"]).out, /^- semgrep: /)
    assert.equal(client(mine, ["report", "finding", dependency]).code, 1, "an untriaged finding has no section")

    assert.match(client(mine, ["report", "add"], {}, "## Early\n").err, /Start the report first/)
    assert.equal(client(mine, ["report", "start"]).code, 0)
    assert.match(client(mine, ["report", "add"], {}, "## Executive summary\n\nOne confirmed finding.").out, /^Added 44 bytes/)
    assert.match(client(mine, ["report", "add"], {}, "x".repeat(6_001)).err, /over 6000/)
    assert.equal(client(mine, ["report", "add"], {}, "").code, 1)
    assert.match(client(mine, ["report", "add"], {}, "## Method\n\nsemgrep, gitleaks.\n").out, /^Added/)
    const markdown = await readFile(path.join(security, "SECURITY-REPORT.md"), "utf8")
    assert.equal(markdown, "# Security report: project\n\n## Executive summary\n\nOne confirmed finding.\n\n## Method\n\nsemgrep, gitleaks.\n\n")
    assert.match(client(mine, ["scan"]).err, /No console address and key in this session/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the toolbox hook is strict shell and pins every scanner with a sha256", async () => {
  const text = await readFile(HOOK, "utf8")
  assert.match(text, /^#!\/usr\/bin\/env bash\n/)
  assert.match(text, /\nset -euo pipefail\n/)
  for (const name of ["GITLEAKS_SHA256_linux_x64", "GITLEAKS_SHA256_linux_arm64", "OSV_SCANNER_SHA256_linux_x64", "OSV_SCANNER_SHA256_linux_arm64", "RULES_SHA256"]) {
    assert.match(text, new RegExp(`\\n${name}=[0-9a-f]{64}\\n`))
  }
  assert.match(text, /--require-hashes/)
  assert.match(text, /SEYALI_SEMGREP_RULES_LICENSE:-\}" != accept/)
  assert.doesNotMatch(text, /--config auto/)
  execFileSync("bash", ["-n", HOOK])
  const requirements = await readFile(path.join(path.dirname(HOOK), "semgrep-requirements.txt"), "utf8")
  assert.match(requirements, /^semgrep==\d+\.\d+\.\d+ \\$/m)
  assert.equal(requirements.split("\n").filter((line) => /^[a-z0-9-]+==/.test(line)).every((line) => line.endsWith("\\")), true, "every pinned package carries hashes")
})

function library() {
  const t = setup()
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  let rpcId = 1
  const mcp = async (token: string, method: string, params: Record<string, unknown> = {}) => {
    const response = await t.app.request("/mcp/agent", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: rpcId++ }),
    })
    return (await response.json()) as { result?: { contents?: { text: string }[]; isError?: boolean }; error?: { message: string } }
  }
  const person = (email: string) => {
    const member = t.member(email)
    return { ...member, token: issueKey(t.db, { memberId: member.record.id, kind: "personal", name: "desktop" }).secret }
  }
  return { t, mcp, person }
}

const CYBER = "gpt-5"
const IndexEntry = z.object({ name: z.string(), url: z.string(), digest: z.string(), models: z.array(z.string()).optional(), files: z.array(z.object({ path: z.string(), digest: z.string(), size: z.number() })).optional() })

test("a library manager adds the security-scan skill with its scripts, and engines get every file with a digest", async () => {
  const { t, mcp, person } = library()
  const unlimited = await t.admin("POST", "/library/builtin/security-scan", { orgWide: true })
  assert.equal(unlimited.status, 400, "the security scan skill needs the models it is offered to")
  assert.equal((await t.admin("POST", "/library/builtin/security-scan", { orgWide: true, models: ["seyali-imaginary"] })).status, 400, "only models Guard offers")
  const added = await t.admin("POST", "/library/builtin/security-scan", { orgWide: true, models: [`paraframes/${CYBER}`] })
  assert.equal(added.status, 201)
  assert.deepEqual(((await added.json()) as { models: string[] }).models, [CYBER], "a provider prefix is dropped so desktop and CLI engines both match")
  const again = await t.admin("POST", "/library/builtin/security-scan", {})
  assert.equal(again.status, 200)
  assert.equal(((await again.json()) as { outcome: string }).outcome, "unchanged", "adding it again changes nothing")
  const catalog = (await (await t.admin("GET", "/library/builtin")).json()) as { skills: { name: string; status: string; orgWide: boolean; files: string[] }[] }
  assert.deepEqual(catalog.skills.map((skill) => [skill.name, skill.status, skill.orgWide]), [["security-scan", "active", true]])
  assert.deepEqual(catalog.skills[0]?.files, ["secscan.sh"])
  assert.equal((await t.admin("POST", "/library/builtin/not-a-skill", {})).status, 400)

  const dev = person("dev@paraframes.org")
  const index = JSON.parse(String((await mcp(dev.token, "resources/read", { uri: "skill://index.json" })).result?.contents?.[0]?.text)) as { skills: unknown[] }
  const skill = IndexEntry.parse(index.skills.find((entry) => isRecord(entry) && entry.name === "security-scan"))
  const builtin = readBuiltinSkill("security-scan")
  assert.equal(skill.digest, sha(withModels(builtin.markdown, [CYBER])))
  assert.deepEqual(skill.models, [CYBER])
  const body = String((await mcp(dev.token, "resources/read", { uri: skill.url })).result?.contents?.[0]?.text)
  assert.match(body, /^---\nname: security-scan\ndescription: .*\nmodels: \["gpt-5"\]\n---\n/)
  assert.equal(sha(body), skill.digest)
  const tool = await mcp(dev.token, "tools/call", { name: "get_skill", arguments: { name: "security-scan" } })
  assert.equal(tool.result?.isError, true, "model-limited skills reach engines only through their skill tool, which checks the model")
  assert.deepEqual(skill.files?.map((file) => file.path), ["secscan.sh"])
  for (const file of skill.files ?? []) {
    const uri = `${skill.url.slice(0, -"SKILL.md".length)}${file.path}`
    const text = String((await mcp(dev.token, "resources/read", { uri })).result?.contents?.[0]?.text)
    assert.equal(sha(text), file.digest, `${file.path} matches its digest`)
    assert.equal(text, await readFile(path.join(SKILL_DIR, file.path), "utf8"))
  }
  const escape = await mcp(dev.token, "resources/read", { uri: `${skill.url.slice(0, -"SKILL.md".length)}..%2F..%2Fsecscan.sh` })
  assert.match(escape.error?.message ?? "", /^Resource not found/)

  const listing = (await (await t.admin("GET", "/library")).json()) as { plugins: { id: string; items: { id: string; files: string[]; models: string[] }[] }[] }
  const plugin = listing.plugins[0]
  const item = plugin?.items[0]
  assert.ok(plugin && item)
  assert.deepEqual(item.models, [CYBER])
  assert.equal((await t.admin("PUT", `/library/${plugin.id}/items/${item.id}/models`, { models: ["nope"] })).status, 400)
  const widened = await t.admin("PUT", `/library/${plugin.id}/items/${item.id}/models`, { models: [CYBER, "lpr_seyali/qwen-coder"] })
  assert.deepEqual(((await widened.json()) as { models: string[] }).models, [CYBER, "qwen-coder"])
  assert.equal((await t.admin("PUT", `/library/${plugin.id}/items/${item.id}/models`, { models: [CYBER] })).status, 200)
  const edited = await t.admin("PUT", `/library/${plugin.id}/items/${item.id}`, { rawSourceText: `${builtin.markdown}\nLocal note.\n` })
  assert.equal(edited.status, 200)
  const after = (await (await t.admin("GET", "/library")).json()) as typeof listing
  assert.deepEqual(after.plugins[0]?.items[0]?.files, ["secscan.sh"], "editing SKILL.md keeps the scripts")
  const restored = await t.admin("POST", "/library/builtin/security-scan", {})
  assert.equal(((await restored.json()) as { outcome: string }).outcome, "updated")
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }
  assert.ok(["library.builtin_added", "library.builtin_updated"].every((action) => audit.data.some((row) => row.action === action)))
})

async function desktopModule(file: string, names: readonly string[]) {
  const loaded: unknown = await import(new URL(file, DESKTOP_DIST).href)
  const out: Record<string, (...args: unknown[]) => unknown> = {}
  for (const name of names) {
    const value = isRecord(loaded) ? loaded[name] : undefined
    if (typeof value !== "function") throw new Error(`${file} has no ${name}`)
    out[name] = (...args: unknown[]) => Reflect.apply(value, undefined, args)
  }
  return out
}

function engineSkills(home: string, project: string) {
  const env = { PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local/share"), XDG_STATE_HOME: path.join(home, ".local/state"), XDG_CACHE_HOME: path.join(home, ".cache") }
  const run = (args: string[]) => spawnSync(ENGINE, args, { cwd: project, env, encoding: "utf8", timeout: 60_000 })
  const started = run(["service", "start"])
  assert.equal(started.status, 0, started.stderr)
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      const listed = run(["api", "skill.list", "-H", `x-opencode-directory:${project}`])
      const parsed = z.object({ data: z.array(z.object({ id: z.string(), name: z.string(), path: z.string() })) }).safeParse(JSON.parse(listed.stdout || "{}"))
      const skills = parsed.success ? parsed.data.data : []
      if (skills.some((skill) => skill.name === "security-scan")) return skills
      spawnSync("sleep", ["1"])
    }
    return []
  } finally {
    run(["service", "stop"])
  }
}

test("the desktop installs the Library skill as a read-only folder its engine lists, and the scripts run from it", { skip: DESKTOP_BUILT ? false : "the desktop server is not built: run pnpm --filter openwork-server build" }, async () => {
  const { t, person } = library()
  assert.equal((await t.admin("POST", "/library/builtin/security-scan", { orgWide: true, models: [CYBER] })).status, 201)
  const dev = person("dev@paraframes.org")
  const fetcher = (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.origin, PUBLIC_URL)
    return t.app.request(`${url.pathname}${url.search}`, init)
  }
  const config = { type: "remote", url: `${PUBLIC_URL}/mcp/agent`, headers: { Authorization: `Bearer ${dev.token}` }, enabled: true }
  const catalog = await desktopModule("connect-skill-catalog.js", ["readMcpSkillIndex"])
  const transport = await desktopModule("connect-mcp-transport.js", ["openMcpResourceReader"])
  const folders = await desktopModule("cloud-skill-folders.js", ["ensureCloudSkillFolder"])
  const index = z.object({ skills: z.array(IndexEntry) }).parse(await catalog.readMcpSkillIndex?.(config, fetcher))
  const skill = index.skills.find((entry) => entry.name === "security-scan")
  assert.ok(skill?.files?.length, "the desktop's own index parser keeps the files")
  const reader = await transport.openMcpResourceReader?.({ config, fetcher, clientName: "security-scan-test" })
  assert.ok(isRecord(reader) && typeof reader.read === "function", "the desktop opens an MCP reader on the console")
  const read = async (uri: string) => {
    const value: unknown = isRecord(reader) && typeof reader.read === "function" ? await Reflect.apply(reader.read, reader, [uri]) : null
    return typeof value === "string" ? value : null
  }
  const root = await mkdtemp(path.join(tmpdir(), "seyali-skill-folders-"))
  try {
    const folder = await folders.ensureCloudSkillFolder?.({
      root,
      spec: { name: skill.name, digest: skill.digest, files: skill.files },
      read: async () => {
        const markdown = await read(skill.url)
        const files = await Promise.all((skill.files ?? []).map(async (file) => ({ path: file.path, bytes: new TextEncoder().encode((await read(`${skill.url.slice(0, -"SKILL.md".length)}${file.path}`)) ?? "") })))
        return markdown === null ? null : { markdown, files }
      },
    })
    assert.equal(typeof folder, "string")
    const skillDir = path.dirname(String(folder))
    assert.equal(statSync(path.join(skillDir, "secscan.sh")).mode & 0o777, 0o444, "the installed script is read-only")
    const work = await project()
    try {
      const status = spawnSync("sh", [path.join(skillDir, "secscan.sh"), "status"], { cwd: path.join(work, "project"), env: { PATH: "/usr/bin:/bin", HOME: work }, encoding: "utf8" })
      assert.match(status.stderr, /No findings yet\. Run: sh \S+secscan\.sh scan/, "the read-only installed client runs with sh")
    } finally {
      await rm(work, { recursive: true, force: true })
    }

    if (existsSync(ENGINE)) {
      const engineRoot = await mkdtemp(path.join(tmpdir(), "seyali-engine-"))
      try {
        const home = path.join(engineRoot, "home")
        const projectDir = path.join(engineRoot, "project")
        await mkdir(projectDir, { recursive: true })
        await mkdir(home, { recursive: true })
        await writeFile(path.join(projectDir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", skills: [root] }))
        const listed = engineSkills(home, projectDir)
        assert.deepEqual(listed.filter((entry) => entry.name === "security-scan").map((entry) => entry.path), [path.join(skillDir, "SKILL.md")])
      } finally {
        await rm(engineRoot, { recursive: true, force: true })
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(async () => {
      execFileSync("chmod", ["-R", "u+w", root])
      await rm(root, { recursive: true, force: true })
    })
  }
})
