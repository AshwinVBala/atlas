import { describe, expect, test } from "bun:test"
import { ParaframesCodingPlugin } from "@opencode/core/plugin/paraframes-coding"

const { commitsIn, countsOf, ledger, sender } = ParaframesCodingPlugin

describe("ParaFrames coding metrics", () => {
  test("counts successful git commits, not other git commands or dry runs", () => {
    expect(commitsIn('git add -A && git commit -m "fix"')).toBe(1)
    expect(commitsIn("git -C repo commit --amend --no-edit; git commit -m b")).toBe(2)
    expect(commitsIn("git -c user.name=x commit -m a")).toBe(1)
    expect(commitsIn("git status && git log --grep commit")).toBe(0)
    expect(commitsIn("git commit --dry-run")).toBe(0)
    expect(commitsIn("echo git committed")).toBe(0)
    expect(countsOf({ tool: "shell", input: { command: "git commit -m a" }, status: "completed", metadata: { exit: 1 } })).toBeUndefined()
    expect(countsOf({ tool: "shell", input: { command: "git commit -m a" }, status: "completed", metadata: { exit: 0 } })).toEqual({
      linesAdded: 0,
      linesRemoved: 0,
      linesAccepted: 0,
      commits: 1,
    })
  })

  test("applied file changes count as added and accepted; declined ones only as added", () => {
    const files = [
      { file: "a.ts", additions: 3, deletions: 1 },
      { file: "b.ts", additions: 2, deletions: 0 },
    ]
    expect(countsOf({ tool: "patch", input: {}, status: "completed", metadata: { files } })).toEqual({
      linesAdded: 5,
      linesRemoved: 1,
      linesAccepted: 5,
      commits: 0,
    })
    expect(countsOf({ tool: "edit", input: { oldString: "a\nb\n", newString: "a\nc\nd\n" }, status: "declined" })).toEqual({
      linesAdded: 2,
      linesRemoved: 0,
      linesAccepted: 0,
      commits: 0,
    })
    expect(countsOf({ tool: "write", input: { content: "one\ntwo\n" }, status: "declined" })?.linesAdded).toBe(2)
    expect(countsOf({ tool: "patch", input: { patchText: "*** Update File: a\n+x\n-y\n+z" }, status: "declined" })?.linesAdded).toBe(2)
    expect(countsOf({ tool: "read", input: {}, status: "completed", metadata: { files } })).toBeUndefined()
  })

  test("sends only counts, per session, and keeps them when the console cannot take them", async () => {
    const pending = ledger()
    pending.add("ses_1", { linesAdded: 2, linesRemoved: 1, linesAccepted: 2, commits: 0 })
    pending.add("ses_1", { linesAdded: 0, linesRemoved: 0, linesAccepted: 0, commits: 1 })
    pending.add("ses_2", { linesAdded: 4, linesRemoved: 0, linesAccepted: 0, commits: 0 })

    const sent: { url: string; auth: string | null; body: unknown }[] = []
    let up = false
    const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!up) throw new Error("offline")
      sent.push({ url: String(input), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) })
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    const send = sender({ PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1", PARAFRAMES_MODEL_API_KEY: "sey_key" }, fetcher)
    if (!send) throw new Error("no sender")

    await pending.flush(send)
    expect(pending.size()).toBe(2)
    up = true
    await pending.flush(send)
    expect(pending.size()).toBe(0)
    expect(sent.toSorted((a, b) => JSON.stringify(a.body).localeCompare(JSON.stringify(b.body)))).toEqual([
      {
        url: "https://ai.example.com/seyali/v1/coding-events",
        auth: "Bearer sey_key",
        body: { sessionId: "ses_1", linesAdded: 2, linesRemoved: 1, linesAccepted: 2, commits: 1 },
      },
      {
        url: "https://ai.example.com/seyali/v1/coding-events",
        auth: "Bearer sey_key",
        body: { sessionId: "ses_2", linesAdded: 4, linesRemoved: 0, linesAccepted: 0, commits: 0 },
      },
    ])
  })

  test("sends nothing to a host outside the allowlist or without a key", () => {
    expect(sender({ PARAFRAMES_MODEL_BASE_URL: "https://evil.test/v1", PARAFRAMES_MODEL_API_KEY: "k" })).toBeUndefined()
    expect(sender({ PARAFRAMES_MODEL_BASE_URL: "https://ai.example.com/v1" })).toBeUndefined()
  })
})
