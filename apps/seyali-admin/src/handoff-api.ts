import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { Readable } from "node:stream"
import type { Context, Hono, MiddlewareHandler } from "hono"
import { z } from "zod"
import type { DenEnv } from "./den.ts"
import { Acknowledgement, BeginCheckpoint, DiscardRequest, HandoffError, LeaveRequest, RETURN_WAIT_MAX_MS, StatusReport, type HandoffService } from "./handoff.ts"

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new HandoffError(400, "invalid_request", result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ").slice(0, 2_000))
}

async function json(c: Context<DenEnv>): Promise<unknown> {
  return c.req.json().catch(() => ({}))
}

function declaredLength(c: Context<DenEnv>) {
  const header = c.req.header("content-length")
  if (header === undefined) return null
  const value = Number(header)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function handoffErrorResponse(c: Context, error: HandoffError) {
  return c.json({ error: error.code, message: error.message, ...error.extra }, error.status)
}

export function registerHandoffRunnerRoutes(app: Hono<DenEnv>, handoff: HandoffService, runner: MiddlewareHandler<DenEnv>) {
  app.get("/v1/handoff/settings", runner, (c) => c.json(handoff.settings(c.get("runner"))))
  app.put("/v1/handoff/settings", runner, async (c) => c.json(await handoff.setComputer(c.get("runner"), parse(z.object({ enabled: z.boolean() }), await json(c)).enabled)))
  app.put("/v1/handoff/status", runner, async (c) => c.json(handoff.status(c.get("runner"), parse(StatusReport, await json(c)))))
  app.post("/v1/handoff/leave", runner, async (c) => c.json(handoff.leave(c.get("runner"), parse(LeaveRequest, await json(c)))))
  app.post("/v1/handoff/checkpoints", runner, async (c) => c.json(handoff.begin(c.get("runner"), parse(BeginCheckpoint, await json(c))), 201))
  app.post("/v1/handoff/checkpoints/:id/commit", runner, async (c) => c.json(await handoff.commit(c.get("runner"), c.req.param("id"))))
  app.put("/v1/handoff/blobs/:sha256", runner, async (c) => {
    const body = c.req.raw.body
    const stored = await handoff.upload(c.get("runner"), c.req.param("sha256"), body ? Readable.fromWeb(body) : null, declaredLength(c))
    return c.json(stored, stored.created ? 201 : 200)
  })
  app.get("/v1/handoff/blobs/:sha256", runner, async (c) => {
    const file = handoff.blob(c.get("runner"), c.req.param("sha256"))
    const info = await stat(file).catch(() => null)
    if (!info) throw new HandoffError(404, "unknown_blob", "There's no such blob in this computer's return packages.")
    return c.body(Readable.toWeb(createReadStream(file)), 200, { "content-type": "application/octet-stream", "content-length": String(info.size), "cache-control": "no-store" })
  })
  app.get("/v1/handoff/sessions", runner, (c) => c.json(handoff.list(c.get("runner"))))
  app.get("/v1/handoff/returns", runner, async (c) => {
    const value = Number.parseInt(c.req.query("waitMs") ?? "0", 10)
    const waitMs = Number.isFinite(value) && value > 0 ? Math.min(value, RETURN_WAIT_MAX_MS) : 0
    return c.json(await handoff.returns(c.get("runner"), waitMs, c.req.raw.signal))
  })
  app.get("/v1/handoff/sessions/:id/return", runner, (c) => c.json(handoff.returnPackage(c.get("runner"), c.req.param("id"))))
  app.post("/v1/handoff/sessions/:id/ack", runner, async (c) => c.json(await handoff.acknowledge(c.get("runner"), c.req.param("id"), parse(Acknowledgement, await json(c)))))
  app.post("/v1/handoff/discard", runner, async (c) => c.json(await handoff.discard(c.get("runner"), parse(DiscardRequest, await json(c)))))
}
