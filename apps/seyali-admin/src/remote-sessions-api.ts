import {
  remoteSessionAnswerInputSchema,
  remoteSessionCommandCompleteRequestSchema,
  remoteSessionCommandSessionReportSchema,
  remoteSessionModelSchema,
  remoteSessionRequestCompleteRequestSchema,
  runnerSessionReportSchema,
} from "@openwork/types/automations"
import type { Context, Hono, MiddlewareHandler } from "hono"
import { z } from "zod"
import type { Db } from "./db.ts"
import type { DenEnv } from "./den.ts"
import { audit } from "./events.ts"
import { clientIp } from "./http.ts"
import { createHandoffService, type HandoffOptions, type HandoffService } from "./handoff.ts"
import { authenticate } from "./identity.ts"
import { isRecord } from "./json.ts"
import { createPushService, deviceInputSchema, deviceJson, devicePatchSchema, memberDevices, ownDevice, registerDevice, removeDevice, updateDevice, type PushOptions, type PushService } from "./push.ts"
import { createRemoteSessionHub, MAX_WAIT_MS, RemoteSessionError, type RemoteSessionHub, type RequestCall, type SessionTarget } from "./remote-sessions.ts"
import { createSecurityScans, type ScanOptions, type SecurityScans } from "./security-scans.ts"
import { createSandbox, type Sandbox } from "./sandbox.ts"
import { readSettings } from "./settings.ts"
import { eventStream, sseMessage } from "./sse.ts"

export type Services = { hub: RemoteSessionHub; push: PushService; handoff: HandoffService; sandbox: Sandbox; scans: SecurityScans }

export type ServiceOptions = { now?: () => number; push?: PushOptions; handoff?: HandoffOptions; sandbox?: Sandbox; scans?: Omit<ScanOptions, "sandbox"> }

export function createServices(db: Db, options: ServiceOptions = {}): Services {
  const sandbox = options.sandbox ?? createSandbox(db, null)
  const push = createPushService(db, { onError: (error) => console.error("Push notification failed", error), ...options.push })
  const hub = createRemoteSessionHub(db, { ...(options.now ? { now: options.now } : {}), notify: (memberId, intent) => push.notify(memberId, intent) })
  const handoff = createHandoffService(db, hub, {
    onError: (error) => console.error("Cloud handoff", error),
    ...(options.now ? { now: options.now } : {}),
    sandbox,
    ...(options.handoff ?? { root: null }),
  })
  const scans = createSecurityScans(db, { root: null, ...(options.now ? { now: options.now } : {}), onError: (error) => console.error("Security scan", error), ...options.scans, sandbox })
  return { hub, push, handoff, sandbox, scans }
}

export function remoteSessionErrorResponse(c: Context, error: RemoteSessionError) {
  return c.json({ error: error.code, message: error.message, retryable: error.retryable, ...error.extra }, error.status)
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new RemoteSessionError(400, "invalid_request", result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "))
}

async function body(c: Context<DenEnv>): Promise<unknown> {
  return c.req.json().catch(() => ({}))
}

function bearer(c: Context<DenEnv>) {
  const header = c.req.header("authorization")
  return header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : ""
}

function waitQuery(c: Context<DenEnv>) {
  const value = Number.parseInt(c.req.query("waitMs") ?? "0", 10)
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_WAIT_MS) : 0
}

const id = z.string().trim().min(1).max(240)
const computerId = z.string().trim().min(1).max(160)
const waitMs = z.number().int().min(0).max(MAX_WAIT_MS).default(0)
const targetSchema = z.object({
  commandId: z.string().trim().min(1).max(160).optional(),
  sessionRef: z.string().trim().min(1).max(80).optional(),
  sessionId: id.optional(),
  workspaceId: id.optional(),
  computerId: computerId.optional(),
  waitMs,
})
const readSchema = targetSchema.extend({
  requestId: z.string().trim().min(1).max(160).optional(),
  from: z.enum(["start", "end"]).default("end"),
  cursor: z.string().trim().min(1).max(160).nullable().default(null),
  limit: z.number().int().min(1).max(100).default(30),
})
const sendSchema = targetSchema.extend({
  prompt: z.string().min(1).max(100_000).refine((prompt) => prompt.trim() !== "", "Write a message"),
  messageId: z.string().regex(/^msg_[a-zA-Z0-9]+$/).max(160).nullable().default(null),
  model: remoteSessionModelSchema.nullable().default(null),
})
const stopSchema = targetSchema.extend({ messageId: z.string().trim().min(1).max(160).nullable().default(null) })
const createSchema = z.object({
  computerId,
  workspaceId: id.nullable().default(null),
  prompt: z.string().min(1).max(100_000).refine((prompt) => prompt.trim() !== "", "Write what the session should do"),
  title: z.string().trim().min(1).max(120).nullable().default(null),
  model: remoteSessionModelSchema.nullable().default(null),
  waitMs,
})
const attachSchema = z.object({ computerId, workspaceId: id, sessionId: id, waitMs })

function target(input: z.infer<typeof targetSchema>): SessionTarget {
  return { commandId: input.commandId, sessionRef: input.sessionRef, sessionId: input.sessionId, workspaceId: input.workspaceId, computerId: input.computerId }
}

export function registerRemoteSessionRunnerRoutes(app: Hono<DenEnv>, hub: RemoteSessionHub, runner: MiddlewareHandler<DenEnv>) {
  app.put("/v1/session-runners/sessions", runner, async (c) => {
    const updatedAt = hub.putSessions(c.get("runner"), parse(runnerSessionReportSchema, await body(c)))
    return c.json({ ok: true, updatedAt, sessionAccess: hub.policy() })
  })
  app.post("/v1/remote-session-commands/:id/claim", runner, (c) => c.json({ assignment: hub.claimCommand(c.get("runner"), c.req.param("id")) }))
  app.post("/v1/remote-session-commands/:id/complete", runner, async (c) =>
    c.json(hub.completeCommand(c.get("runner"), c.req.param("id"), parse(remoteSessionCommandCompleteRequestSchema, await body(c)))),
  )
  app.post("/v1/remote-session-commands/:id/session", runner, async (c) => {
    hub.reportProgress(c.get("runner"), c.req.param("id"), parse(remoteSessionCommandSessionReportSchema, await body(c)))
    return c.json({ ok: true })
  })
  app.get("/v1/remote-session-requests/pending", runner, (c) => c.json({ items: hub.pendingRequests(c.get("runner")) }))
  app.post("/v1/remote-session-requests/:id/claim", runner, (c) => c.json({ assignment: hub.claimRequest(c.get("runner"), c.req.param("id")) }))
  app.post("/v1/remote-session-requests/:id/complete", runner, async (c) =>
    c.json(hub.completeRequest(c.get("runner"), c.req.param("id"), parse(remoteSessionRequestCompleteRequestSchema, await body(c)))),
  )
}

export function registerRemoteSessionRoutes(app: Hono<DenEnv>, db: Db, { hub }: Services) {
  const log = (c: Context<DenEnv>, action: string, targetId: string, detail: Record<string, unknown>) =>
    audit(db, { actor: c.get("auth").member.email, action, target: targetId, detail, ip: clientIp(c, readSettings(db).trustedProxyHops) })

  const act = async (c: Context<DenEnv>, input: z.infer<typeof targetSchema>, call: RequestCall, detail: Record<string, unknown> = {}) => {
    const { member } = c.get("auth")
    const sent = hub.request(member, target(input), call)
    if (call.action !== "read")
      log(c, `remote_session.${call.action}`, sent.computerId, { requestId: sent.requestId, commandId: sent.commandId, sessionRef: sent.sessionRef, sessionId: sent.sessionId, ...detail })
    await hub.wait(sent.requestId, () => hub.requestSettled(sent.requestId), input.waitMs, c.req.raw.signal)
    return c.json(hub.requestView(member, sent.requestId))
  }

  app.get("/v1/sessions", (c) => c.json(hub.list(c.get("auth").member)))
  app.get("/v1/remote-sessions/computers/:computerId", (c) => c.json(hub.computer(c.get("auth").member, c.req.param("computerId"))))

  app.post("/v1/remote-sessions/create", async (c) => {
    const { member } = c.get("auth")
    const input = parse(createSchema, await body(c))
    const commandId = hub.create(member, input)
    log(c, "remote_session.create", input.computerId, { commandId, workspaceId: input.workspaceId })
    await hub.wait(commandId, () => hub.commandSettled(commandId), input.waitMs, c.req.raw.signal)
    return c.json(hub.commandView(member, commandId))
  })

  app.post("/v1/remote-sessions/attach", async (c) => {
    const { member } = c.get("auth")
    const input = parse(attachSchema, await body(c))
    const attached = hub.attach(member, input)
    if (attached.created) log(c, "remote_session.attach", input.computerId, { commandId: attached.commandId, workspaceId: input.workspaceId, sessionId: input.sessionId })
    await hub.wait(attached.commandId, () => hub.commandSettled(attached.commandId), input.waitMs, c.req.raw.signal)
    return c.json(hub.commandView(member, attached.commandId))
  })

  app.get("/v1/remote-sessions/commands/:id", async (c) => {
    const { member } = c.get("auth")
    const commandId = c.req.param("id")
    hub.commandView(member, commandId)
    await hub.wait(commandId, () => hub.commandSettled(commandId), waitQuery(c), c.req.raw.signal)
    return c.json(hub.commandView(member, commandId))
  })

  app.post("/v1/remote-sessions/read", async (c) => {
    const input = parse(readSchema, await body(c))
    if (input.requestId) {
      const { member } = c.get("auth")
      const requestId = hub.ownRequest(member, input.requestId)
      await hub.wait(requestId, () => hub.requestSettled(requestId), input.waitMs, c.req.raw.signal)
      return c.json(hub.requestView(member, requestId))
    }
    return act(c, input, { action: "read", input: { from: input.from, cursor: input.cursor, limit: input.limit } })
  })

  app.post("/v1/remote-sessions/send", async (c) => {
    const input = parse(sendSchema, await body(c))
    return act(c, input, { action: "send", input: { prompt: input.prompt, messageId: input.messageId, model: input.model } })
  })

  app.post("/v1/remote-sessions/stop", async (c) => {
    const input = parse(stopSchema, await body(c))
    return act(c, input, { action: "stop", input: { messageId: input.messageId } })
  })

  app.post("/v1/remote-sessions/answer", async (c) => {
    const raw = await body(c)
    if (isRecord(raw) && raw.decision === "always")
      throw new RemoteSessionError(400, "always_not_supported", "From a phone you can allow a request once or reject it. Allowing it always is only offered on the computer.")
    const input = parse(targetSchema, raw)
    const answer = parse(remoteSessionAnswerInputSchema, raw)
    const detail = answer.kind === "permission" ? { answer: "permission", decision: answer.decision, pendingRequestId: answer.requestId } : { answer: answer.kind, pendingRequestId: answer.requestId }
    return act(c, input, { action: "answer", input: answer }, detail)
  })

  app.get("/v1/remote-sessions/requests/:id", async (c) => {
    const { member } = c.get("auth")
    const requestId = hub.ownRequest(member, c.req.param("id"))
    await hub.wait(requestId, () => hub.requestSettled(requestId), waitQuery(c), c.req.raw.signal)
    return c.json(hub.requestView(member, requestId))
  })

  app.get("/v1/remote-sessions/tail/:sessionRef", (c) => c.json(hub.tail(c.get("auth").member, c.req.param("sessionRef"))))

  app.get("/v1/remote-sessions/stream", (c) => {
    const { member } = c.get("auth")
    const secret = bearer(c)
    const ref = c.req.query("sessionRef")?.trim() || null
    if (ref) hub.tail(member, ref)
    const valid = () => authenticate(db, secret, ["personal"])?.member.id === member.id
    return eventStream(c.req.raw.signal, {
      valid,
      start: ({ write, close }) => hub.subscribe(member, ref, { send: (message) => write(sseMessage(message.event, message.data)), valid, close }),
    })
  })

  app.get("/v1/push/devices", (c) => c.json({ devices: memberDevices(db, c.get("auth").member.id).map(deviceJson) }))
  app.post("/v1/push/devices", async (c) => {
    const device = registerDevice(db, c.get("auth"), parse(deviceInputSchema, await body(c)))
    log(c, "push.device_registered", c.get("auth").member.email, { deviceId: device.id, environment: device.environment })
    return c.json({ device: deviceJson(device) }, 201)
  })
  app.patch("/v1/push/devices/:id", async (c) => {
    const device = ownDevice(db, c.get("auth").member.id, c.req.param("id"))
    if (!device) throw new RemoteSessionError(404, "unknown_device", "There's no such device.")
    const updated = updateDevice(db, device, parse(devicePatchSchema, await body(c)))
    if (updated.enabled !== device.enabled) log(c, updated.enabled ? "push.device_enabled" : "push.device_muted", c.get("auth").member.email, { deviceId: device.id })
    return c.json({ device: deviceJson(updated) })
  })
  app.delete("/v1/push/devices/:id", (c) => {
    const device = ownDevice(db, c.get("auth").member.id, c.req.param("id"))
    if (!device) throw new RemoteSessionError(404, "unknown_device", "There's no such device.")
    removeDevice(db, device.id)
    log(c, "push.device_removed", c.get("auth").member.email, { deviceId: device.id })
    return c.body(null, 204)
  })
}
