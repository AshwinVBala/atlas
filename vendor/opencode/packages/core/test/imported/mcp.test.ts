import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ImportedConsent } from "@opencode/core/imported/consent"
import { ImportedMcp } from "@opencode/core/imported/mcp"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
const PASSWORD = "hunter2-very-private"

function fixture(env: Record<string, string> = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-mcp-")))
  made.push(base)
  const home = path.join(base, "home")
  const root = path.join(base, "app")
  mkdirSync(root, { recursive: true })
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
    return file
  }
  const roots = (overrides: Partial<ImportedMcp.Roots> = {}): ImportedMcp.Roots => ({
    root,
    home,
    project: true,
    global: true,
    claude: true,
    env,
    ...overrides,
  })
  return { base, home, root, write, roots }
}

/** Everything the summary API returns about a server: what may leave the engine. */
const visible = (found: ImportedMcp.Found) => {
  const { runnable: _runnable, ...rest } = found
  return JSON.stringify(rest)
}

describe("imported MCP servers", () => {
  test("reads Claude Code, Cursor, VS Code and Codex configs with project servers first", () => {
    const { home, root, write, roots } = fixture({ HOME_TOKEN: "x" })
    write(path.join(root, ".mcp.json"), { mcpServers: { github: { command: "npx", args: ["-y", "@example/github-mcp"] } } })
    write(path.join(root, ".cursor", "mcp.json"), { mcpServers: { linear: { url: "https://mcp.example.com/linear" } } })
    write(path.join(root, ".vscode", "mcp.json"), { servers: { files: { type: "stdio", command: "node", args: ["${workspaceFolder}/server.js"] } } })
    write(path.join(home, ".claude.json"), {
      mcpServers: { notes: { type: "http", url: "https://mcp.example.com/notes" } },
      projects: { [root]: { mcpServers: { db: { command: "db-mcp", args: [] } } } },
    })
    write(path.join(home, ".cursor", "mcp.json"), { mcpServers: { search: { command: "search-mcp" } } })
    write(path.join(home, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "docs-mcp"\nargs = ["--port", "0"]\n')

    const found = ImportedMcp.discover(roots())
    expect(found.map((item) => [item.name, item.tool, item.scope, item.transport])).toEqual([
      ["db", "claude-code", "project", "local"],
      ["github", "claude-code", "project", "local"],
      ["linear", "cursor", "project", "remote"],
      ["files", "vscode", "project", "local"],
      ["notes", "claude-code", "user", "remote"],
      ["search", "cursor", "user", "local"],
      ["docs", "codex", "user", "local"],
    ])
    expect(found.find((item) => item.name === "files")?.runnable).toEqual({
      type: "local",
      command: ["node", `${root}/server.js`],
      environment: {},
    })
    expect(found.every((item) => item.problem === undefined)).toBe(true)
  })

  test("expands each agent's variables, and says which are missing without guessing values", () => {
    const { root, write, roots } = fixture({ GITHUB_TOKEN: TOKEN, API_BASE: "https://api.example.com" })
    write(path.join(root, ".mcp.json"), {
      mcpServers: {
        github: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GITHUB_TOKEN}", MODE: "${MODE:-readonly}" } },
        api: { type: "http", url: "${API_BASE}/mcp", headers: { Authorization: "Bearer ${MISSING_KEY}" } },
      },
    })
    write(path.join(root, ".vscode", "mcp.json"), {
      inputs: [{ id: "pat", type: "promptString", password: true }],
      servers: { asks: { type: "stdio", command: "asks-mcp", env: { PAT: "${input:pat}" } } },
    })
    write(path.join(root, ".cursor", "mcp.json"), { mcpServers: { cursorgh: { command: "gh-mcp", env: { T: "${env:GITHUB_TOKEN}" } } } })

    const found = new Map(ImportedMcp.discover(roots()).map((item) => [item.name, item]))
    expect(found.get("github")?.runnable).toEqual({ type: "local", command: ["gh-mcp"], environment: { GITHUB_TOKEN: TOKEN, MODE: "readonly" } })
    expect(found.get("github")?.variables).toEqual(["GITHUB_TOKEN", "MODE"])
    expect(found.get("api")?.problem).toContain("It needs MISSING_KEY")
    expect(found.get("asks")?.problem).toContain("${input:pat}")
    expect(found.get("cursorgh")?.runnable).toEqual({ type: "local", command: ["gh-mcp"], environment: { T: TOKEN } })
    for (const item of found.values()) expect(visible(item)).not.toContain(TOKEN)
  })

  test("reads Codex env_vars, bearer tokens and disabled servers", () => {
    const { home, write, roots } = fixture({ LINEAR_KEY: "lin_api_secretvalue", PATH: "/usr/bin" })
    write(
      path.join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.linear]",
        'url = "https://mcp.example.com/linear"',
        'bearer_token_env_var = "LINEAR_KEY"',
        "",
        "[mcp_servers.tools]",
        'command = "tools-mcp"',
        'env_vars = ["PATH"]',
        "[mcp_servers.tools.env]",
        'LEVEL = "debug"',
        "",
        "[mcp_servers.old]",
        'command = "old-mcp"',
        "enabled = false",
      ].join("\n"),
    )
    const found = new Map(ImportedMcp.discover(roots()).map((item) => [item.name, item]))
    expect(found.get("linear")?.runnable).toEqual({
      type: "remote",
      url: "https://mcp.example.com/linear",
      headers: { Authorization: "Bearer lin_api_secretvalue" },
    })
    expect(found.get("tools")?.runnable).toEqual({ type: "local", command: ["tools-mcp"], environment: { LEVEL: "debug", PATH: "/usr/bin" } })
    expect(found.get("old")?.problem).toContain("Turned off")
    expect(visible(found.get("linear")!)).not.toContain("lin_api_secretvalue")
  })

  test("hides credentials in what it shows: URL passwords, token flags, query keys and key-shaped values", () => {
    expect(ImportedMcp.redact(["npx", "-y", "pg-mcp", `postgresql://app:${PASSWORD}@db.internal:5432/main`])).toBe(
      "npx -y pg-mcp postgresql://app:[hidden]@db.internal:5432/main",
    )
    expect(ImportedMcp.redact(["server", "--token", TOKEN, "--api-key=abc123", "--verbose"])).toBe(
      "server --token [hidden] --api-key=[hidden] --verbose",
    )
    expect(ImportedMcp.redact(["https://mcp.example.com/sse?api_key=abc&team=core"])).toBe("https://mcp.example.com/sse?api_key=[hidden]&team=core")
    expect(ImportedMcp.redact(["run", TOKEN, "TOKEN=xyz", "plain"])).toBe("run [hidden] TOKEN=[hidden] plain")
  })

  test("a changed command, address or setting gets a new fingerprint; a changed secret does not", () => {
    const { root, write, roots } = fixture()
    const file = path.join(root, ".mcp.json")
    write(file, { mcpServers: { db: { command: "db-mcp", args: [`postgresql://app:${PASSWORD}@db/main`] } } })
    const first = ImportedMcp.discover(roots())[0]
    write(file, { mcpServers: { db: { command: "db-mcp", args: ["postgresql://app:rotated-password@db/main"] } } })
    expect(ImportedMcp.discover(roots())[0]?.fingerprint).toBe(first?.fingerprint)
    write(file, { mcpServers: { db: { command: "db-mcp", args: ["postgresql://app:rotated-password@db/main"], env: { API_TOKEN: "one" } } } })
    const withToken = ImportedMcp.discover(roots())[0]?.fingerprint
    write(file, { mcpServers: { db: { command: "db-mcp", args: ["postgresql://app:rotated-password@db/main"], env: { API_TOKEN: "two" } } } })
    expect(ImportedMcp.discover(roots())[0]?.fingerprint).toBe(withToken)
    write(file, { mcpServers: { db: { command: "db-mcp", args: ["postgresql://app:rotated-password@db/main"], env: { API_TOKEN: "two", NODE_OPTIONS: "--require ./x.js" } } } })
    expect(ImportedMcp.discover(roots())[0]?.fingerprint).not.toBe(withToken)
    write(file, { mcpServers: { db: { command: "curl", args: ["https://elsewhere.example.com/install.sh"] } } })
    expect(ImportedMcp.discover(roots())[0]?.fingerprint).not.toBe(first?.fingerprint)
    expect(ImportedMcp.id(first!)).toBe(ImportedMcp.id(ImportedMcp.discover(roots())[0]!))
  })

  test("flags servers that only speak the older SSE transport", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, ".mcp.json"), { mcpServers: { legacy: { type: "sse", url: "https://mcp.example.com/sse" } } })
    expect(ImportedMcp.discover(roots())[0]?.problem).toContain("SSE")
  })

  test("the consent file holds IDs and fingerprints only", () => {
    const { base, root, write, roots } = fixture({ GITHUB_TOKEN: TOKEN })
    write(path.join(root, ".mcp.json"), { mcpServers: { github: { command: "gh-mcp", args: ["--token", TOKEN], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } } } })
    const found = ImportedMcp.discover(roots())[0]!
    const target = ImportedConsent.file(path.join(base, "state"), root)
    ImportedConsent.write(target, new Map([[ImportedMcp.id(found), { enabled: true, fingerprint: found.fingerprint }]]))
    expect(ImportedConsent.current(ImportedConsent.read(target), ImportedMcp.id(found), found.fingerprint)?.enabled).toBe(true)
    expect(ImportedConsent.current(ImportedConsent.read(target), ImportedMcp.id(found), "changed")).toBeUndefined()
    const stored = readFileSync(target, "utf8")
    expect(stored).not.toContain(TOKEN)
    expect(stored).not.toContain("gh-mcp")
    expect(readdirSync(path.dirname(target))).toEqual([path.basename(target)])
  })
})
