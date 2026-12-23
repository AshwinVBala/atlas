import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ImportedPermissions } from "@opencode/core/imported/permissions"
import { Permission } from "@opencode/core/permission"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-permissions-")))
  made.push(base)
  const home = path.join(base, "home")
  const root = path.join(base, "app")
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const roots: ImportedPermissions.Roots = { root, home, project: true, global: true, claude: true }
  return { home, root, write, roots }
}

const decide = (rules: Permission.Ruleset, action: string, resource: string) =>
  Permission.evaluate(action, resource, [{ action: "*", resource: "*", effect: "allow" }], rules).effect

describe("imported permissions", () => {
  test("imports Claude Code deny rules and never allow or ask rules", () => {
    const { home, root, write, roots } = fixture()
    write(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({
        permissions: {
          allow: ["Bash(*)", "Read(**)"],
          ask: ["Bash(git push:*)"],
          deny: ["Read(./.env)", "Read(./secrets/**)", "Edit(/infra/prod/**)", "Bash(curl:*)", "WebSearch", "mcp__github__delete_repo", "Task(reviewer)"],
        },
      }),
    )
    write(path.join(root, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Read(~/.aws/**)"] } }))
    write(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(//etc/shadow)"] } }))

    const found = ImportedPermissions.discover(roots)
    expect(found.map((item) => item.rule)).toEqual([
      "Read(./.env)",
      "Read(./secrets/**)",
      "Edit(/infra/prod/**)",
      "Bash(curl:*)",
      "WebSearch",
      "mcp__github__delete_repo",
      "Task(reviewer)",
      "Read(~/.aws/**)",
      "Read(//etc/shadow)",
    ])
    const rules = found.flatMap((item) => item.rules)
    expect(rules.every((rule) => rule.effect === "deny")).toBe(true)
    expect(decide(rules, "read", ".env")).toBe("deny")
    expect(decide(rules, "read", "secrets/prod/key.pem")).toBe("deny")
    expect(decide(rules, "read", "src/index.ts")).toBe("allow")
    expect(decide(rules, "edit", "infra/prod/main.tf")).toBe("deny")
    expect(decide(rules, "edit", "infra/dev/main.tf")).toBe("allow")
    expect(decide(rules, "shell", "curl https://example.com")).toBe("deny")
    expect(decide(rules, "shell", "git push origin main")).toBe("allow")
    expect(decide(rules, "websearch", "anything")).toBe("deny")
    expect(decide(rules, "github_delete_repo", "*")).toBe("deny")
    expect(decide(rules, "read", path.join(home, ".aws", "credentials"))).toBe("deny")
    expect(decide(rules, "read", "/etc/shadow")).toBe("deny")
    expect(found.find((item) => item.rule === "Task(reviewer)")).toMatchObject({ rules: [], reason: expect.stringContaining("Task") })
  })

  test("maps .cursorignore and .codeiumignore patterns to read and edit denials, skipping re-includes", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, ".cursorignore"), "# secrets\n.env\nconfig/credentials.yml\n/build/\n!.env.example\n")
    write(path.join(root, ".codeiumignore"), "*.pem\n")
    const found = ImportedPermissions.discover(roots)
    const rules = found.flatMap((item) => item.rules)
    for (const action of ["read", "edit"]) {
      expect(decide(rules, action, ".env")).toBe("deny")
      expect(decide(rules, action, "services/api/.env")).toBe("deny")
      expect(decide(rules, action, "config/credentials.yml")).toBe("deny")
      expect(decide(rules, action, "build/out.js")).toBe("deny")
      expect(decide(rules, action, "keys/server.pem")).toBe("deny")
      expect(decide(rules, action, "src/config/credentials.ts")).toBe("allow")
      expect(decide(rules, action, "src/build.ts")).toBe("allow")
    }
    expect(found.find((item) => item.rule === "!.env.example")).toMatchObject({ rules: [], reason: expect.stringContaining("loosen") })
    expect(found.map((item) => item.tool)).toEqual(["cursor", "cursor", "cursor", "cursor", "windsurf"])
  })

  test("reads nothing when Claude Code files and the project are off", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash"] } }))
    write(path.join(root, ".cursorignore"), ".env\n")
    expect(ImportedPermissions.discover({ ...roots, claude: false, project: false })).toEqual([])
  })
})
