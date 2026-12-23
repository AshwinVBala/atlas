import { Hono } from "hono"
import { recordCodingEvent } from "./analytics.ts"
import type { Db } from "./db.ts"
import { memberEnginePolicy } from "./engine-policy.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { vettedAccessRoutes } from "./cyber-api.ts"
import { systemResolver, type TxtResolver } from "./cyber-access.ts"
import { authenticate, type Authenticated } from "./identity.ts"
import { sha256, skillsFor, type IndexedSkill } from "./library.ts"
import { ipAllowed, readSettings } from "./settings.ts"

type Env = { Bindings: NodeBindings; Variables: { auth: Authenticated } }

function skillFolders(skills: readonly IndexedSkill[]) {
  const folders = new Map<string, IndexedSkill>()
  for (const skill of skills) {
    const label = folders.has(skill.name) ? `${skill.name}-${skill.pluginId.replace(/^plg_/, "").slice(0, 8).toLowerCase()}` : skill.name
    folders.set(label, skill)
  }
  return folders
}

export function memberRoutes(db: Db, resolver: TxtResolver = systemResolver) {
  const app = new Hono<Env>()
  app.use("*", async (c, next) => {
    const header = c.req.header("authorization")
    const secret = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined
    const auth = secret ? authenticate(db, secret, ["personal", "session"]) : undefined
    if (!auth) return c.json({ error: "Sign in again: this Seyali key is missing, expired, or revoked" }, 401)
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.json({ error: `Requests from ${ip} are not allowed by your organization` }, 403)
    c.set("auth", auth)
    await next()
  })
  app.get("/whoami", (c) => {
    const { member } = c.get("auth")
    return c.json({ id: member.id, email: member.email, name: member.name, seatTier: member.seat_tier })
  })
  app.get("/policy", (c) => c.json(memberEnginePolicy(db, c.get("auth").member)))
  app.get("/skills/index.json", (c) => {
    const folders = skillFolders(skillsFor(db, c.get("auth").member))
    return c.json({
      skills: [...folders].map(([name, skill]) => ({
        name,
        version: sha256(JSON.stringify([skill.text, skill.files.map((file) => [file.path, sha256(file.content)])])),
        files: ["SKILL.md", ...skill.files.map((file) => file.path)],
      })),
    })
  })
  app.get("/skills/:folder/*", (c) => {
    const skill = skillFolders(skillsFor(db, c.get("auth").member)).get(c.req.param("folder"))
    const prefix = `/skills/${c.req.param("folder")}/`
    const at = c.req.path.indexOf(prefix)
    let file = ""
    try {
      file = at === -1 ? "" : decodeURIComponent(c.req.path.slice(at + prefix.length))
    } catch {
      file = ""
    }
    if (!skill) return c.json({ error: "No such skill" }, 404)
    if (file === "SKILL.md") return c.body(skill.text, 200, { "content-type": "text/markdown; charset=utf-8" })
    const found = skill.files.find((entry) => entry.path === file)
    return found ? c.body(found.content, 200, { "content-type": "text/plain; charset=utf-8" }) : c.json({ error: "No such file" }, 404)
  })
  app.route("/vetted-access", vettedAccessRoutes(db, resolver))
  app.post("/coding-events", async (c) => {
    recordCodingEvent(db, c.get("auth").member, await c.req.json())
    return c.body(null, 204)
  })
  return app
}
