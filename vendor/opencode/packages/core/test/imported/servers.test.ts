import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Info } from "@opencode/schema/config"
import { Schema } from "effect"
import { ImportedConsent } from "@opencode/core/imported/consent"
import { ImportedMcp } from "@opencode/core/imported/mcp"
import { ImportedServers } from "@opencode/core/imported/servers"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { Paraframes } from "@opencode/core/paraframes"

// test/preload.ts compiles in SEYALI_MODEL_HOSTS="example.com,*.example.com,localhost,127.0.0.1".

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
const decode = Schema.decodeUnknownSync(Info)

function project(servers: Record<string, unknown>, cursor: Record<string, unknown> = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-servers-")))
  made.push(base)
  const root = path.join(base, "app")
  mkdirSync(path.join(root, ".cursor"), { recursive: true })
  writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }))
  writeFileSync(path.join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: cursor }))
  return ImportedMcp.discover({ root, project: true, global: false, claude: true, env: { GITHUB_TOKEN: SECRET } })
}

function organization(policies: unknown[], connectorDomains: string[] = []) {
  const entries = [
    new Paraframes.BaselineDocument({ type: "document", info: decode({ policies }), role: "organization", connectorDomains }),
    new Paraframes.BaselineDocument({ type: "document", info: decode({ policies: Paraframes.policies() }), role: "policy" }),
  ]
  return { statements: ManagedPolicy.statements(entries), domains: Paraframes.connectorDomains(entries) }
}

const context = (overrides: Partial<ImportedServers.Context> = {}): ImportedServers.Context => ({
  ...organization([]),
  configured: new Set(),
  decisions: new Map(),
  ...overrides,
})

const statuses = (rows: ImportedServers.Row[]) => Object.fromEntries(rows.map(({ row }) => [row.name, [row.status, row.decided]]))

describe("imported MCP server status", () => {
  test("every server starts off and undecided, and the same server in two agents is one row", () => {
    const found = project(
      { github: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } }, notes: { type: "http", url: "https://mcp.example.com/notes" } },
      { github: { command: "gh-mcp", env: { GITHUB_TOKEN: "${env:GITHUB_TOKEN}" } } },
    )
    const rows = ImportedServers.rows(found, context())
    expect(statuses(rows)).toEqual({ github: ["off", false], notes: ["off", false] })
    expect(rows[0]?.row.tools).toEqual(["claude-code", "cursor"])
    expect(JSON.stringify(rows.map(({ row }) => row))).not.toContain(SECRET)
  })

  test("turns on only what the person said yes to, and asks again after the server changes", () => {
    const found = project({ github: { command: "gh-mcp" }, db: { command: "db-mcp" } })
    const [github, db] = found
    const decisions = new Map([
      [ImportedMcp.id(github!), { enabled: true, fingerprint: github!.fingerprint }],
      [ImportedMcp.id(db!), { enabled: true, fingerprint: "an older command" }],
    ])
    const rows = ImportedServers.rows(found, context({ decisions }))
    expect(statuses(rows)).toEqual({ github: ["on", true], db: ["off", false] })
    expect(rows[1]?.row.reason).toContain("changed since you decided")
    const declined = new Map([[ImportedMcp.id(github!), { enabled: false, fingerprint: github!.fingerprint }]])
    expect(statuses(ImportedServers.rows(found, context({ decisions: declined })))).toMatchObject({ github: ["off", true] })
  })

  test("the organization's policy blocks a server even after the person turned it on, and says why", () => {
    const found = project({
      github: { command: "gh-mcp" },
      linear: { type: "http", url: "https://mcp.example.com/linear" },
      outside: { type: "http", url: "https://tools.other.test/mcp" },
      local: { type: "http", url: "http://127.0.0.1:9000/mcp" },
    })
    const yes = new Map(found.map((item) => [ImportedMcp.id(item), { enabled: true, fingerprint: item.fingerprint }]))
    const rows = ImportedServers.rows(found, context({ ...organization([{ action: "mcp.use", resource: "github", effect: "deny" }], ["corp.example.com"]), decisions: yes }))
    const byName = new Map(rows.map(({ row }) => [row.name, row]))
    expect(byName.get("github")).toMatchObject({ status: "blocked", reason: "Your organization does not allow this tool." })
    expect(byName.get("linear")).toMatchObject({ status: "blocked", reason: "Your organization only allows tools from corp.example.com." })
    expect(byName.get("outside")).toMatchObject({ status: "blocked", reason: expect.stringContaining("tools.other.test") })
    expect(byName.get("local")?.status).toBe("on")

    const all = ImportedServers.rows(found, context({ ...organization([{ action: "mcp.use", resource: "*", effect: "deny" }]), decisions: yes }))
    expect(all.every(({ row }) => row.status === "blocked")).toBe(true)
  })

  test("a server Seyali already configures, or a different one with the same name, is not used", () => {
    const found = project({ github: { command: "gh-mcp" }, docs: { command: "docs-mcp" } }, { docs: { command: "other-docs-mcp" } })
    const rows = ImportedServers.rows(found, context({ configured: new Set(["github"]) }))
    expect(rows.map(({ row }) => [row.name, row.tools, row.status])).toEqual([
      ["github", ["claude-code"], "unavailable"],
      ["docs", ["claude-code"], "off"],
      ["docs", ["cursor"], "unavailable"],
    ])
    expect(rows[2]?.row.reason).toBe("Another server named docs, from Claude Code, is used.")
  })

  test("decisions persist per project and survive a reread", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-consent-")))
    made.push(base)
    const first = ImportedConsent.file(base, "/work/one")
    const second = ImportedConsent.file(base, "/work/two")
    expect(first).not.toBe(second)
    ImportedConsent.write(first, new Map([["abc", { enabled: true, fingerprint: "f1" }]]))
    expect(ImportedConsent.read(first).get("abc")).toEqual({ enabled: true, fingerprint: "f1" })
    expect(ImportedConsent.read(second).size).toBe(0)
  })
})
