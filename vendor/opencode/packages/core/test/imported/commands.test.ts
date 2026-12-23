import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ImportedCommands } from "@opencode/core/imported/commands"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-commands-")))
  made.push(base)
  const home = path.join(base, "home")
  const root = path.join(base, "app")
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const roots = (): ImportedCommands.Roots => ({
    root,
    home,
    claude: [path.join(home, ".claude"), path.join(root, ".claude")],
    project: true,
    global: true,
  })
  return { home, root, write, roots }
}

describe("imported commands", () => {
  test("reads Claude Code, Codex, Cursor and Copilot commands; the project's wins a shared name", () => {
    const { home, root, write, roots } = fixture()
    write(path.join(home, ".claude", "commands", "review.md"), "User review.")
    const project = write(path.join(root, ".claude", "commands", "review.md"), "---\ndescription: Review the change\n---\nProject review of $ARGUMENTS.")
    const nested = write(path.join(root, ".claude", "commands", "frontend", "component.md"), "Make a component named $1.")
    const codex = write(path.join(home, ".codex", "prompts", "draftpr.md"), "---\ndescription: Draft a PR\n---\nDraft a PR for $FILE.")
    const cursor = write(path.join(root, ".cursor", "commands", "lint.md"), "# Fix lint errors\nFix every lint error.")
    const copilot = write(path.join(root, ".github", "prompts", "explain.prompt.md"), "---\ndescription: Explain code\n---\nExplain ${input:topic:What to explain} in ${workspaceFolderBasename}.")
    write(path.join(root, ".cursor", "commands", "review.md"), "Cursor review.")

    const result = ImportedCommands.discover(roots())
    const byName = new Map(result.commands.map((command) => [command.name, command]))
    expect([...byName.keys()].toSorted()).toEqual(["component", "draftpr", "explain", "lint", "review"])
    expect(byName.get("review")).toMatchObject({ path: project, tool: "claude-code", scope: "project", description: "Review the change" })
    expect(byName.get("component")?.path).toBe(nested)
    expect(byName.get("draftpr")).toMatchObject({ path: codex, tool: "codex", scope: "user" })
    expect(byName.get("lint")).toMatchObject({ path: cursor, description: "Fix lint errors" })
    expect(byName.get("explain")).toMatchObject({ path: copilot, template: "Explain $ARGUMENTS in app." })
    expect(result.duplicates.map((item) => [item.tool, item.scope, item.name]).toSorted()).toEqual([
      ["claude-code", "user", "review"],
      ["cursor", "project", "review"],
    ])
  })

  test("fills $ARGUMENTS and numbered placeholders the way Claude Code does, and appends unused input", () => {
    expect(ImportedCommands.evaluate({ tool: "claude-code", template: "Fix issue $ARGUMENTS now." }, "123 urgent")).toBe("Fix issue 123 urgent now.")
    expect(ImportedCommands.evaluate({ tool: "claude-code", template: "Rename $1 to $2." }, "old new name")).toBe("Rename old to new name.")
    expect(ImportedCommands.evaluate({ tool: "cursor", template: "Fix lint." }, "in src/")).toBe("Fix lint.\n\nin src/")
    expect(ImportedCommands.evaluate({ tool: "cursor", template: "Fix lint." }, "")).toBe("Fix lint.")
  })

  test("fills Codex named placeholders from NAME=value words and keeps $$ literal", () => {
    expect(
      ImportedCommands.evaluate({ tool: "codex", template: "Draft a PR for $FILE about $FOCUS. Cost: $$5. Rest: $ARGUMENTS" }, 'FILE=src/a.ts FOCUS="error handling" extra'),
    ).toBe("Draft a PR for src/a.ts about error handling. Cost: $5. Rest: extra")
  })

  test("turns Claude Code's !`command` lines into a request to run them instead of running them", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, ".claude", "commands", "commit.md"), "---\nallowed-tools: Bash(git status:*)\n---\nStatus: !`git status`\nWrite a commit.")
    const command = ImportedCommands.discover(roots()).commands.find((item) => item.name === "commit")
    expect(command?.template).toBe("Status: `git status`\nWrite a commit.\n\nBefore you start, run `git status` and use the output.")
  })
})
