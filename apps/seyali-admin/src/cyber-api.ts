import type { Context } from "hono"
import { Hono } from "hono"
import { z, ZodError } from "zod"
import {
  allGrants,
  applicantJson,
  approveApplication,
  CHECKLIST,
  checkDomain,
  CyberError,
  grantJson,
  listApplications,
  memberView,
  pendingCount,
  rejectApplication,
  renewGrant,
  requestInfo,
  resubmitApplication,
  reviewerApplication,
  reviewerJson,
  revokeApplication,
  revokeGrant,
  setChecklist,
  STATUSES,
  submitApplication,
  systemResolver,
  type TxtResolver,
} from "./cyber-access.ts"
import type { Db } from "./db.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { permissionsOf, type Authenticated } from "./identity.ts"
import { planRules } from "./plans.ts"
import { readSettings } from "./settings.ts"
import { tenantOf } from "./tenant.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated } }

function failure(error: Error, c: Context<Env>) {
  if (error instanceof ZodError) return c.json({ error: "invalid", issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, 400)
  if (error instanceof CyberError) return c.json({ error: error.message }, error.status)
  if (error instanceof SyntaxError) return c.json({ error: "The request body is not JSON" }, 400)
  throw error
}

const actor = (db: Db, c: Context<Env>) => ({ member: c.get("auth").member, ip: clientIp(c, readSettings(db).trustedProxyHops) })
const body = async (c: Context<Env>): Promise<unknown> => c.req.json()

export function vettedAccessRoutes(db: Db, resolver: TxtResolver = systemResolver) {
  const app = new Hono<Env>()
  app.onError(failure)
  app.get("/", (c) => c.json(memberView(db, c.get("auth").member)))
  app.post("/applications", async (c, next) => {
    const tenant = tenantOf(db)
    if (tenant && tenant.kind !== "internal" && !planRules(tenant.plan()).vettedAccess)
      return c.json({ error: `Vetted access is part of the Team and Enterprise plans. Your organization is on ${planRules(tenant.plan()).label}.` }, 403)
    await next()
  })
  app.post("/applications", async (c) => c.json({ application: applicantJson(db, submitApplication(db, actor(db, c), await body(c))) }, 201))
  app.put("/applications/:id", async (c) => c.json({ application: applicantJson(db, resubmitApplication(db, actor(db, c), c.req.param("id"), await body(c))) }))
  app.post("/applications/:id/verify-domain", async (c) => c.json(await checkDomain(db, actor(db, c), c.req.param("id"), resolver, false)))
  app.post("/grants/:id/renew", async (c) => {
    const grant = renewGrant(db, actor(db, c), c.req.param("id"), await body(c))
    return c.json({ grant: grant ? grantJson(db, grant, readSettings(db), false) : null })
  })
  return app
}

const Status = z.enum(STATUSES)
const ChecklistInput = z.object({ item: z.enum(CHECKLIST), checked: z.boolean() })

export function cyberReviewRoutes(db: Db, resolver: TxtResolver = systemResolver, reviewers: Db = db) {
  const app = new Hono<Env>()
  app.onError(failure)
  app.use("*", async (c, next) => {
    if (!permissionsOf(reviewers, c.get("auth").member).has("cyber.review")) return c.json({ error: "You need the cyber.review permission. An owner grants it with the Cyber reviewer role." }, 403)
    await next()
  })
  app.get("/summary", (c) => c.json({ pending: pendingCount(db) }))
  app.get("/applications", (c) => {
    const status = c.req.query("status")
    return c.json({ applications: listApplications(db, status ? Status.parse(status) : undefined).map((application) => reviewerJson(db, application, false)) })
  })
  app.get("/applications/:id", (c) => c.json({ application: reviewerApplication(db, c.req.param("id")) }))
  app.post("/applications/:id/verify-domain", async (c) => c.json(await checkDomain(db, actor(db, c), c.req.param("id"), resolver, true)))
  app.put("/applications/:id/checklist", async (c) => {
    const input = ChecklistInput.parse(await body(c))
    setChecklist(db, actor(db, c), c.req.param("id"), input.item, input.checked)
    return c.json({ application: reviewerApplication(db, c.req.param("id")) })
  })
  const decide = (path: string, work: typeof approveApplication) =>
    app.post(`/applications/:id/${path}`, async (c) => {
      work(db, actor(db, c), c.req.param("id"), await body(c))
      return c.json({ application: reviewerApplication(db, c.req.param("id")) })
    })
  decide("approve", approveApplication)
  decide("reject", rejectApplication)
  decide("request-info", requestInfo)
  decide("revoke", revokeApplication)
  app.get("/grants", (c) => {
    const settings = readSettings(db)
    return c.json({ grants: allGrants(db).map((grant) => grantJson(db, grant, settings, true)) })
  })
  app.post("/grants/:id/revoke", async (c) => {
    const grant = revokeGrant(db, actor(db, c), c.req.param("id"), await body(c))
    return c.json({ grant: grant ? grantJson(db, grant, readSettings(db), true) : null })
  })
  return app
}
