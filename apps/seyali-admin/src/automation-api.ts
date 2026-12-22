import type { Context, MiddlewareHandler } from "hono"
import type { Hono } from "hono"
import type { z } from "zod"
import {
  AUTOMATION_MODEL_ATTENTION_CAPABILITY_HEADER,
  AUTOMATION_SCHEDULE_KINDS_HEADER,
  automationDesktopRunnerRegistrationSchema,
  automationDesktopRunnerResultSchema,
  automationRunnerEventRequestSchema,
  automationRunnerHeartbeatRequestSchema,
  copySharedAutomationSchema,
  createAutomationSchema,
  desktopRunnerInventorySchema,
  createCloudAutomationSchema,
  readableAutomationScheduleKinds,
  runAutomationNowSchema,
  updateAutomationSchema,
  updateAutomationSharingSchema,
  type AutomationAction,
} from "@openwork/types/automations"
import {
  archiveAutomation,
  AutomationRequestError,
  cancelRun,
  claimDesktopRun,
  completeRun,
  copyShared,
  createAutomation,
  desktopWork,
  detailJson,
  executionTargets,
  heartbeat,
  listOwnAutomations,
  listRuns,
  mintRunnerToken,
  ownedAutomation,
  runnerCredential,
  ownedRun,
  getRevision,
  receiptJson,
  recordEvent,
  runJson,
  runnerLease,
  runnerPresence,
  runNow,
  scheduleOf,
  setActive,
  setSharing,
  sharedWith,
  sharingOf,
  updateAutomation,
  type AutomationPatch,
} from "./automations.ts"
import type { Db } from "./db.ts"
import { DEN_API_PATH, publicUrl, type DenEnv } from "./den.ts"
import { audit } from "./events.ts"
import { registerRemoteSessionRunnerRoutes } from "./remote-sessions-api.ts"
import type { HandoffService } from "./handoff.ts"
import { registerHandoffRunnerRoutes } from "./handoff-api.ts"
import type { RemoteSessionHub } from "./remote-sessions.ts"
import { readSettings } from "./settings.ts"
import { eventStream, sseMessage } from "./sse.ts"

const DEFAULT_PAGE = 50
const REMOTE_SESSION_PUSH_HEADER = "x-openwork-remote-session-push"
const MAX_PAGE = 100

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new AutomationRequestError(400, "invalid_request", result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "))
}

async function body(c: Context<DenEnv>) {
  return c.req.json().catch(() => ({}))
}

function page(c: Context<DenEnv>) {
  const offset = Number.parseInt(c.req.query("cursor") ?? "0", 10)
  const limit = Number.parseInt(c.req.query("limit") ?? String(DEFAULT_PAGE), 10)
  return {
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_PAGE) : DEFAULT_PAGE,
  }
}

function agentAction(action: AutomationAction) {
  if (action.kind !== "agent") throw new AutomationRequestError(400, "unsupported_action", "Saved scripts cannot be scheduled in Seyali. Write the steps as instructions instead.")
  return action
}

function bearer(c: Context<DenEnv>) {
  const header = c.req.header("authorization")
  return header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : ""
}

export function registerAutomationRunnerRoutes(app: Hono<DenEnv>, db: Db, hub: RemoteSessionHub, handoff: HandoffService) {
  const runner: MiddlewareHandler<DenEnv> = async (c, next) => {
    const credential = runnerCredential(db, bearer(c))
    if (credential.kind === "disconnected")
      return c.json({ error: "computer_disconnected", message: "An admin disconnected this computer. Sign in again to connect it." }, 403)
    if (credential.kind !== "ok") return c.json({ error: "invalid_token", message: "This computer's Automation credential is not valid. Sign in again." }, 401)
    c.set("runner", credential.auth)
    hub.seen(credential.auth)
    await next()
  }

  app.get("/v1/automation-runner/work", runner, (c) => {
    const auth = c.get("runner")
    const remote = hub.work(auth)
    return c.json({ items: [...remote.commands, ...desktopWork(db, auth).items, ...remote.requests], sessionAccess: hub.policy() })
  })
  app.put("/v1/automation-runner/inventory", runner, async (c) => {
    const updatedAt = hub.putInventory(c.get("runner"), parse(desktopRunnerInventorySchema, await body(c)))
    return c.json({ ok: true, updatedAt })
  })
  app.get("/v1/automation-runners/events", runner, (c) => {
    if (c.req.header(REMOTE_SESSION_PUSH_HEADER) === undefined)
      return c.json({ error: "not_found", message: "Only remote-session announcements are streamed; poll for Automation work" }, 404)
    const token = bearer(c)
    const auth = c.get("runner")
    const valid = () => runnerCredential(db, token).kind === "ok"
    return eventStream(c.req.raw.signal, {
      valid,
      start: ({ write, close }) =>
        hub.openRunnerStream(auth, {
          wake: (cursor) => write(sseMessage("remote_session_work_available", { type: "remote_session_work_available", cursor })),
          valid,
          close,
        }),
    })
  })
  registerRemoteSessionRunnerRoutes(app, hub, runner)
  registerHandoffRunnerRoutes(app, handoff, runner)

  app.post("/v1/automation-runs/:id/claim", runner, (c) => c.json({ assignment: claimDesktopRun(db, c.get("runner"), c.req.param("id")) }))
  app.post("/v1/automation-runs/:id/heartbeat", runner, async (c) => {
    const input = parse(automationRunnerHeartbeatRequestSchema, await body(c))
    return c.json(heartbeat(db, runnerLease(c.get("runner")), c.req.param("id"), input.attempt))
  })
  app.post("/v1/automation-runs/:id/events", runner, async (c) => {
    const input = parse(automationRunnerEventRequestSchema, await body(c))
    recordEvent(db, runnerLease(c.get("runner")), c.req.param("id"), input)
    return c.json({ ok: true }, 202)
  })
  app.post("/v1/automation-runs/:id/complete", runner, async (c) => {
    const input = parse(automationDesktopRunnerResultSchema, await body(c))
    const run = completeRun(db, runnerLease(c.get("runner")), c.req.param("id"), input)
    audit(db, { actor: c.get("runner").member.email, action: `automation.run_${run.status}`, target: run.automation_id, detail: { runId: run.id, executionTarget: "desktop" } })
    return c.json({ run: runJson(run) })
  })
}

export function registerAutomationRoutes(app: Hono<DenEnv>, db: Db, hub: RemoteSessionHub) {
  const log = (c: Context<DenEnv>, action: string, target: string, detail: Record<string, unknown>) =>
    audit(db, { actor: c.get("auth").member.email, action, target, detail })

  app.get("/v1/automations", (c) => {
    const { member } = c.get("auth")
    const { offset, limit } = page(c)
    const kinds = readableAutomationScheduleKinds({
      scheduleKindsHeader: c.req.header(AUTOMATION_SCHEDULE_KINDS_HEADER),
      firstPartyDesktop: c.req.header(AUTOMATION_MODEL_ATTENTION_CAPABILITY_HEADER) !== undefined,
    })
    const { rows, more } = listOwnAutomations(db, member, offset, limit)
    const items = rows
      .filter((row) => {
        const revision = getRevision(db, row.current_revision_id)
        return revision !== undefined && (kinds === null || kinds.has(scheduleOf(revision).kind))
      })
      .map((row) => detailJson(db, row))
    return c.json({ items, nextCursor: more ? String(offset + limit) : null })
  })

  app.post("/v1/automations", async (c) => {
    const { member } = c.get("auth")
    const input = parse(createAutomationSchema, await body(c))
    const automation =
      "action" in input
        ? createAutomation(db, member, { name: input.name, schedule: input.schedule, instructions: agentAction(input.action).instructions, model: agentAction(input.action).model, executionTarget: "cloud" })
        : createAutomation(db, member, { name: input.name, schedule: input.schedule, instructions: input.instructions, model: input.model, executionTarget: "desktop", workspaceId: input.workspaceId ?? null })
    log(c, "automation.created", automation.name, { automationId: automation.id })
    return c.json(detailJson(db, automation), 201)
  })

  app.post("/v1/cloud-automations", async (c) => {
    const { member } = c.get("auth")
    const input = parse(createCloudAutomationSchema, await body(c))
    const action = agentAction(input.action)
    const automation = createAutomation(db, member, { name: input.name, schedule: input.schedule, instructions: action.instructions, model: action.model, executionTarget: "cloud" })
    log(c, "automation.created", automation.name, { automationId: automation.id, executionTarget: "cloud" })
    return c.json(detailJson(db, automation), 201)
  })

  app.get("/v1/automations/:id", (c) => c.json(detailJson(db, ownedAutomation(db, c.get("auth").member, c.req.param("id")))))

  app.patch("/v1/automations/:id", async (c) => {
    const { member } = c.get("auth")
    const automation = ownedAutomation(db, member, c.req.param("id"))
    const input = parse(updateAutomationSchema, await body(c))
    const action = input.action ? agentAction(input.action) : undefined
    const patch: AutomationPatch = {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
      ...(input.executionTarget !== undefined ? { executionTarget: input.executionTarget } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.maximumRuntimeMs !== undefined ? { maximumRuntimeMs: input.maximumRuntimeMs } : {}),
      ...((action?.instructions ?? input.instructions) !== undefined ? { instructions: action?.instructions ?? input.instructions } : {}),
      ...((action?.model ?? input.model) !== undefined ? { model: action?.model ?? input.model } : {}),
    }
    const updated = updateAutomation(db, member, automation, patch)
    log(c, "automation.updated", updated.name, { automationId: updated.id, revisionId: updated.current_revision_id })
    return c.json(detailJson(db, updated))
  })

  app.delete("/v1/automations/:id", (c) => {
    const automation = archiveAutomation(db, ownedAutomation(db, c.get("auth").member, c.req.param("id")))
    log(c, "automation.archived", automation.name, { automationId: automation.id })
    return c.json(detailJson(db, automation))
  })

  for (const [path, active] of [["activate", true], ["deactivate", false]] as const) {
    app.post(`/v1/automations/:id/${path}`, (c) => {
      const automation = setActive(db, ownedAutomation(db, c.get("auth").member, c.req.param("id")), active)
      log(c, `automation.${path}d`, automation.name, { automationId: automation.id })
      return c.json(detailJson(db, automation))
    })
  }

  app.post("/v1/automations/:id/run", async (c) => {
    const automation = ownedAutomation(db, c.get("auth").member, c.req.param("id"))
    const input = parse(runAutomationNowSchema, await body(c))
    const run = runNow(db, automation, input.executionTarget)
    log(c, "automation.run_started", automation.name, { automationId: automation.id, runId: run.id, executionTarget: run.execution_target })
    return c.json({ run: runJson(run) }, 201)
  })

  app.get("/v1/automations/:id/runs", (c) => {
    const automation = ownedAutomation(db, c.get("auth").member, c.req.param("id"))
    const { offset, limit } = page(c)
    const { rows, more } = listRuns(db, automation.id, offset, limit)
    return c.json({ items: rows.map(runJson), nextCursor: more ? String(offset + limit) : null })
  })

  app.get("/v1/automations/:id/sharing", (c) => c.json(sharingOf(ownedAutomation(db, c.get("auth").member, c.req.param("id")))))
  app.put("/v1/automations/:id/sharing", async (c) => {
    const { member } = c.get("auth")
    const automation = ownedAutomation(db, member, c.req.param("id"))
    const sharing = setSharing(db, member, automation, parse(updateAutomationSharingSchema, await body(c)))
    log(c, "automation.shared", automation.name, { automationId: automation.id, ...sharing })
    return c.json(sharing)
  })

  app.get("/v1/shared-automations", (c) => c.json({ items: sharedWith(db, c.get("auth").member), nextCursor: null }))
  app.post("/v1/shared-automations/:id/copy", async (c) => {
    const { member } = c.get("auth")
    const input = parse(copySharedAutomationSchema, await body(c))
    const automation = copyShared(db, member, c.req.param("id"), input)
    log(c, "automation.copied", automation.name, { automationId: automation.id, from: c.req.param("id") })
    return c.json(detailJson(db, automation), 201)
  })

  app.get("/v1/automation-runs/:runId", (c) => {
    const { run, automation } = ownedRun(db, c.get("auth").member, c.req.param("runId"))
    return c.json(receiptJson(db, run, automation))
  })
  app.post("/v1/automation-runs/:runId/cancel", (c) => {
    const { run, automation } = ownedRun(db, c.get("auth").member, c.req.param("runId"))
    const cancelled = cancelRun(db, run)
    log(c, "automation.run_cancelled", automation.name, { automationId: automation.id, runId: run.id })
    return c.json({ run: runJson(cancelled) })
  })

  app.get("/v1/automation-runners/presence", (c) => c.json(runnerPresence(db, c.get("auth").member)))
  app.get("/v1/automation-runners", (c) => c.json(executionTargets(db, c.get("auth").member)))
  for (const path of ["/v1/automation-runners/token", "/v1/session-runners/token"]) {
    app.post(path, async (c) => {
      const registration = parse(automationDesktopRunnerRegistrationSchema, await body(c))
      const audience = `${publicUrl(readSettings(db)) ?? new URL(c.req.url).origin}${DEN_API_PATH}`
      const minted = mintRunnerToken(db, c.get("auth"), registration, audience)
      hub.seen({ member: c.get("auth").member, runnerId: registration.runnerId, capabilities: registration.capabilities })
      return c.json(minted)
    })
  }
}
