import assert from "node:assert/strict"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { setup } from "./helpers.ts"

const PUBLIC_URL = "https://seyali-admin.internal.paraframes.org"

function desktopReady() {
  const t = setup()
  updateSettings(t.db, { sso: { issuer: "https://accounts.google.com", clientId: "id", clientSecret: "secret", publicUrl: PUBLIC_URL } })
  const dev = t.member("dev@paraframes.org")
  const cookie = `seyali_session=${issueKey(t.db, { memberId: dev.record.id, kind: "session", name: "console" }).secret}`
  const get = (path: string, headers: Record<string, string> = {}) => t.app.request(path, { headers })
  const den = (path: string, token: string, init: { method?: string; body?: unknown } = {}) =>
    t.app.request(`/api/den${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-openwork-org-id": "org_seyali" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  const exchange = (grant: string) =>
    t.app.request("/api/den/v1/auth/desktop-handoff/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant }) })
  const grant = async () => {
    const page = await (await get("/desktop/sign-in", { cookie })).text()
    const link = page.match(/href="(openwork:\/\/den-auth\?[^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? ""
    return { link, grant: new URL(link).searchParams.get("grant") ?? "" }
  }
  return { t, dev, cookie, get, den, exchange, grant }
}

test("the desktop app discovers the API next to the console, without redirects", async () => {
  const { get } = desktopReady()
  const config = await get("/api/runtime-config")
  assert.equal(config.status, 200)
  assert.deepEqual(await config.json(), { denApiUrl: "/api/den" })
})

test("a browser sign-in hands the desktop app a one-time code that becomes its own Seyali key", async () => {
  const { t, get, den, exchange, grant } = desktopReady()

  const entry = await get("/?mode=sign-in&desktopAuth=1&desktopScheme=openwork")
  assert.equal(entry.status, 302)
  assert.equal(entry.headers.get("location"), "/desktop/sign-in?desktopScheme=openwork")
  const anonymous = await get("/desktop/sign-in")
  assert.equal(anonymous.status, 302)
  assert.match(anonymous.headers.get("location") ?? "", /^\/auth\/login\?return_to=/)

  const handoff = await grant()
  assert.equal(new URL(handoff.link).searchParams.get("denBaseUrl"), PUBLIC_URL)
  const exchanged = await exchange(handoff.grant)
  assert.equal(exchanged.status, 200)
  const session = (await exchanged.json()) as { token: string; user: { email: string }; organization: { id: string; name: string } }
  assert.equal(session.user.email, "dev@paraframes.org")
  assert.deepEqual(session.organization, { id: "org_seyali", slug: "paraframes", name: "ParaFrames" })
  assert.match(session.token, /^sey_/)
  assert.equal((await exchange(handoff.grant)).status, 400, "a code works once")

  const me = (await (await den("/v1/me", session.token)).json()) as { user: { email: string }; session: { activeOrganizationId: string } }
  assert.equal(me.user.email, "dev@paraframes.org")
  assert.equal(me.session.activeOrganizationId, "org_seyali")
  const orgs = (await (await den("/v1/me/orgs", session.token)).json()) as { activeOrgId: string; orgs: { id: string; role: string }[] }
  assert.deepEqual([orgs.activeOrgId, orgs.orgs[0]?.role], ["org_seyali", "member"])
  assert.equal((await t.guard(session.token, "/models")).status, 200, "the desktop key works with Seyali Guard")
})

test("the desktop app receives one organization provider, pointed at Guard, with only the models the person may use", async () => {
  const { t, den, exchange, grant } = desktopReady()
  await t.admin("PUT", "/policies/models", { premium: ["gpt-*"], defaultModel: "qwen-coder" })
  const { token } = (await (await exchange((await grant()).grant)).json()) as { token: string }

  const listed = (await (await den("/v1/llm-providers", token)).json()) as {
    llmProviders: { id: string; providerId: string; providerConfig: { npm: string; env: string[]; options: { baseURL: string } }; models: { id: string; config: { tool_call: boolean } }[]; pinnedModelIds: string[] }[]
  }
  assert.equal(listed.llmProviders.length, 1)
  const [provider] = listed.llmProviders
  assert.equal(provider?.id, "lpr_seyali")
  assert.deepEqual(provider?.providerConfig, { npm: "@ai-sdk/openai-compatible", env: ["SEYALI_API_KEY"], options: { baseURL: `${PUBLIC_URL}/v1` } })
  assert.deepEqual(provider?.models.map((model) => model.id), ["qwen-coder", "claude-opus"], "premium models are left out for a standard seat")
  assert.ok(provider?.models.every((model) => model.config.tool_call))
  assert.deepEqual(provider?.pinnedModelIds, ["qwen-coder"])

  const connected = (await (await den("/v1/llm-providers/lpr_seyali/connect", token)).json()) as { llmProvider: { id: string; apiKey: string } }
  assert.equal(connected.llmProvider.apiKey, token, "the engine calls Guard with the person's own key")
  const resources = (await (await den("/v1/resources", token)).json()) as { resources: { llmProviders: Record<string, string> } }
  assert.ok(resources.resources.llmProviders.lpr_seyali)
  assert.equal((await den("/v1/inference-providers?scope=usable", token)).status, 404, "Den gateway providers are not offered")
})

test("signing out and signing out everywhere end the desktop session", async () => {
  const { t, dev, den, exchange, grant } = desktopReady()
  const first = ((await (await exchange((await grant()).grant)).json()) as { token: string }).token
  assert.equal((await den("/api/auth/sign-out", first, { method: "POST" })).status, 200)
  const signedOut = await den("/v1/me", first)
  assert.equal(signedOut.status, 401)
  assert.equal(((await signedOut.json()) as { error: string }).error, "invalid_token")

  const second = ((await (await exchange((await grant()).grant)).json()) as { token: string }).token
  const unused = await grant()
  await new Promise((resolve) => setTimeout(resolve, 2))
  await t.admin("POST", `/members/${dev.record.id}/sign-out`)
  assert.equal((await den("/v1/me", second)).status, 401)
  assert.equal((await exchange(unused.grant)).status, 400, "a code issued before signing out everywhere is refused")
})

test("a suspended person cannot redeem a sign-in code", async () => {
  const { t, dev, exchange, grant } = desktopReady()
  const pending = await grant()
  await t.admin("PATCH", `/members/${dev.record.id}`, { status: "suspended" })
  assert.equal((await exchange(pending.grant)).status, 403)
})

test("an old sign-in code is refused", async () => {
  const { t, exchange, grant } = desktopReady()
  const { grant: code } = await grant()
  t.db.prepare("UPDATE desktop_grants SET expires_at = 0").run()
  assert.equal((await exchange(code)).status, 400)
})

test("the desktop engine gets the same agent rules as the CLI, locked, and the organization's default model", async () => {
  const { t, den, exchange, grant } = desktopReady()
  await t.admin("PUT", "/policies/agent", { shell: { default: "ask", rules: [{ pattern: "git *", effect: "allow" }] }, files: { deny: ["*.env*"] } })
  await t.admin("PUT", "/policies/models", { defaultModel: "qwen-coder" })
  const { token } = (await (await exchange((await grant()).grant)).json()) as { token: string }
  const config = (await (await den("/v1/me/desktop-config", token)).json()) as {
    managedOpencodeConfig: { name: string; hash: string; locked: boolean; config: { policies: { action: string; resource: string; effect: string }[] } }
    defaultModel: { providerID: string; modelID: string }
  }
  const cli = (await (await t.app.request("/seyali/v1/policy", { headers: { authorization: `Bearer ${token}` } })).json()) as { policies: unknown[] }
  assert.deepEqual(config.managedOpencodeConfig.config.policies, [...cli.policies, { action: "mcp.use", resource: "openwork-cloud", effect: "allow" }, { action: "mcp.use", resource: "openwork-direct-*", effect: "allow" }], "the CLI's rules, plus the organization library and connectors")
  assert.ok(config.managedOpencodeConfig.config.policies.some((rule) => rule.action === "tool.use" && rule.resource === "read:*.env*" && rule.effect === "deny"))
  assert.equal(config.managedOpencodeConfig.locked, true)
  assert.match(config.managedOpencodeConfig.hash, /^[a-f0-9]{64}$/)
  assert.deepEqual([config.defaultModel.providerID, config.defaultModel.modelID], ["lpr_seyali", "qwen-coder"])
})
