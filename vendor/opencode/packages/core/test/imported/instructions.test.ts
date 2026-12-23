import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ImportedInstructions } from "@opencode/core/imported/instructions"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-imported-")))
  made.push(base)
  const home = path.join(base, "home")
  const root = path.join(base, "work", "app")
  mkdirSync(home, { recursive: true })
  mkdirSync(root, { recursive: true })
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const roots = (overrides: Partial<ImportedInstructions.Roots> = {}): ImportedInstructions.Roots => ({
    start: root,
    root,
    stop: root,
    home,
    project: true,
    global: true,
    claude: true,
    ...overrides,
  })
  return { base, home, root, write, roots }
}

const paths = (found: ImportedInstructions.Found) => found.entries.map((entry) => entry.path)

describe("imported instructions", () => {
  test("loads CLAUDE.md beside AGENTS.md, CLAUDE.local.md and .claude/CLAUDE.md, user files first", () => {
    const { home, root, write, roots } = fixture()
    const agents = write(path.join(root, "AGENTS.md"), "Shared rules for every agent.")
    const claude = write(path.join(root, "CLAUDE.md"), "Run the unit tests before you finish.")
    const nested = write(path.join(root, ".claude", "CLAUDE.md"), "Prefer small commits.")
    const local = write(path.join(root, "CLAUDE.local.md"), "My sandbox URL is in the README.")
    const user = write(path.join(home, ".claude", "CLAUDE.md"), "Answer briefly.")
    const codex = write(path.join(home, ".codex", "AGENTS.md"), "Use pnpm.")

    const found = ImportedInstructions.discover(roots(), [{ path: agents, content: "Shared rules for every agent." }])
    expect(paths(found)).toEqual([user, codex, claude, nested, local])
    expect(found.entries.map((entry) => [entry.tool, entry.scope, entry.kind])).toEqual([
      ["claude-code", "user", "always"],
      ["codex", "user", "always"],
      ["claude-code", "project", "always"],
      ["claude-code", "project", "always"],
      ["claude-code", "project", "always"],
    ])
  })

  test("reads Codex's folder from CODEX_HOME and skips Claude Code files when asked to", () => {
    const { base, root, write, roots } = fixture()
    write(path.join(root, "CLAUDE.md"), "Claude only.")
    const codex = write(path.join(base, "codex-home", "AGENTS.md"), "Codex user rules.")
    const found = ImportedInstructions.discover(roots({ claude: false, codexHome: path.join(base, "codex-home") }), [])
    expect(paths(found)).toEqual([codex])
  })

  test("follows @imports up to five hops, after the file that names them, and only once", () => {
    const { root, write, roots } = fixture()
    const agents = write(path.join(root, "AGENTS.md"), "Agents file.")
    const claude = write(path.join(root, "CLAUDE.md"), "See @docs/style.md and @AGENTS.md.\n\n```\n@docs/ignored.md\n```\nMail me at someone@example.com")
    const style = write(path.join(root, "docs", "style.md"), "Style guide. Also @./deep/one.md")
    write(path.join(root, "docs", "ignored.md"), "Inside a code block, never imported.")
    const one = write(path.join(root, "docs", "deep", "one.md"), "One @two.md")
    const two = write(path.join(root, "docs", "deep", "two.md"), "Two @three.md")
    const three = write(path.join(root, "docs", "deep", "three.md"), "Three @four.md")
    const four = write(path.join(root, "docs", "deep", "four.md"), "Four @five.md")
    write(path.join(root, "docs", "deep", "five.md"), "Five, one hop too far.")

    const found = ImportedInstructions.discover(roots(), [{ path: agents, content: "Agents file." }])
    expect(paths(found)).toEqual([claude, style, one, two, three, four])
    expect(found.entries.find((entry) => entry.path === style)?.importedBy).toBe(claude)
    expect(found.skipped).toContainEqual(expect.objectContaining({ path: agents, status: "duplicate", importedBy: claude }))
  })

  test("follows imports in a CLAUDE.md the engine already loads", () => {
    const { root, write, roots } = fixture()
    const claude = write(path.join(root, "CLAUDE.md"), "Read @notes.md")
    const notes = write(path.join(root, "notes.md"), "Notes.")
    const found = ImportedInstructions.discover(roots(), [{ path: claude, content: "Read @notes.md" }])
    expect(paths(found)).toEqual([notes])
  })

  test("does not follow a project file's import out of the project, except into ~/.claude", () => {
    const { base, home, root, write, roots } = fixture()
    const secret = write(path.join(base, "elsewhere", "private.md"), "Not for the model.")
    const personal = write(path.join(home, ".claude", "project-notes.md"), "Personal notes.")
    write(path.join(home, ".ssh", "config.md"), "Host list.")
    write(path.join(root, "CLAUDE.md"), `Read @${secret} and @~/.claude/project-notes.md and @~/.ssh/config.md`)
    const found = ImportedInstructions.discover(roots(), [])
    expect(paths(found)).toContain(personal)
    expect(paths(found)).not.toContain(secret)
    expect(found.entries.some((entry) => entry.content.includes("Not for the model"))).toBe(false)
    expect(found.entries.some((entry) => entry.content.includes("Host list"))).toBe(false)
    expect(found.skipped.filter((entry) => entry.status === "skipped").map((entry) => entry.path)).toEqual([
      secret,
      path.join(home, ".ssh", "config.md"),
    ])
  })

  test("loads a file reached twice once: by symlink and by identical text", () => {
    const { root, write, roots } = fixture()
    const agents = write(path.join(root, "AGENTS.md"), "Same rules.")
    symlinkSync(agents, path.join(root, "CLAUDE.md"))
    write(path.join(root, ".claude", "CLAUDE.md"), "Same rules.\n")
    const found = ImportedInstructions.discover(roots(), [{ path: agents, content: "Same rules." }])
    expect(found.entries).toEqual([])
    expect(found.skipped.map((entry) => entry.status)).toEqual(["duplicate", "duplicate"])
  })

  test("reads Cursor rules by kind, including unquoted globs YAML rejects, and the legacy .cursorrules", () => {
    const { root, write, roots } = fixture()
    const always = write(path.join(root, ".cursor", "rules", "always.mdc"), "---\ndescription: House style\nalwaysApply: true\n---\nUse tabs.")
    const scoped = write(path.join(root, ".cursor", "rules", "frontend", "react.mdc"), "---\ndescription: React\nglobs: *.tsx,src/ui/**\nalwaysApply: false\n---\nUse hooks.")
    const requested = write(path.join(root, ".cursor", "rules", "release.mdc"), "---\ndescription: How to cut a release\n---\nTag first.")
    const legacy = write(path.join(root, ".cursorrules"), "Legacy rules.")
    const found = ImportedInstructions.discover(roots(), [])
    const byPath = new Map(found.entries.map((entry) => [entry.path, entry]))
    expect(byPath.get(always)).toMatchObject({ kind: "always", content: "Use tabs.", tool: "cursor" })
    expect(byPath.get(scoped)).toMatchObject({ kind: "glob", globs: ["*.tsx", "src/ui/**"], description: "React", base: root })
    expect(byPath.get(requested)).toMatchObject({ kind: "on-request", description: "How to cut a release" })
    expect(byPath.get(legacy)).toMatchObject({ kind: "always" })
  })

  test("reads GitHub Copilot and Windsurf instructions", () => {
    const { root, write, roots } = fixture()
    const main = write(path.join(root, ".github", "copilot-instructions.md"), "Copilot rules.")
    const css = write(path.join(root, ".github", "instructions", "css.instructions.md"), '---\napplyTo: "**/*.css"\n---\nUse variables.')
    const all = write(path.join(root, ".github", "instructions", "all.instructions.md"), '---\napplyTo: "**"\n---\nBe kind.')
    const windsurf = write(path.join(root, ".windsurf", "rules", "db.md"), "---\ntrigger: model_decision\ndescription: Database changes\n---\nWrite migrations.")
    const found = ImportedInstructions.discover(roots(), [])
    const byPath = new Map(found.entries.map((entry) => [entry.path, entry]))
    expect(byPath.get(main)?.kind).toBe("always")
    expect(byPath.get(css)).toMatchObject({ kind: "glob", globs: ["**/*.css"] })
    expect(byPath.get(all)?.kind).toBe("always")
    expect(byPath.get(windsurf)).toMatchObject({ kind: "on-request", tool: "windsurf", description: "Database changes" })
  })

  test("matches glob rules against paths relative to the folder that holds the rules", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, ".cursor", "rules", "react.mdc"), "---\nglobs: *.tsx, src/api/**\n---\nUse hooks.")
    const found = ImportedInstructions.discover(roots(), [])
    expect(ImportedInstructions.matching(found.entries, path.join(root, "web", "Button.tsx"))).toHaveLength(1)
    expect(ImportedInstructions.matching(found.entries, path.join(root, "src", "api", "users.ts"))).toHaveLength(1)
    expect(ImportedInstructions.matching(found.entries, path.join(root, "src", "lib", "users.ts"))).toHaveLength(0)
    expect(ImportedInstructions.matching(found.entries, path.join(root, "..", "other", "Button.tsx"))).toHaveLength(0)
  })

  test("fits always-on files to a tenth of the model's window, project files first, and lists the rest", () => {
    const { home, root, write, roots } = fixture()
    write(path.join(home, ".claude", "CLAUDE.md"), "User preference. ".repeat(40))
    write(path.join(root, "CLAUDE.md"), "Project rule. ".repeat(60))
    write(path.join(root, ".cursorrules"), "Long legacy rules. ".repeat(400))
    write(path.join(root, ".cursor", "rules", "db.mdc"), "---\ndescription: Database work\n---\nUse migrations.")
    const found = ImportedInstructions.discover(roots(), [])

    expect(ImportedInstructions.budget(0)).toBe(16_000)
    expect(ImportedInstructions.budget(8_000)).toBe(800)
    expect(ImportedInstructions.budget(2_000)).toBe(500)
    expect(ImportedInstructions.budget(1_000_000)).toBe(16_000)

    const large = ImportedInstructions.plan(found.entries, ImportedInstructions.budget(200_000), 0)
    expect(large.demoted.size).toBe(0)
    expect(large.listed.map((entry) => path.basename(entry.path))).toEqual(["db.mdc"])

    const small = ImportedInstructions.plan(found.entries, ImportedInstructions.budget(8_000), 0)
    expect(small.files.map((entry) => entry.path)).toEqual([path.join(home, ".claude", "CLAUDE.md"), path.join(root, "CLAUDE.md")])
    expect([...small.demoted]).toEqual([path.join(root, ".cursorrules")])

    const crowded = ImportedInstructions.plan(found.entries, ImportedInstructions.budget(8_000), 700)
    expect(crowded.files).toEqual([])
    expect(crowded.listed).toHaveLength(4)

    const text = ImportedInstructions.renderList(crowded.listed, 2)
    expect(text).toContain("app/CLAUDE.md [Claude Code]: Applies to all work here, but is too long to include")
    expect(text).toContain("- 2 more rules in the same folders.")
  })

  test("reads nothing from the project when project discovery is off", () => {
    const { root, write, roots } = fixture()
    write(path.join(root, "CLAUDE.md"), "Project.")
    write(path.join(root, ".cursorrules"), "Cursor.")
    expect(ImportedInstructions.discover(roots({ project: false, global: false }), []).entries).toEqual([])
  })
})
