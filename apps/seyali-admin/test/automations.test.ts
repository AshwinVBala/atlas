import assert from "node:assert/strict"
import { test } from "node:test"
import {
  automationDesktopRunnerAssignmentSchema,
  automationDesktopRunnerPresenceSchema,
  automationDetailSchema,
  automationExecutionTargetListSchema,
  automationListSchema,
  automationRunEventSchema,
  automationRunnerHeartbeatResponseSchema,
  automationRunnerTokenResponseSchema,
  automationRunnerWorkResponseSchema,
  automationRunReceiptSchema,
  automationRunSchema,
  automationSharingSchema,
  sharedAutomationListSchema,
} from "@openwork/types/automations"
import { AutomationRow, claimDesktopRun, forgetUnkeptResults, getRun, heartbeat, markCloudWorkerSeen, receiptJson, RunRow, runnerLease, tickAutomations, verifyRunnerToken } from "../src/automations.ts"
import { issueKey } from "../src/identity.ts"
import { nextDueAt } from "../src/schedule.ts"
import { automationSetup, PUBLIC_URL } from "./helpers.ts"

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
const at = (value: string) => Date.parse(value)
const NEW_YORK = "America/New_York"
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

test("schedules find the next run in the schedule's own time zone, across daylight saving changes", () => {
  const daily = { kind: "daily" as const, timezone: NEW_YORK, hour: 9, minute: 0 }
  assert.equal(iso(nextDueAt(daily, at("2026-03-07T15:00:00Z"))), "2026-03-08T13:00:00.000Z", "9:00 the morning clocks go forward is 13:00 UTC, not 14:00")
  assert.equal(iso(nextDueAt(daily, at("2026-03-08T13:00:00Z"))), "2026-03-09T13:00:00.000Z")
  assert.equal(iso(nextDueAt({ ...daily, hour: 2, minute: 30 }, at("2026-03-08T00:00:00Z"))), "2026-03-08T07:30:00.000Z", "a time the clocks skip runs as soon as it would have")
  const repeated = nextDueAt({ ...daily, hour: 1, minute: 30 }, at("2026-11-01T00:00:00Z"))
  assert.equal(iso(repeated), "2026-11-01T05:30:00.000Z", "a time that happens twice runs the first time")
  assert.equal(iso(nextDueAt({ ...daily, hour: 1, minute: 30 }, repeated ?? 0)), "2026-11-02T06:30:00.000Z", "and only once that day")

  const weekly = { kind: "weekly" as const, timezone: "Asia/Kolkata", daysOfWeek: [1, 3], hour: 10, minute: 15 }
  assert.equal(iso(nextDueAt(weekly, at("2026-12-21T04:00:00Z"))), "2026-12-21T04:45:00.000Z", "later the same Monday")
  assert.equal(iso(nextDueAt(weekly, at("2026-12-21T10:00:00Z"))), "2026-12-23T04:45:00.000Z", "then Wednesday")

  const interval = { kind: "interval" as const, timezone: "Europe/London", everyHours: 3, daysOfWeek: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 }
  const runs: (string | null)[] = []
  let cursor = at("2026-12-25T00:00:00Z")
  for (let index = 0; index < 4; index += 1) {
    const due = nextDueAt(interval, cursor)
    runs.push(iso(due))
    cursor = due ?? cursor
  }
  assert.deepEqual(runs, ["2026-12-25T09:00:00.000Z", "2026-12-25T12:00:00.000Z", "2026-12-25T15:00:00.000Z", "2026-12-28T09:00:00.000Z"], "9, 12 and 15 on weekdays, skipping the weekend")
  assert.equal(iso(nextDueAt({ ...interval, timezone: NEW_YORK, everyHours: 1, startHour: 0, endHour: 24, daysOfWeek: EVERY_DAY }, at("2026-03-08T06:30:00Z"))), "2026-03-08T07:00:00.000Z", "hourly runs skip the missing hour")

  assert.equal(nextDueAt({ kind: "once", timezone: NEW_YORK, at: at("2026-01-01T00:00:00Z") }, at("2026-06-01T00:00:00Z")), null, "a one-time run in the past never runs")
  assert.equal(nextDueAt({ kind: "once", timezone: NEW_YORK, at: at("2027-01-01T00:00:00Z") }, at("2026-06-01T00:00:00Z")), at("2027-01-01T00:00:00Z"))
  assert.equal(nextDueAt({ kind: "event" }, Date.now()), null)
  assert.equal(nextDueAt({ kind: "calendar", timezone: NEW_YORK, edge: "start", offsetMinutes: -10, rule: { withExternalAttendees: false } }, Date.now()), null)
})

test("a Desktop Automation created with the desktop's body reads back in the shared wire format", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const created = await t.den("/v1/automations", dev.key, { body: t.desktopBody() })
  assert.equal(created.status, 201)
  const detail = automationDetailSchema.parse(created.body)
  assert.equal(detail.automation.state, "active")
  assert.equal(detail.automation.ownerMemberId, dev.record.id)
  assert.equal(detail.revision.executionTarget, "desktop")
  assert.match(detail.revision.digest, /^[a-f0-9]{64}$/)
  assert.ok(detail.automation.nextDueAt !== null && detail.automation.nextDueAt > Date.now())
  assert.equal(new Date(detail.automation.nextDueAt).getUTCMinutes(), 30, "9:00 in Kolkata is half past the hour in UTC")
  assert.equal(detail.latestRun, null)

  const listed = automationListSchema.parse((await t.den("/v1/automations", dev.key)).body)
  assert.deepEqual(listed.items.map((item) => item.automation.id), [detail.automation.id])
  assert.equal(listed.nextCursor, null)

  const renamed = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}`, dev.key, { method: "PATCH", body: { name: "Daily summary" } })).body)
  assert.equal(renamed.revision.id, detail.revision.id, "renaming keeps the saved version")
  const edited = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}`, dev.key, { method: "PATCH", body: { instructions: "Summarize yesterday's merged pull requests" } })).body)
  assert.equal(edited.revision.version, 2)
  assert.notEqual(edited.revision.digest, detail.revision.digest)

  const off = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}/deactivate`, dev.key, { body: {} })).body)
  assert.deepEqual([off.automation.state, off.automation.nextDueAt], ["inactive", null])
  const on = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}/activate`, dev.key, { body: {} })).body)
  assert.equal(on.automation.state, "active")

  const calendar = automationDetailSchema.parse(
    (await t.den("/v1/automations", dev.key, { body: t.desktopBody({ schedule: { kind: "calendar", timezone: NEW_YORK, edge: "start", offsetMinutes: -15 } }) })).body,
  )
  assert.equal(calendar.automation.state, "needs_attention")
  assert.equal(calendar.automation.needsAttentionReason?.code, "execution_runtime_unavailable")

  await t.admin("PUT", "/policies/models", { deny: ["gpt-*"] })
  const blocked = await t.den("/v1/automations", dev.key, { body: t.desktopBody({ model: { providerId: "lpr_seyali", modelId: "gpt-5" } }) })
  assert.equal(blocked.status, 400)
  assert.match(blocked.body.message, /gpt-5 is blocked by your organization/)
  const cloud = await t.den("/v1/cloud-automations", dev.key, { body: { name: "Cloud", schedule: { kind: "daily", timezone: NEW_YORK, hour: 8, minute: 0 }, action: { kind: "agent", instructions: "Check the build" } } })
  assert.equal(cloud.status, 400, "cloud Automations need the cloud worker")
  assert.equal(cloud.body.error, "cloud_unavailable")

  const archived = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}`, dev.key, { method: "DELETE" })).body)
  assert.equal(archived.automation.state, "archived")
  assert.ok(!automationListSchema.parse((await t.den("/v1/automations", dev.key)).body).items.some((item) => item.automation.id === detail.automation.id))
})

test("a desktop claims a manual run, reports progress and finishes it, and the owner reads the receipt", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id

  const minted = await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })
  assert.equal(minted.status, 200)
  const { token, eventsPath } = automationRunnerTokenResponseSchema.parse(minted.body)
  assert.equal(eventsPath, "/v1/automation-runners/events")
  const [payload] = token.split(".")
  const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"))
  assert.equal(claims.v, 2)
  assert.equal(claims.a, `${PUBLIC_URL}/api/den`, "the credential is bound to the address the desktop uses")
  assert.deepEqual([claims.o, claims.m, claims.r], ["org_seyali", dev.record.id, "runner-dev-laptop-1"])
  assert.deepEqual(claims.c, ["model_attention_v1", "remote_session_v1", "remote_session_control_v1"], "remote sessions are offered")

  assert.deepEqual(automationDesktopRunnerPresenceSchema.parse((await t.den("/v1/automation-runners/presence", dev.key)).body).connected, true)
  const targets = automationExecutionTargetListSchema.parse((await t.den("/v1/automation-runners", dev.key)).body)
  assert.deepEqual(targets.items.map((item) => item.kind), ["desktop", "cloud"])
  assert.deepEqual(targets.items[1], { kind: "cloud", available: false, runtime: null, cloudComputer: false })

  const started = await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })
  assert.equal(started.status, 201)
  const run = automationRunSchema.parse(started.body.run)
  assert.deepEqual([run.status, run.trigger, run.executionTarget], ["queued", "manual", "desktop"])

  assert.equal((await t.den("/v1/automation-runner/work", dev.key)).status, 401, "the personal key is not a runner credential")
  assert.equal((await t.den("/v1/automations", token)).status, 401, "the runner credential is not a personal key")
  const work = automationRunnerWorkResponseSchema.parse((await t.den("/v1/automation-runner/work", token)).body)
  assert.deepEqual(work.items, [{ runId: run.id, executionTarget: "desktop" }])
  assert.equal((await t.den("/v1/automation-runners/events", token)).status, 404, "only remote-session announcements stream; Automation work is polled")
  assert.equal((await t.den("/v1/automation-runner/inventory", token, { method: "PUT", body: { computer: {}, workspaces: [] } })).status, 400, "a malformed inventory is refused")
  const inventory = { computer: { label: "Dev's MacBook", platform: "darwin", appVersion: "0.1.0" }, workspaces: [] }
  assert.equal((await t.den("/v1/automation-runner/inventory", token, { method: "PUT", body: inventory })).body.ok, true)

  const claimed = await t.den(`/v1/automation-runs/${run.id}/claim`, token, { body: {} })
  assert.equal(claimed.status, 200)
  const assignment = automationDesktopRunnerAssignmentSchema.parse(claimed.body.assignment)
  assert.deepEqual([assignment.attempt, assignment.instructions, assignment.model.modelId, assignment.timeoutMs], [1, "Summarize yesterday's commits in the payments repo", "qwen-coder", 15 * 60_000])
  assert.equal((await t.den(`/v1/automation-runs/${run.id}/claim`, token, { body: {} })).status, 409, "a run is claimed once")

  const beat = automationRunnerHeartbeatResponseSchema.parse((await t.den(`/v1/automation-runs/${run.id}/heartbeat`, token, { body: { attempt: 1 } })).body)
  assert.equal(beat.cancelRequested, false)
  assert.ok(beat.leaseExpiresAt > assignment.leaseExpiresAt - 1)
  assert.equal((await t.den(`/v1/automation-runs/${run.id}/heartbeat`, token, { body: { attempt: 2 } })).body.error, "runner_lease_lost")

  const event = (sequence: number, type: string, payload: Record<string, unknown>) => t.den(`/v1/automation-runs/${run.id}/events`, token, { body: { attempt: 1, sequence, type, payload, createdAt: Date.now() } })
  assert.equal((await event(1, "user", { text: assignment.instructions, executionTarget: "desktop" })).status, 202)
  assert.equal((await event(1, "user", { text: "sent twice" })).status, 202, "a repeated event is accepted and ignored")
  await event(2, "assistant", { text: "Three commits landed.", sessionId: "ses_1" })
  await event(3, "terminal", { status: "succeeded", executionTarget: "desktop" })
  const completed = await t.den(`/v1/automation-runs/${run.id}/complete`, token, {
    body: { attempt: 1, status: "succeeded", sessionId: "ses_1", workspaceId: "ws_1", resultSummary: "Three commits landed.", usage: { inputTokens: 1200, outputTokens: 300, costMicros: 4200 }, error: null },
  })
  assert.equal(completed.status, 200)
  assert.equal(automationRunSchema.parse(completed.body.run).status, "succeeded")

  const receipt = automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${run.id}`, dev.key)).body)
  assert.deepEqual(receipt.events.map((item) => [item.sequence, item.type]), [[1, "user"], [2, "assistant"], [3, "terminal"]])
  assert.equal(receipt.events[0]?.payload.text, assignment.instructions)
  receipt.events.forEach((item) => automationRunEventSchema.parse(item))
  assert.deepEqual([receipt.run.resultSummary, receipt.run.usage.inputTokens, receipt.run.attemptCount], ["Three commits landed.", 1200, 1])
  assert.equal(receipt.automation.latestSuccessfulRunId, run.id)
  const runs = (await t.den(`/v1/automations/${id}/runs`, dev.key)).body
  assert.deepEqual(runs.items.map((item: unknown) => automationRunSchema.parse(item).id), [run.id])
  assert.deepEqual(automationRunnerWorkResponseSchema.parse((await t.den("/v1/automation-runner/work", token)).body).items, [])
})

test("cancelling tells the desktop at its next heartbeat, and a queued run stops at once", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })).body)

  const queued = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
  const stopped = automationRunSchema.parse((await t.den(`/v1/automation-runs/${queued.id}/cancel`, dev.key, { body: {} })).body.run)
  assert.deepEqual([stopped.status, stopped.error?.code], ["cancelled", "cancelled"])

  const running = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
  await t.den(`/v1/automation-runs/${running.id}/claim`, token, { body: {} })
  const asked = automationRunSchema.parse((await t.den(`/v1/automation-runs/${running.id}/cancel`, dev.key, { body: {} })).body.run)
  assert.equal(asked.status, "claimed", "a claimed run keeps running until the desktop stops it")
  const beat = automationRunnerHeartbeatResponseSchema.parse((await t.den(`/v1/automation-runs/${running.id}/heartbeat`, token, { body: { attempt: 1 } })).body)
  assert.equal(beat.cancelRequested, true)
  const done = await t.den(`/v1/automation-runs/${running.id}/complete`, token, {
    body: { attempt: 1, status: "cancelled", sessionId: null, workspaceId: null, resultSummary: null, usage: { inputTokens: null, outputTokens: null, costMicros: null }, error: { code: "cancelled", message: "Automation run cancelled or lease lost", retryable: false } },
  })
  assert.equal(automationRunSchema.parse(done.body.run).status, "cancelled")
})

test("a run whose desktop goes quiet is retried once, then fails with lease_lost", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })).body)
  const runner = verifyRunnerToken(t.db, token)
  assert.ok(runner)
  const run = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)

  const start = Date.now()
  assert.equal(claimDesktopRun(t.db, runner, run.id, start).attempt, 1)
  assert.deepEqual(tickAutomations(t.db, start + 61_000), { queued: 0, requeued: 1, leaseLost: 0, skipped: 0 })
  const retried = getRun(t.db, run.id)
  assert.deepEqual([retried?.status, retried?.available_at], ["queued", start + 61_000 + 30_000], "it waits 30 seconds before the second try")
  assert.throws(() => heartbeat(t.db, runnerLease(runner), run.id, 1, start + 62_000), /no longer holds the run/)
  assert.equal(claimDesktopRun(t.db, runner, run.id, start + 91_000).attempt, 2)
  assert.deepEqual(tickAutomations(t.db, start + 200_000), { queued: 0, requeued: 0, leaseLost: 1, skipped: 0 })
  const lost = automationRunSchema.parse(automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${run.id}`, dev.key)).body).run)
  assert.deepEqual([lost.status, lost.error?.code, lost.attemptCount], ["failed", "lease_lost", 2])
})

test("a desktop run nobody picks up is skipped as runner_unavailable", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  const run = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
  assert.equal(tickAutomations(t.db, Date.now() + 14 * 60_000).skipped, 0)
  assert.equal(tickAutomations(t.db, Date.now() + 16 * 60_000).skipped, 1)
  const skipped = automationRunSchema.parse((await t.den(`/v1/automation-runs/${run.id}`, dev.key)).body.run)
  assert.deepEqual([skipped.status, skipped.error?.code], ["skipped", "runner_unavailable"])
})

test("the scheduler queues one run per due time and moves the next due time on", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const detail = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body)
  const due = detail.automation.nextDueAt ?? 0
  assert.equal(tickAutomations(t.db, due - 1).queued, 0)
  assert.equal(tickAutomations(t.db, due).queued, 1)
  assert.equal(tickAutomations(t.db, due + 1).queued, 0, "the same due time is never queued twice")
  const after = automationDetailSchema.parse((await t.den(`/v1/automations/${detail.automation.id}`, dev.key)).body)
  assert.equal(after.automation.nextDueAt, due + 86_400_000)
  assert.deepEqual([after.latestRun?.trigger, after.latestRun?.scheduledFor, after.latestRun?.idempotencyKey], ["scheduled", due, `${detail.automation.id}:${due}`])

  await t.admin("PATCH", `/members/${dev.record.id}`, { status: "suspended" })
  assert.equal(tickAutomations(t.db, due + 86_400_000).queued, 0, "a suspended person's Automations do not run")
  const waiting = getRun(t.db, after.latestRun?.id ?? "")
  assert.equal(waiting?.status, "skipped", "and what was waiting is dropped")
  assert.match(waiting?.error ?? "", /owner_membership_lost/)
})

test("losing access to the model fails runs with model_access_lost and flags the Automation", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })).body)
  const waiting = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)

  await t.admin("PUT", "/policies/models", { deny: ["qwen-*"] })
  const claim = await t.den(`/v1/automation-runs/${waiting.id}/claim`, token, { body: {} })
  assert.deepEqual([claim.status, claim.body.error], [409, "model_access_lost"])
  const failed = automationRunSchema.parse((await t.den(`/v1/automation-runs/${waiting.id}`, dev.key)).body.run)
  assert.deepEqual([failed.status, failed.error?.code], ["failed", "model_access_lost"])
  const flagged = automationDetailSchema.parse((await t.den(`/v1/automations/${id}`, dev.key)).body)
  assert.deepEqual([flagged.automation.state, flagged.automation.needsAttentionReason?.code, flagged.automation.nextDueAt], ["needs_attention", "model_access_lost", null])

  const now = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
  assert.deepEqual([now.status, now.error?.code], ["failed", "model_access_lost"], "a manual run fails straight away too")
  assert.equal((await t.den(`/v1/automations/${id}/activate`, dev.key, { body: {} })).status, 400, "it cannot be turned back on until access returns")
  await t.admin("PUT", "/policies/models", { deny: [] })
  assert.equal(automationDetailSchema.parse((await t.den(`/v1/automations/${id}/activate`, dev.key, { body: {} })).body).automation.state, "active")
})

test("people only see and run their own Automations, and share them on purpose", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const other = t.member("other@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  const run = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
  const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", other.key, { body: t.registration("runner-other-laptop") })).body)

  assert.equal((await t.den(`/v1/automations/${id}`, other.key)).status, 404)
  assert.equal((await t.den(`/v1/automations/${id}/run`, other.key, { body: {} })).status, 404)
  assert.equal((await t.den(`/v1/automation-runs/${run.id}`, other.key)).status, 404)
  assert.equal((await t.den(`/v1/automation-runs/${run.id}/cancel`, other.key, { body: {} })).status, 404)
  assert.deepEqual(automationListSchema.parse((await t.den("/v1/automations", other.key)).body).items, [])
  assert.deepEqual(automationRunnerWorkResponseSchema.parse((await t.den("/v1/automation-runner/work", token)).body).items, [])
  assert.equal((await t.den(`/v1/automation-runs/${run.id}/claim`, token, { body: {} })).status, 404)
  assert.equal(getRun(t.db, run.id)?.status, "queued")

  assert.deepEqual(sharedAutomationListSchema.parse((await t.den("/v1/shared-automations", other.key)).body).items, [])
  assert.equal((await t.den(`/v1/automations/${id}/sharing`, dev.key, { method: "PUT", body: { orgWide: true } })).status, 403, "sharing with everyone is for owners and admins")
  const sharing = automationSharingSchema.parse((await t.den(`/v1/automations/${id}/sharing`, dev.key, { method: "PUT", body: { memberIds: [other.record.id, "mem_missing"] } })).body)
  assert.deepEqual(sharing, { orgWide: false, memberIds: [other.record.id], teamIds: [] })
  const shared = sharedAutomationListSchema.parse((await t.den("/v1/shared-automations", other.key)).body)
  assert.deepEqual(shared.items.map((item) => [item.id, item.sharedBy.memberId, item.action.kind]), [[id, dev.record.id, "agent"]])
  const copied = await t.den(`/v1/shared-automations/${id}/copy`, other.key, { body: { name: "My copy" } })
  assert.equal(copied.status, 201)
  const copy = automationDetailSchema.parse(copied.body)
  assert.deepEqual([copy.automation.ownerMemberId, copy.automation.name, copy.revision.instructions], [other.record.id, "My copy", "Summarize yesterday's commits in the payments repo"])
})

test("forged, expired and signed-out runner credentials are refused", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const other = t.member("other@paraframes.org")
  const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })).body)
  const [payload, signature] = token.split(".")
  const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"))
  const forged = `${Buffer.from(JSON.stringify({ ...claims, m: other.record.id })).toString("base64url")}.${signature}`
  assert.equal((await t.den("/v1/automation-runner/work", forged)).status, 401)
  assert.equal((await t.den("/v1/automation-runner/work", `${payload}.${"A".repeat(43)}`)).status, 401)
  assert.ok(verifyRunnerToken(t.db, token))
  assert.equal(verifyRunnerToken(t.db, token, Date.now() + 61 * 60_000), undefined, "a credential lasts an hour")
  assert.equal((await t.den("/v1/automation-runners/token", dev.key, { body: { ...t.registration(), platform: "plan9" } })).status, 400, "a malformed registration is refused so the desktop can retry")

  await new Promise((resolve) => setTimeout(resolve, 2))
  await t.admin("POST", `/members/${dev.record.id}/sign-out`)
  assert.equal((await t.den("/v1/automation-runner/work", token)).status, 401, "signing out everywhere ends the runner credential too")
})

test("the desktop learns that Automations are on, and cloud runs only while a worker runs", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const config = (await t.den("/v1/me/desktop-config", dev.key)).body
  assert.deepEqual([config.automationsEnabled, config.desktopAutomationsEnabled, config.cloudAutomationsEnabled], [true, true, false])
  markCloudWorkerSeen(t.db)
  assert.equal((await t.den("/v1/me/desktop-config", dev.key)).body.cloudAutomationsEnabled, true)
  const targets = automationExecutionTargetListSchema.parse((await t.den("/v1/automation-runners", dev.key)).body)
  assert.deepEqual(targets.items, [{ kind: "cloud", available: true, runtime: "headless", cloudComputer: false }])
})

test("admins see every Automation and recent run, and can turn one off", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
  await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })
  const overview = (await (await t.admin("GET", "/automations")).json()) as {
    automations: { id: string; owner: { email: string }; executionTarget: string }[]
    runs: { status: string }[]
    cloudWorker: { available: boolean }
  }
  assert.deepEqual(overview.automations.map((item) => [item.id, item.owner.email, item.executionTarget]), [[id, "dev@paraframes.org", "desktop"]])
  assert.deepEqual(overview.runs.map((item) => item.status), ["queued"])
  assert.equal(overview.cloudWorker.available, false)

  const viewer = t.member("viewer@paraframes.org")
  const viewerKey = issueKey(t.db, { memberId: viewer.record.id, kind: "admin", name: "test" }).secret
  assert.equal((await t.admin("GET", "/automations", undefined, viewerKey)).status, 403, "seeing Automations needs automations.read")
  assert.equal((await t.admin("POST", `/automations/${id}/deactivate`, undefined, viewerKey)).status, 403)
  const off = await t.admin("POST", `/automations/${id}/deactivate`)
  assert.equal(off.status, 200)
  assert.equal(automationDetailSchema.parse((await t.den(`/v1/automations/${id}`, dev.key)).body).automation.state, "inactive")
  const audit = (await (await t.admin("GET", "/audit")).json()) as { data: { action: string }[] }
  assert.ok(audit.data.some((entry) => entry.action === "automation.deactivated"))
})

test("zero data retention keeps no Automation text, and the retention job clears old results", async () => {
  const t = automationSetup()
  const dev = t.member("dev@paraframes.org")
  const runOnce = async () => {
    const id = automationDetailSchema.parse((await t.den("/v1/automations", dev.key, { body: t.desktopBody() })).body).automation.id
    const { token } = automationRunnerTokenResponseSchema.parse((await t.den("/v1/automation-runners/token", dev.key, { body: t.registration() })).body)
    const run = automationRunSchema.parse((await t.den(`/v1/automations/${id}/run`, dev.key, { body: {} })).body.run)
    await t.den(`/v1/automation-runs/${run.id}/claim`, token, { body: {} })
    await t.den(`/v1/automation-runs/${run.id}/events`, token, { body: { attempt: 1, sequence: 1, type: "assistant", payload: { text: "Secret findings" }, createdAt: Date.now() } })
    await t.den(`/v1/automation-runs/${run.id}/events`, token, { body: { attempt: 1, sequence: 2, type: "usage", payload: { inputTokens: 5 }, createdAt: Date.now() } })
    await t.den(`/v1/automation-runs/${run.id}/complete`, token, {
      body: { attempt: 1, status: "succeeded", sessionId: null, workspaceId: null, resultSummary: "Secret findings", usage: { inputTokens: 5, outputTokens: 1, costMicros: null }, error: null },
    })
    return automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${run.id}`, dev.key)).body)
  }

  const kept = await runOnce()
  assert.equal(kept.run.resultSummary, "Secret findings")
  t.db.prepare("UPDATE automation_runs SET finished_at = 0").run()
  const applied = (await (await t.admin("POST", "/compliance/retention/run")).json()) as { automationTexts: number }
  assert.ok(applied.automationTexts >= 2)
  const cleared = automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${kept.run.id}`, dev.key)).body)
  assert.equal(cleared.run.resultSummary, null)
  assert.deepEqual(cleared.events.map((item) => item.type), ["usage"], "usage counts outlive the text")

  await t.admin("PATCH", "/settings", { zeroDataRetention: true })
  const zero = await runOnce()
  const stored = t.db.prepare("SELECT result_summary FROM automation_runs WHERE id = ?").get(zero.run.id) as { result_summary: string | null }
  assert.equal(stored.result_summary, null, "nothing is written to the database")
  const payloads = (t.db.prepare("SELECT payload FROM automation_run_events WHERE run_id = ?").all(zero.run.id) as { payload: string }[]).map((row) => row.payload)
  assert.ok(!payloads.some((payload) => payload.includes("Secret")))
  assert.equal(zero.run.resultSummary, "Secret findings", "the owner sees the result held in memory")
  assert.deepEqual(zero.events.find((item) => item.type === "assistant")?.payload, { text: "Secret findings" })
  assert.equal(zero.run.usage.inputTokens, 5)
  const shown = (await t.den(`/v1/automation-runs/${zero.run.id}`, dev.key)).body as { retention: { kept: boolean; availableUntil: string } }
  assert.equal(shown.retention.kept, false)
  const until = Date.parse(shown.retention.availableUntil)
  assert.ok(until > Date.now() && until <= Date.now() + 10 * 60_000 + 1_000, "after the first look it stays for ten minutes")

  const row = t.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(zero.run.id)
  const owner = t.db.prepare("SELECT * FROM automations WHERE id = ?").get(zero.automation.id)
  const later = receiptJson(t.db, RunRow.parse(row), AutomationRow.parse(owner), until + 1)
  assert.equal(later.run.resultSummary, null, "then it is gone")
  assert.deepEqual(later.events.find((item) => item.type === "assistant")?.payload, {})

  const another = await runOnce()
  assert.equal(another.run.resultSummary, "Secret findings")
  forgetUnkeptResults()
  const restarted = automationRunReceiptSchema.parse((await t.den(`/v1/automation-runs/${another.run.id}`, dev.key)).body)
  assert.equal(restarted.run.resultSummary, null, "a console restart forgets it")
})
