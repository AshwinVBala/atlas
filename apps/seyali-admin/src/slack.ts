import { createHash } from "node:crypto"
import type { Db } from "./db.ts"
import { cloudWorkerAvailable, startCloudRun, waitForRun } from "./automations.ts"
import { audit } from "./events.ts"
import { findMemberByEmail } from "./identity.ts"
import { isRecord, record, text, type Json } from "./json.ts"
import { readSettings } from "./settings.ts"

const SLACK_API = "https://slack.com/api"
const RECHECK_MS = 60_000
const RUN_WAIT_MS = 65 * 60_000
const REPLY_LIMIT = 3_500

export interface SocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void
}

export interface SlackOptions {
  fetcher?: typeof fetch
  connect?: (url: string) => SocketLike
  onError?: (error: unknown) => void
  waitMs?: number
}

async function slackCall(fetcher: typeof fetch, token: string, method: string, body?: Record<string, unknown>) {
  const response = await fetcher(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body ?? {}),
  })
  const reply = record(await response.json())
  if (reply.ok !== true) throw new Error(`Slack ${method} failed: ${text(reply.error) ?? response.status}`)
  return reply
}

async function emailOf(fetcher: typeof fetch, botToken: string, userId: string) {
  const response = await fetcher(`${SLACK_API}/users.info?user=${encodeURIComponent(userId)}`, { headers: { authorization: `Bearer ${botToken}` } })
  const reply = record(await response.json())
  return reply.ok === true ? text(record(record(reply.user).profile).email)?.toLowerCase() : undefined
}

export function requestText(raw: string) {
  return raw.replace(/<@[A-Z0-9]+>/g, "").trim()
}

export async function handleSlackEvent(db: Db, event: Json, options: SlackOptions = {}) {
  const fetcher = options.fetcher ?? fetch
  const settings = readSettings(db)
  const botToken = settings.slack.botToken
  if (!settings.slack.enabled || !botToken) return
  const kind = text(event.type)
  const direct = kind === "message" && event.channel_type === "im"
  if ((kind !== "app_mention" && !direct) || event.bot_id || event.subtype) return
  const channel = text(event.channel)
  const user = text(event.user)
  if (!channel || !user) return
  const thread = text(event.thread_ts) ?? text(event.ts)
  const reply = (message: string) => slackCall(fetcher, botToken, "chat.postMessage", { channel, text: message, ...(thread ? { thread_ts: thread } : {}) })

  const request = requestText(text(event.text) ?? "")
  if (!request) return void (await reply("Tell me what to do, for example: summarize open issues labeled bug."))
  const email = await emailOf(fetcher, botToken, user)
  const member = email ? findMemberByEmail(db, email) : undefined
  if (!member || member.status !== "active") {
    audit(db, { actor: email ?? `slack:${user}`, action: "slack.refused", detail: { reason: "not_a_member" } })
    return void (await reply("I only work for Seyali members. Sign in to the Seyali Admin Console with your company account first."))
  }
  if (!cloudWorkerAvailable(db)) return void (await reply("Cloud runs are not set up in this organization yet, so I can't work from Slack."))

  let runId: string
  try {
    runId = startCloudRun(db, member, { instructions: request, name: `Slack: ${request.slice(0, 60)}`, trigger: "manual" })
  } catch (failure) {
    return void (await reply(failure instanceof Error ? failure.message : "That request could not be started."))
  }
  audit(db, { actor: member.email, action: "slack.run_started", target: runId, detail: { channel } })
  await reply("On it.")
  const run = await waitForRun(db, runId, options.waitMs ?? RUN_WAIT_MS)
  if (run.status === "succeeded") return void (await reply((run.resultSummary ?? "Done.").slice(0, REPLY_LIMIT)))
  if (run.status === "cancelled") return void (await reply("That run was cancelled."))
  if (run.status === "failed" || run.status === "skipped") return void (await reply(`That didn't work: ${run.error?.message ?? run.status}`))
  await reply("This is taking longer than an hour; check the run in Seyali Agent.")
}

export function startSlackBot(db: Db, options: SlackOptions = {}) {
  const fetcher = options.fetcher ?? fetch
  const connect = options.connect ?? ((url: string) => new WebSocket(url))
  const report = options.onError ?? (() => undefined)
  const seen = new Set<string>()
  let socket: SocketLike | undefined
  let configured = ""
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const fingerprint = () => {
    const slack = readSettings(db).slack
    return slack.enabled && slack.appToken && slack.botToken ? createHash("sha256").update(`${slack.appToken}\n${slack.botToken}`).digest("hex") : ""
  }

  const onMessage = (data: unknown) => {
    if (typeof data !== "string") return
    let envelope: Json
    try {
      const parsed: unknown = JSON.parse(data)
      if (!isRecord(parsed)) return
      envelope = parsed
    } catch {
      return
    }
    if (envelope.type === "disconnect") return void socket?.close()
    const envelopeId = text(envelope.envelope_id)
    if (envelopeId) socket?.send(JSON.stringify({ envelope_id: envelopeId }))
    const payload = record(envelope.payload)
    const eventId = text(payload.event_id)
    if (envelope.type !== "events_api" || !isRecord(payload.event)) return
    if (eventId) {
      if (seen.has(eventId)) return
      seen.add(eventId)
      if (seen.size > 1_000) seen.clear()
    }
    void handleSlackEvent(db, payload.event, options).catch(report)
  }

  const cycle = async () => {
    timer = undefined
    if (stopped) return
    const current = fingerprint()
    if (socket && current !== configured) {
      socket.close()
      socket = undefined
    }
    if (!socket && current) {
      try {
        const { appToken } = readSettings(db).slack
        const opened = await slackCall(fetcher, appToken ?? "", "apps.connections.open")
        const url = text(opened.url)
        if (!url) throw new Error("Slack did not return a Socket Mode address")
        const next = connect(url)
        configured = current
        socket = next
        next.addEventListener("message", (event) => onMessage(event.data))
        next.addEventListener("close", () => {
          if (socket === next) socket = undefined
          if (!stopped && !timer) timer = setTimeout(() => void cycle(), 1_000)
        })
        next.addEventListener("error", (event) => report(event))
        audit(db, { actor: "system", action: "slack.connected" })
      } catch (failure) {
        report(failure)
      }
    }
    if (!stopped && !timer) timer = setTimeout(() => void cycle(), RECHECK_MS)
  }

  void cycle()
  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      socket?.close()
    },
    connected: () => socket !== undefined,
  }
}

export async function testSlack(db: Db, fetcher: typeof fetch = fetch) {
  const { botToken, appToken } = readSettings(db).slack
  if (!botToken || !appToken) return { ok: false, message: "Add both the bot token and the app-level token" }
  try {
    const identity = await slackCall(fetcher, botToken, "auth.test")
    return { ok: true, message: `Connected to ${text(identity.team) ?? "Slack"} as ${text(identity.user) ?? "the bot"}` }
  } catch (failure) {
    return { ok: false, message: failure instanceof Error ? failure.message : String(failure) }
  }
}
