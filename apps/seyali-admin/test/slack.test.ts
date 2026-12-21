import assert from "node:assert/strict"
import { test } from "node:test"
import { markCloudWorkerSeen } from "../src/automations.ts"
import { updateSettings } from "../src/settings.ts"
import { handleSlackEvent, requestText, startSlackBot, type SocketLike } from "../src/slack.ts"
import { automationSetup } from "./helpers.ts"

function slack() {
  const t = automationSetup()
  updateSettings(t.db, { slack: { enabled: true, appToken: "xapp-1-test", botToken: "xoxb-test" } })
  const posted: { channel: string; text: string; thread_ts?: string }[] = []
  const emails: Record<string, string> = { U_DEV: "dev@paraframes.org", U_GUEST: "visitor@gmail.com" }
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input)
    if (url.includes("/users.info")) {
      const user = new URL(url).searchParams.get("user") ?? ""
      return Response.json({ ok: true, user: { id: user, profile: { email: emails[user] } } })
    }
    if (url.endsWith("/chat.postMessage")) {
      posted.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }
    if (url.endsWith("/apps.connections.open")) return Response.json({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" })
    if (url.endsWith("/auth.test")) return Response.json({ ok: true, team: "ParaFrames", user: "seyali" })
    return Response.json({ ok: false, error: "unknown_method" })
  }
  const finishQueuedRun = async (summary: string) => {
    for (let tries = 0; tries < 200; tries++) {
      const row = t.db.prepare("SELECT id FROM automation_runs WHERE status = 'queued' LIMIT 1").get() as { id: string } | undefined
      if (row) {
        t.db.prepare("UPDATE automation_runs SET status = 'succeeded', result_summary = ?, finished_at = ? WHERE id = ?").run(summary, Date.now(), row.id)
        return row.id
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error("no run was queued")
  }
  return { t, posted, fetcher, finishQueuedRun }
}

test("a member's mention starts a cloud run as that member and the result comes back in the thread", async () => {
  const { t, posted, fetcher, finishQueuedRun } = slack()
  const dev = t.member("dev@paraframes.org")
  await t.admin("PUT", "/policies/models", { defaultModel: "qwen-coder" })
  markCloudWorkerSeen(t.db)
  const handled = handleSlackEvent(t.db, { type: "app_mention", user: "U_DEV", channel: "C1", ts: "100.1", text: "<@USEYALI> summarize open bugs" }, { fetcher, waitMs: 5_000 })
  const runId = await finishQueuedRun("Three open bugs, all in billing.")
  await handled
  assert.deepEqual(posted.map((message) => [message.channel, message.thread_ts, message.text]), [
    ["C1", "100.1", "On it."],
    ["C1", "100.1", "Three open bugs, all in billing."],
  ])
  const owner = t.db.prepare("SELECT a.owner_member_id AS owner, r.execution_target AS target FROM automation_runs r JOIN automations a ON a.id = r.automation_id WHERE r.id = ?").get(runId) as { owner: string; target: string }
  assert.deepEqual([owner.owner, owner.target], [dev.record.id, "cloud"])
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }
  assert.ok(audit.data.some((row) => row.action === "slack.run_started"))
})

test("people who are not members, bots, and a missing cloud worker get no run", async () => {
  const { t, posted, fetcher } = slack()
  t.member("dev@paraframes.org")
  markCloudWorkerSeen(t.db)
  await handleSlackEvent(t.db, { type: "message", channel_type: "im", user: "U_GUEST", channel: "D1", ts: "1.0", text: "delete everything" }, { fetcher })
  assert.match(posted.at(-1)?.text ?? "", /only work for Seyali members/)
  await handleSlackEvent(t.db, { type: "message", channel_type: "im", user: "U_DEV", bot_id: "B1", channel: "D1", ts: "2.0", text: "loop" }, { fetcher })
  await handleSlackEvent(t.db, { type: "message", channel_type: "channel", user: "U_DEV", channel: "C1", ts: "3.0", text: "chatter" }, { fetcher })
  assert.equal(posted.length, 1, "bot messages and plain channel messages are ignored")
  markCloudWorkerSeen(t.db, 0)
  await handleSlackEvent(t.db, { type: "app_mention", user: "U_DEV", channel: "C1", ts: "4.0", text: "<@USEYALI> hi" }, { fetcher })
  assert.match(posted.at(-1)?.text ?? "", /Cloud runs are not set up/)
  assert.equal((t.db.prepare("SELECT count(*) AS n FROM automation_runs").get() as { n: number }).n, 0)
  updateSettings(t.db, { slack: { enabled: false } })
  await handleSlackEvent(t.db, { type: "app_mention", user: "U_DEV", channel: "C1", ts: "5.0", text: "<@USEYALI> hi" }, { fetcher })
  assert.equal(posted.length, 2, "nothing happens while the bot is off")
  assert.equal(requestText("<@U123> fix <@U456> it"), "fix  it")
})

test("the Socket Mode connection acknowledges every envelope and handles each event once", async () => {
  const { t, posted, fetcher } = slack()
  t.member("dev@paraframes.org")
  const listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {}
  const sent: string[] = []
  let closed = false
  let openedUrl = ""
  const socket: SocketLike = {
    send: (data) => void sent.push(data),
    close: () => {
      closed = true
    },
    addEventListener: (type, listener) => void (listeners[type] ??= []).push(listener),
  }
  const bot = startSlackBot(t.db, {
    fetcher,
    connect: (url) => {
      openedUrl = url
      return socket
    },
  })
  for (let tries = 0; tries < 100 && !openedUrl; tries++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(openedUrl, "wss://wss-primary.slack.com/link/?ticket=1")
  const deliver = (envelope: unknown) => listeners.message?.forEach((listener) => listener({ data: JSON.stringify(envelope) }))
  const envelope = { envelope_id: "env-1", type: "events_api", payload: { event_id: "Ev1", event: { type: "app_mention", user: "U_GUEST", channel: "C1", ts: "9.0", text: "<@USEYALI> hi" } } }
  deliver(envelope)
  deliver({ ...envelope, envelope_id: "env-2" })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(sent.map((data) => JSON.parse(data).envelope_id), ["env-1", "env-2"], "every delivery is acknowledged")
  assert.equal(posted.length, 1, "a retried event is handled once")
  deliver({ type: "disconnect" })
  assert.equal(closed, true)
  bot.stop()
  const tested = (await (await t.admin("POST", "/slack/test")).json()) as { ok: boolean }
  assert.equal(tested.ok, false, "the test network has no Slack")
  const settings = (await (await t.admin("GET", "/settings")).json()) as { slack: { appToken: string; botToken: string } }
  assert.deepEqual([settings.slack.appToken, settings.slack.botToken], ["set", "set"], "tokens are never returned")
})
