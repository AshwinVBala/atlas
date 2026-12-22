import type { Context } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z } from "zod"
import { ARTIFACT_CSP } from "./artifact-compiler.ts"
import { handleAppServer, RpcError, toolError } from "./artifact-server.ts"
import { ArtifactError, canOpen, currentRevision, getArtifact } from "./artifacts.ts"
import type { Db } from "./db.ts"
import { clientIp, type NodeBindings } from "./http.ts"
import { authenticate, getMember, type Member } from "./identity.ts"
import { record } from "./json.ts"
import { SESSION_COOKIE } from "./sso.ts"
import { ipAllowed, readSettings } from "./settings.ts"

type WebEnv = { Bindings: NodeBindings }

const BrowserCall = z.object({ method: z.enum(["tools/list", "tools/call"]), params: z.record(z.string(), z.unknown()).default({}) })

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function notice(title: string, message: string, link?: { href: string; label: string }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/ui/app.css">
</head>
<body>
<main class="signin">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${link ? `<p><a class="button primary" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : ""}
</main>
</body>
</html>`
}

function shell(appId: string, title: string, owner: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/ui/app.css">
</head>
<body class="artifact-page">
<header class="artifact-bar"><strong>${escapeHtml(title)}</strong><span class="muted">Artifact by ${escapeHtml(owner)}</span></header>
<p id="artifact-status" class="muted" role="status"></p>
<iframe id="artifact" class="artifact-frame" title="${escapeHtml(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" src="/artifacts/${escapeHtml(appId)}/frame" data-app="${escapeHtml(appId)}"></iframe>
<script src="/ui/artifact-host.js"></script>
</body>
</html>`
}

export function artifactWebRoutes(db: Db, fetcher: typeof fetch = fetch) {
  const app = new Hono<WebEnv>()

  const visitor = (c: Context<WebEnv>): Member | Response => {
    const settings = readSettings(db)
    const ip = clientIp(c, settings.trustedProxyHops)
    if (!ipAllowed(ip, settings.ipAllowlist)) return c.text(`Requests from ${ip} are not allowed by your organization`, 403)
    const cookie = getCookie(c, SESSION_COOKIE)
    const session = cookie ? authenticate(db, cookie, ["session"]) : undefined
    if (!session) return c.redirect(`/auth/login?return_to=${encodeURIComponent(`/artifacts/${c.req.param("id") ?? ""}`)}`)
    return session.member
  }

  const opened = (c: Context<WebEnv>, member: Member) => {
    const artifact = getArtifact(db, c.req.param("id") ?? "")
    return artifact && canOpen(db, member, artifact) ? artifact : undefined
  }

  app.get("/artifacts/:id", (c) => {
    c.header("cache-control", "no-store")
    const member = visitor(c)
    if (member instanceof Response) return member
    const artifact = opened(c, member)
    if (!artifact)
      return c.html(notice("You can't open this artifact", "It doesn't exist, or it hasn't been shared with you. Ask its owner to share it with you in Seyali Agent."), 403)
    const owner = getMember(db, artifact.owner_member_id)
    return c.html(shell(artifact.id, currentRevision(db, artifact).title, owner?.name || owner?.email || "a former member"))
  })

  app.get("/artifacts/:id/frame", (c) => {
    c.header("cache-control", "no-store")
    const member = visitor(c)
    if (member instanceof Response) return c.text("Sign in to open this artifact", 401)
    const artifact = opened(c, member)
    if (!artifact) return c.text("No such artifact", 404)
    c.header("content-security-policy", `sandbox allow-scripts; ${ARTIFACT_CSP}; frame-ancestors 'self'`)
    c.header("x-frame-options", "SAMEORIGIN")
    return c.html(currentRevision(db, artifact).html)
  })

  app.post("/artifacts/:id/rpc", async (c) => {
    c.header("cache-control", "no-store")
    if (c.req.header("x-seyali-csrf") !== "1") return c.json({ error: "csrf", message: "Missing x-seyali-csrf header" }, 403)
    const member = visitor(c)
    if (member instanceof Response) return c.json({ error: "unauthenticated", message: "Sign in to open this artifact" }, 401)
    const artifact = opened(c, member)
    if (!artifact) return c.json({ error: "mcp_app_not_found", message: "No such artifact, or it is not shared with you" }, 404)
    const call = BrowserCall.safeParse(await c.req.json().catch(() => null))
    if (!call.success) return c.json({ error: "invalid_request", message: "Send a method and params" }, 400)
    try {
      return c.json({ result: await handleAppServer(db, member, artifact.id, call.data.method, record(call.data.params), fetcher) })
    } catch (failure) {
      if (failure instanceof RpcError || failure instanceof ArtifactError) return c.json({ result: toolError(failure.message) })
      throw failure
    }
  })

  return app
}
