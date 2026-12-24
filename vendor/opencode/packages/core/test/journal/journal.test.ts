import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Instructions } from "@opencode/core/instructions/index"
import { JournalFormat } from "@opencode/core/journal/format"
import { JournalService } from "@opencode/core/journal/index"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { JournalTools } from "@opencode/core/tool/plugin/journal"
import type { Journal } from "@opencode/schema/journal"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Option } from "effect"
import { location } from "../fixture/location"

const entry = (input: Partial<Journal.Entry> & Pick<Journal.Entry, "type" | "title">): Journal.Entry => ({
  id: input.id ?? JournalFormat.newID(),
  time: input.time ?? "2026-12-24T10:00:00.000Z",
  body: "",
  refs: [],
  file: ".seyali/journal/2026-12.md",
  ...input,
})

const temporary = () => realpathSync(mkdtempSync(path.join(tmpdir(), "seyali-journal-")))

function withService<A>(
  root: string,
  options: { entries?: Config.Entry[]; state?: string; home?: string },
  body: (journal: JournalService.Interface) => Effect.Effect<A, unknown>,
) {
  const layer = LayerNode.compile(JournalService.node, {
    replacements: [
      Location.node.replace(
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) }))),
      ),
      Config.node.replace(Config.testLayer(options.entries ?? [])),
      Global.node.replace(
        Layer.succeed(
          Global.Service,
          Global.Service.of({ ...Global.make(), home: options.home ?? "/nonexistent-home", state: options.state ?? path.join(root, ".state") }),
        ),
      ),
      Environment.node.replace(
        Layer.succeed(Environment.Service, { ...Environment.bare(), local: true, available: true }),
      ),
    ],
  })
  return Effect.runPromise(JournalService.Service.use(body).pipe(Effect.provide(layer)) as Effect.Effect<A>)
}

describe("journal file format", () => {
  test("renders entries that parse back, proof and refs included", () => {
    const written = [
      entry({ type: "decision", title: "Use SQLite FTS for search", body: "FTS5 ships with Bun's SQLite.", refs: ["src/search.ts"], session: "ses_1" }),
      entry({
        type: "verification",
        title: "Unit tests pass",
        time: "2026-12-24T11:00:00.000Z",
        proof: { command: "bun test", exit: 0, excerpt: "42 pass\n0 fail", call: "call_1" },
      }),
      entry({ type: "question", title: "Keep the v1 endpoint?", resolved: true, time: "2026-12-24T12:00:00.000Z" }),
    ]
    const text = JournalFormat.renderFile("2026-12", written)
    expect(text).toStartWith("# Agent journal, December 2026")
    expect(text).toContain("### Decision, 2026-12-24 10:00 UTC: Use SQLite FTS for search")
    expect(text).toContain("> Ran `bun test`, exit 0: 42 pass\n> 0 fail")
    expect(JournalFormat.parseFile(text, ".seyali/journal/2026-12.md")).toEqual(written)
  })

  test("keeps a person's edits to the heading and body", () => {
    const original = entry({ type: "assumption", title: "Node 20 is the minimum", body: "The CI image runs 20." })
    const edited = JournalFormat.renderEntry(original)
      .replace("Node 20 is the minimum", "Node 22 is the minimum")
      .replace("The CI image runs 20.", "The CI image moved to 22 in December.")
    const [parsed] = JournalFormat.parseFile(edited, original.file)
    expect(parsed).toMatchObject({ id: original.id, title: "Node 22 is the minimum", body: "The CI image moved to 22 in December." })
  })

  test("merges two versions of a month by entry, keeping both sides' new entries in time order", () => {
    const shared = entry({ type: "decision", title: "Shared", time: "2026-12-01T00:00:00.000Z" })
    const local = JournalFormat.renderFile("2026-12", [shared, entry({ type: "dead-end", title: "From the Mac", time: "2026-12-03T00:00:00.000Z" })])
    const cloud = JournalFormat.renderFile("2026-12", [
      { ...shared, title: "Shared, changed in the cloud" },
      entry({ type: "decision", title: "From the cloud", time: "2026-12-02T00:00:00.000Z" }),
    ])
    const merged = JournalFormat.parseFile(JournalFormat.mergeFiles("2026-12", local, cloud, shared.file), shared.file)
    expect(merged.map((item) => item.title)).toEqual(["Shared", "From the cloud", "From the Mac"])
  })
})

describe("near-duplicates", () => {
  test("finds a recent entry of the same type that says nearly the same", () => {
    const recent = [entry({ type: "decision", title: "Use FTS5 virtual table for journal search" })]
    expect(JournalFormat.duplicateOf({ type: "decision", title: "Use an FTS5 virtual table for the journal search", body: "" }, recent)).toBe(recent[0])
    expect(JournalFormat.duplicateOf({ type: "dead-end", title: "Use FTS5 virtual table for journal search", body: "" }, recent)).toBeUndefined()
    expect(JournalFormat.duplicateOf({ type: "decision", title: "Store settings in the state folder", body: "" }, recent)).toBeUndefined()
  })

  test("merging appends a new reason and refs once", () => {
    const first = entry({ type: "decision", title: "Use FTS5", body: "It ships with SQLite.", refs: ["a.ts"] })
    const merged = JournalFormat.merge(first, { type: "decision", title: "Use FTS5", body: "Ranking is built in.", refs: ["a.ts", "b.ts"] })
    expect(merged.body).toBe("It ships with SQLite.\n\nRanking is built in.")
    expect(merged.refs).toEqual(["a.ts", "b.ts"])
    expect(JournalFormat.merge(merged, { type: "decision", title: "Use FTS5", body: "Ranking is built in." }).body).toBe(merged.body)
  })
})

describe("scrubbing", () => {
  test("hides secret values and keeps commit hashes and paths", () => {
    const text = [
      "Called the API with sk-proj-abcdefghijklmnopqrstuv and ghp_abcdefghijklmnopqrstuvwxyz0123",
      "export API_KEY=supersecretvalue123 and password: hunter22hunter",
      "Authorization: Bearer abc.def.ghijklmnop",
      "postgres://admin:s3cretpass@db.example.com/app",
      "Commit 3f2c1e9a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e in src/very/long/path/to/a/file/named/something_long.ts",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join("\n")
    const clean = JournalFormat.scrub(text)
    for (const secret of ["sk-proj-abcdefghijklmnopqrstuv", "ghp_abcdefghijklmnopqrstuvwxyz0123", "supersecretvalue123", "hunter22hunter", "abc.def.ghijklmnop", "s3cretpass", "MIIEowIBAAKCAQEA"])
      expect(clean).not.toContain(secret)
    expect(clean).toContain("3f2c1e9a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e")
    expect(clean).toContain("src/very/long/path/to/a/file/named/something_long.ts")
    expect(clean).toContain("postgres://admin:[hidden]@db.example.com/app")
  })

  test("hides secret flags in a command", () => {
    expect(JournalFormat.scrubCommand("deploy --token abc123secret --region us")).toBe("deploy --token [hidden] --region us")
    expect(JournalFormat.scrubCommand("GITHUB_TOKEN=xyz987654 gh pr list")).toBe("GITHUB_TOKEN=[hidden] gh pr list")
  })
})

describe("digest", () => {
  const now = new Date("2026-12-24T12:00:00.000Z")
  const many = Array.from({ length: 60 }, (_, index) =>
    entry({
      type: (["decision", "dead-end", "assumption", "question", "verification"] as const)[index % 5],
      title: `Entry number ${index} about the parser and its edge cases`,
      body: "The reason, in a sentence or two, that a later session needs to know before it touches this code again.",
      time: new Date(now.getTime() - index * 3_600_000).toISOString(),
    }),
  )

  test("sizes to the model: a 16k window gets a tiny digest, a 200k window a fuller one", () => {
    expect(JournalFormat.budget(16_000)).toBe(320)
    expect(JournalFormat.budget(200_000)).toBe(3_000)
    expect(JournalFormat.budget(4_000)).toBe(120)
    const small = JournalFormat.digest(many, 16_000, now)!
    const large = JournalFormat.digest(many, 200_000, now)!
    expect(Math.round(small.length / 4)).toBeLessThanOrEqual(320)
    expect(Math.round(large.length / 4)).toBeLessThanOrEqual(3_000)
    expect(large.length).toBeGreaterThan(small.length * 4)
    // A small window gets one line an entry, without the reason.
    expect(small).not.toContain("The reason, in a sentence")
    expect(large).toContain("The reason, in a sentence")
    expect(small).toMatch(/older entries in \.seyali\/journal\//)
  })

  test("puts open questions and dead ends first, and answered questions last", () => {
    const ranked = JournalFormat.rank(
      [
        entry({ type: "verification", title: "checked" }),
        entry({ type: "question", title: "answered", resolved: true }),
        entry({ type: "decision", title: "decided" }),
        entry({ type: "question", title: "open" }),
        entry({ type: "dead-end", title: "failed" }),
      ],
      now,
    )
    expect(ranked.map((item) => item.title)).toEqual(["open", "failed", "decided", "checked", "answered"])
  })

  test("the instruction source keeps its text during a session and the next baseline carries the newer digest", async () => {
    const root = temporary()
    try {
      const source = (list: Instructions.List) => list[0]
      const before = await withService(root, {}, (journal) => journal.instructions({ context: 200_000 }))
      const first = await Effect.runPromise(Instructions.read(before))
      const value = first[0].value as Record<string, unknown>
      expect(source(before).initial(value as never)).toContain("Keep this project's journal with the journal tool")
      await withService(root, {}, (journal) => journal.write({ type: "dead-end", title: "Polling the socket dropped events", body: "Switched to the push feed." }))
      const after = await withService(root, {}, (journal) => journal.instructions({ context: 200_000 }))
      const second = (await Effect.runPromise(Instructions.read(after)))[0].value as never
      // During the session the change renders nothing, so the cached prompt stays the same.
      expect(source(after).changed(value as never, second)).toBeUndefined()
      // Compaction makes the current value the baseline, and the baseline renders the new digest.
      expect(source(after).initial(second)).toContain("Polling the socket dropped events")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("search", () => {
  test("matches every word, title matches first", () => {
    const found = JournalFormat.search(
      [
        entry({ type: "decision", title: "Cache tokens in memory", body: "Redis was too slow for the parser" }),
        entry({ type: "dead-end", title: "Redis parser cache", body: "Latency" }),
        entry({ type: "decision", title: "Unrelated" }),
      ],
      "redis parser",
    )
    expect(found.map((item) => item.title)).toEqual(["Redis parser cache", "Cache tokens in memory"])
  })
})

describe("git exclude", () => {
  test("adds the journal once and removes only its own lines", () => {
    const added = JournalFormat.withExclude("# git ls-files --others --exclude-from=.git/info/exclude\n*.log")
    expect(added).toContain("\n/.seyali/journal/\n")
    expect(JournalFormat.withExclude(added)).toBe(added)
    expect(JournalFormat.withoutExclude(added)).toBe("# git ls-files --others --exclude-from=.git/info/exclude\n*.log\n")
  })

  test("git ignores the journal by default and tracks it once included", async () => {
    const root = temporary()
    try {
      spawnSync("git", ["init", "-q"], { cwd: root })
      await withService(root, {}, (journal) => journal.write({ type: "decision", title: "Keep the journal out of git", body: "" }))
      const status = () => spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" }).stdout
      expect(readFileSync(path.join(root, ".git/info/exclude"), "utf8")).toContain("/.seyali/journal/")
      expect(status()).not.toContain(".seyali/journal")
      expect(existsSync(path.join(root, ".gitignore"))).toBe(false)
      const included = await withService(root, {}, (journal) => journal.configure({ git: true }))
      expect(included.git).toBe(true)
      expect(readFileSync(path.join(root, ".git/info/exclude"), "utf8")).not.toContain("/.seyali/journal/")
      expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" }).stdout).toContain(".seyali/journal/")
      const excluded = await withService(root, {}, (journal) => journal.configure({ git: false }))
      expect(excluded.git).toBe(false)
      expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" }).stdout).not.toContain(".seyali")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a linked worktree uses the main repository's exclude file", () => {
    const root = temporary()
    try {
      const main = path.join(root, "main")
      mkdirSync(main)
      spawnSync("git", ["init", "-q"], { cwd: main })
      spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: main })
      spawnSync("git", ["worktree", "add", "-q", path.join(root, "linked")], { cwd: main })
      expect(JournalService.excludeFile(path.join(root, "linked"))).toBe(path.join(main, ".git", "info", "exclude"))
      expect(JournalService.excludeFile(root)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("journal service", () => {
  test("writes Markdown under .seyali/journal and merges a near-duplicate", async () => {
    const root = temporary()
    try {
      const results = await withService(root, {}, (journal) =>
        Effect.gen(function* () {
          const first = yield* journal.write({ type: "decision", title: "Use the push feed for events", body: "Polling missed events.", session: "ses_a" })
          const second = yield* journal.write({ type: "decision", title: "Use the push feed for the events", body: "It also cuts load.", session: "ses_a" })
          const listed = yield* journal.list()
          return { first, second, listed }
        }),
      )
      expect(results.first.status).toBe("written")
      expect(results.second.status).toBe("merged")
      expect(results.listed).toHaveLength(1)
      expect(results.listed[0].body).toBe("Polling missed events.\n\nIt also cuts load.")
      const month = new Date().toISOString().slice(0, 7)
      expect(readFileSync(path.join(root, ".seyali", "journal", `${month}.md`), "utf8")).toContain("Use the push feed for events")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("is off when config turns it off or the organization denies journal, and never in the home folder", async () => {
    const root = temporary()
    try {
      const off = Option.getOrThrow(Config.parseInline(JSON.stringify({ journal: { enabled: false } })))
      expect((await withService(root, { entries: [off] }, (journal) => journal.settings())).enabled).toBe(false)
      const denied = Option.getOrThrow(Config.parseInline(JSON.stringify({ policies: [{ action: "tool.use", resource: "journal:*", effect: "deny" }] })))
      const settings = await withService(root, { entries: [denied] }, (journal) => journal.settings())
      expect(settings).toMatchObject({ enabled: false, blocked: true })
      const instructions = await withService(root, { entries: [denied] }, (journal) => journal.instructions({ context: 16_000 }))
      expect((await Effect.runPromise(Instructions.read(instructions)))[0].value).toBe(Instructions.removed)
      expect(await withService(root, { home: root }, (journal) => Effect.succeed(journal.root))).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("turning it off leaves a marker in the folder, so a copy of the folder elsewhere stays off", async () => {
    const root = temporary()
    const elsewhere = temporary()
    try {
      await withService(root, {}, (journal) => journal.configure({ enabled: false }))
      expect(existsSync(path.join(root, ".seyali/journal/.off"))).toBe(true)
      // Another computer has no saved choice for the folder, only the folder itself.
      expect((await withService(root, { state: path.join(elsewhere, "state") }, (journal) => journal.settings())).enabled).toBe(false)
      await withService(root, {}, (journal) => journal.configure({ enabled: true }))
      expect(existsSync(path.join(root, ".seyali/journal/.off"))).toBe(false)
      expect((await withService(root, { state: path.join(elsewhere, "state") }, (journal) => journal.settings())).enabled).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  test("updates an entry in place and lists entries since a time", async () => {
    const root = temporary()
    try {
      const updated = await withService(root, {}, (journal) =>
        Effect.gen(function* () {
          const written = yield* journal.write({ type: "question", title: "Drop Windows 10 support?", body: "" })
          const changed = yield* journal.update(written.entry.id, { resolved: true, body: "Yes, from the next release." })
          const since = yield* journal.list({ since: new Date(Date.now() - 60_000).toISOString() })
          const later = yield* journal.list({ since: new Date(Date.now() + 60_000).toISOString() })
          return { changed, since, later }
        }),
      )
      expect(updated.changed).toMatchObject({ resolved: true, body: "Yes, from the next release." })
      expect(updated.since).toHaveLength(1)
      expect(updated.later).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("journal tool helpers", () => {
  test("a verification finds the shell result it names", () => {
    const shells = [
      { call: "c1", command: "bun test", exit: 1, excerpt: "1 fail" },
      { call: "c2", command: "bun   test", exit: 0, excerpt: "42 pass" },
    ]
    expect(JournalTools.findShell(shells, "bun test")?.call).toBe("c2")
    expect(JournalTools.findShell(shells, "pytest -q")).toBeUndefined()
  })

  test("the excerpt keeps the summary lines of the real output", () => {
    const output = ["\u001b[32mrunning 42 tests\u001b[0m", ...Array.from({ length: 50 }, (_, index) => `line ${index}`), "42 passed, 0 failed in 1.2s"].join("\n")
    expect(JournalTools.excerpt(output)).toBe("42 passed, 0 failed in 1.2s")
  })

  test("writes stay well under the turn limit", () => {
    expect(JournalTools.MAX_PER_TURN).toBeLessThanOrEqual(5)
  })
})

