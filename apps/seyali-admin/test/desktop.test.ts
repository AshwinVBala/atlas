import assert from "node:assert/strict"
import { test } from "node:test"
import { issueKey } from "../src/identity.ts"
import { updateSettings } from "../src/settings.ts"
import { z } from "zod"
import { automationModelOptions } from "@openwork/types/automation-models"
import { normalizeDesktopConfig } from "@openwork/types/den/desktop-policies"
import { buildManagedProviderConfig } from "@openwork/types/managed-provider-config"
import { activationStateSchema } from "@openwork/types/den/activation"
import { chat, clientSchema, setup } from "./helpers.ts"

const PUBLIC_URL = "https://seyali-admin.internal.paraframes.org"
const MODEL_INVENTORY = new URL("../../app/src/react-app/domains/session/surface/model-removal-inventory.ts", import.meta.url).href

const UsageStatus = z.object({
  organizationId: z.string(),
  memberId: z.string(),
  state: z.string(),
  coverage: z.object({ unpricedRequests: z.number() }),
  buckets: z.array(z.object({ timeframe: z.string(), policyName: z.string(), allowanceMicroUsd: z.number(), usedMicroUsd: z.number(), hardLimit: z.boolean(), resetAt: z.string() })),
})
const MemberUsage = z.object({
  usage: z.object({
    requestCount: z.number(),
    totalTokens: z.number(),
    totalCostMicroUsd: z.number(),
    unpricedRequests: z.number().nullable(),
    series: z.array(z.object({ id: z.string() })),
    daily: z.array(z.object({ costValues: z.record(z.string(), z.number().nullable()) })),
  }),
  tokenMix: z.array(z.object({ seriesId: z.string(), measuredRequests: z.number(), uncachedInputTokens: z.number(), outputTokens: z.number(), cacheReadTokens: z.number(), cacheWriteTokens: z.number() })),
  models: z.array(z.object({ id: z.string(), providerId: z.string(), price: z.object({ input: z.number() }).nullable() })),
})
const ProviderList = z.object({
  llmProviders: z.array(
    z.object({
      id: z.string(),
      providerId: z.string(),
      name: z.string(),
      source: z.enum(["models_dev", "custom", "openwork"]),
      hasApiKey: z.literal(true),
      credentialMode: z.literal("per_member"),
      hasMyCredential: z.literal(true),
      providerConfig: z.object({ npm: z.string(), env: z.array(z.string()), options: z.object({ baseURL: z.string() }) }),
      models: z.array(z.object({ id: z.string(), name: z.string(), config: z.object({ id: z.string(), name: z.string(), tool_call: z.boolean() }) })),
      pinnedModelIds: z.array(z.string()),
    }),
  ),
})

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

test("the native Mac app gets its own callback scheme, kept through single sign-on, and unknown schemes fall back to openwork", async () => {
  const { t, get, cookie, exchange } = desktopReady()
  const returnTo = "/desktop/sign-in?desktopScheme=seyali-agent"
  const anonymous = await get(returnTo)
  assert.equal(anonymous.status, 302)
  assert.equal(anonymous.headers.get("location"), `/auth/login?return_to=${encodeURIComponent(returnTo)}`)
  const plain = await get("/desktop/sign-in?desktopScheme=javascript")
  assert.equal(plain.headers.get("location"), `/auth/login?return_to=${encodeURIComponent("/desktop/sign-in")}`)

  t.network.handlers.push((url) =>
    url === "https://accounts.google.com/.well-known/openid-configuration"
      ? Response.json({ issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth2.googleapis.com/token", jwks_uri: "https://www.googleapis.com/oauth2/v3/certs" })
      : undefined,
  )
  const login = await t.app.request(anonymous.headers.get("location") ?? "", {}, { incoming: { socket: { remoteAddress: "10.0.0.1" } } })
  assert.equal(login.status, 302)
  const state = new URL(login.headers.get("location") ?? "").searchParams.get("state")
  const attempt = z.object({ return_to: z.string() }).parse(t.db.prepare("SELECT return_to FROM sign_in_attempts WHERE state = ?").get(state))
  assert.equal(attempt.return_to, returnTo, "the scheme survives the identity provider round trip")

  const link = (page: string) => page.match(/href="([a-z-]+:\/\/den-auth\?[^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? ""
  const native = link(await (await get(returnTo, { cookie })).text())
  assert.match(native, /^seyali-agent:\/\/den-auth\?/)
  const handoff = new URL(native)
  assert.equal(handoff.searchParams.get("denBaseUrl"), PUBLIC_URL)
  assert.equal((await exchange(handoff.searchParams.get("grant") ?? "")).status, 200, "the code works the same for the native app")
  assert.match(link(await (await get("/desktop/sign-in?desktopScheme=javascript", { cookie })).text()), /^openwork:\/\/den-auth\?/)
  assert.match(link(await (await get("/desktop/sign-in", { cookie })).text()), /^openwork:\/\/den-auth\?/)
})

test("the iPhone app signs in through its own callback scheme and gets a personal key that reaches its sessions", async () => {
  const { t, get, cookie, den, exchange } = desktopReady()
  const returnTo = "/desktop/sign-in?desktopScheme=seyali-mobile"
  const anonymous = await get(returnTo)
  assert.equal(anonymous.headers.get("location"), `/auth/login?return_to=${encodeURIComponent(returnTo)}`, "the scheme survives the sign-in redirect")

  const page = await (await get(returnTo, { cookie })).text()
  const link = page.match(/href="([a-z-]+:\/\/den-auth\?[^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? ""
  assert.match(link, /^seyali-mobile:\/\/den-auth\?/)
  const handoff = new URL(link)
  assert.equal(handoff.searchParams.get("denBaseUrl"), PUBLIC_URL)
  const grant = handoff.searchParams.get("grant") ?? ""
  assert.ok(page.includes(grant), "the page shows the code to paste when the app cannot be opened")

  const exchanged = await exchange(grant)
  assert.equal(exchanged.status, 200)
  const { token } = z.object({ token: z.string() }).parse(await exchanged.json())
  assert.match(token, /^sey_/)
  const sessions = await den("/v1/sessions", token)
  assert.equal(sessions.status, 200)
  assert.deepEqual(z.object({ computers: z.array(z.unknown()), sessions: z.array(z.unknown()) }).parse(await sessions.json()), { computers: [], sessions: [] })
  const device = await den("/v1/push/devices", token, { method: "POST", body: { token: "ab".repeat(32), environment: "sandbox", name: "iPhone" } })
  assert.equal(device.status, 201)
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM push_devices").get()?.n, 1)
})

test("the desktop app receives one organization provider, pointed at Guard, with only the models the person may use", async () => {
  const { t, den, exchange, grant } = desktopReady()
  await t.admin("PUT", "/policies/models", { premium: ["gpt-*"], defaultModel: "qwen-coder" })
  const { token } = (await (await exchange((await grant()).grant)).json()) as { token: string }

  const listedPayload: unknown = await (await den("/v1/llm-providers", token)).json()
  const listed = ProviderList.parse(listedPayload)
  assert.equal(listed.llmProviders.length, 1)
  const [provider] = listed.llmProviders
  assert.ok(provider)
  assert.equal(provider.id, "lpr_seyali")
  assert.deepEqual(provider.providerConfig, { npm: "@ai-sdk/openai-compatible", env: ["SEYALI_API_KEY"], options: { baseURL: `${PUBLIC_URL}/v1` } })
  assert.deepEqual(provider.models.map((model) => model.id), ["qwen-coder", "claude-opus"], "premium models are left out for a standard seat")
  assert.ok(provider.models.every((model) => model.config.tool_call))
  assert.deepEqual(provider.pinnedModelIds, ["qwen-coder"])

  const connected = (await (await den("/v1/llm-providers/lpr_seyali/connect", token)).json()) as { llmProvider: { id: string; apiKey: string } }
  assert.equal(connected.llmProvider.apiKey, token, "the engine calls Guard with the person's own key")
  const resources = (await (await den("/v1/resources", token)).json()) as { resources: { llmProviders: Record<string, string> } }
  assert.ok(resources.resources.llmProviders.lpr_seyali)
  const gateway = await den("/v1/inference-providers?scope=usable", token)
  assert.equal(gateway.status, 200)
  const gatewayPayload: unknown = await gateway.json()
  assert.deepEqual(gatewayPayload, { inferenceProviders: [] }, "Den gateway providers are not offered, and the list says so")

  const { parseModelRemovalInventory } = await import(MODEL_INVENTORY)
  const inventory: unknown = parseModelRemovalInventory(listedPayload, gatewayPayload)
  assert.deepEqual(inventory, {
    models: [{ providerID: "lpr_seyali", modelID: "qwen-coder", title: "qwen-coder" }, { providerID: "lpr_seyali", modelID: "claude-opus", title: "claude-opus" }],
    lockedModels: [],
  }, "the app's own inventory parser keeps the provider and its models")

  const automationModels = automationModelOptions(listed.llmProviders, { includeFreeStarter: false })
  assert.deepEqual(automationModels.map((model) => [model.providerId, model.modelId, model.accessKind]), [
    ["lpr_seyali", "claude-opus", "authorized_custom"],
    ["lpr_seyali", "qwen-coder", "authorized_custom"],
  ], "the automation form offers the organization's models")

  const engine = buildManagedProviderConfig(provider)
  assert.deepEqual([engine.npm, engine.env, engine.options], ["@ai-sdk/openai-compatible", ["SEYALI_API_KEY"], { baseURL: `${PUBLIC_URL}/v1` }])
  assert.deepEqual(Object.keys(engine.models ?? {}), ["claude-opus", "qwen-coder"])

  const config = normalizeDesktopConfig(await (await den("/v1/me/desktop-config", token)).json())
  assert.deepEqual(config.defaultModel, { providerID: provider.id, modelID: "qwen-coder", source: "organization" }, "the default model names the provider the app lists")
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

test("the desktop app's switches turn on the pages the console serves, and its background checks get answers", async () => {
  const { t, den, exchange, grant } = desktopReady()
  const { token } = (await (await exchange((await grant()).grant)).json()) as { token: string }

  const deployment = await t.app.request("/api/den/v1/features")
  assert.equal(deployment.status, 200, "the signed-out app reads deployment features without a key")
  assert.equal(z.object({ features: z.record(z.string(), z.boolean()) }).parse(await deployment.json()).features.artifactWindows, true)

  const config = normalizeDesktopConfig(await (await den("/v1/me/desktop-config", token)).json())
  assert.deepEqual([config.dashboardEnabled, config.automationsEnabled, config.desktopAutomationsEnabled, config.connectEnabled], [true, true, true, true])

  const org = z.object({ features: z.record(z.string(), z.boolean()), deploymentCapabilities: z.object({ deployment: z.string() }) }).parse(await (await den("/v1/org?view=settings", token)).json())
  assert.equal(org.deploymentCapabilities.deployment, "self_hosted", "cloud-only tool approvals stay off")
  assert.equal(org.features.automationSimpleReview, true)
  assert.equal(org.features.organizationSetting, undefined, "organization settings live in the console, not the app")

  const parseShare = await clientSchema("@openwork/types/den/device-provider-share", "deviceShareOptionsSchema")
  const share = parseShare(await (await den("/v1/inference-providers/device-share-options?providerIds=anthropic,openai", token)).json())
  assert.deepEqual(share, {
    canShare: false,
    blocker: "gateway_unavailable",
    managerName: null,
    verificationRequired: false,
    providers: [{ providerId: "anthropic", name: "anthropic", status: "unsupported" }, { providerId: "openai", name: "openai", status: "unsupported" }],
  }, "a provider on this computer cannot be shared through a gateway the console does not run")

  const activation = activationStateSchema.parse(await (await den("/v1/me/activation", token)).json())
  assert.deepEqual(activation, { steps: [], dismissed: true }, "the OpenWork onboarding checklist stays hidden")
  const recorded = await den("/v1/me/activation/events", token, { method: "POST", body: { step: "first_response" } })
  assert.deepEqual(activationStateSchema.parse(await recorded.json()), { steps: [], dismissed: true })
})

test("Settings › Usage shows the person's own spend and the budget that binds them", async () => {
  const { t, dev, den, exchange, grant } = desktopReady()
  const other = t.member("other@paraframes.org")
  await t.admin("PUT", "/policies/models", { premium: ["gpt-*"] })
  await t.admin("PATCH", "/settings", { modelPrices: { "qwen-coder": { input: 1, output: 2 } } })
  await t.admin("POST", "/budgets", { scopeType: "member", scopeId: dev.record.id, period: "month", limitUsd: 1, mode: "hard" })
  await t.admin("POST", "/budgets", { scopeType: "org", period: "month", limitUsd: 100, mode: "hard" })
  await t.admin("POST", "/budgets", { scopeType: "org", period: "day", limitUsd: 0.001, mode: "soft" })
  const { token } = (await (await exchange((await grant()).grant)).json()) as { token: string }
  for (const model of ["qwen-coder", "qwen-coder", "claude-opus"]) assert.equal((await t.guard(token, "/chat/completions", chat(model))).status, 200)
  assert.equal((await t.guard(other.key, "/chat/completions", chat("qwen-coder"))).status, 200)

  const parseStatus = await clientSchema("@openwork/types/den/gateway-usage-limits", "gatewayUsageStatusSchema")
  const status = UsageStatus.parse(parseStatus(await (await den("/v1/gateway/usage-limits/me", token)).json()))
  assert.equal(status.organizationId, "org_seyali", "the app refuses usage for another organization")
  assert.equal(status.memberId, dev.record.id)
  assert.equal(status.state, "over_limit", "a used-up soft budget warns without blocking")
  assert.deepEqual(status.buckets.map((bucket) => [bucket.timeframe, bucket.policyName, bucket.allowanceMicroUsd, bucket.usedMicroUsd, bucket.hardLimit]), [
    ["day", "Daily organization's budget", 1_000, 6_000, false],
    ["month", "Monthly personal budget", 1_000_000, 4_000, true],
  ], "each period shows the budget closest to running out; the organization's spend counts for its budgets")
  assert.ok(status.buckets.every((bucket) => Date.parse(bucket.resetAt) > Date.now()))
  assert.equal(status.coverage.unpricedRequests, 1, "a model without a price is reported, not counted as free")

  const parseUsage = await clientSchema("@openwork/types/den/gateway-member-usage", "gatewayMemberUsageResponseSchema")
  const usage = MemberUsage.parse(parseUsage(await (await den("/v1/gateway/usage/me?days=30", token)).json()))
  assert.deepEqual([usage.usage.requestCount, usage.usage.totalTokens, usage.usage.totalCostMicroUsd, usage.usage.unpricedRequests], [3, 4_500, 4_000, 1], "only the person's own requests")
  assert.deepEqual(usage.usage.series.map((series) => series.id), ["claude-opus", "qwen-coder"])
  assert.deepEqual(usage.usage.daily[0]?.costValues, { "claude-opus": null, "qwen-coder": 4_000 })
  assert.deepEqual(usage.tokenMix.find((mix) => mix.seriesId === "qwen-coder"), { seriesId: "qwen-coder", measuredRequests: 2, uncachedInputTokens: 2_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 })
  assert.deepEqual(usage.models.map((model) => [model.id, model.providerId, model.price?.input ?? null]), [["qwen-coder", "lpr_seyali", 1], ["claude-opus", "lpr_seyali", null]], "the models they may use, premium ones left out")

  const unlimited = UsageStatus.parse(parseStatus(await (await den("/v1/gateway/usage-limits/me", other.key)).json()))
  assert.deepEqual([unlimited.state, unlimited.buckets.map((bucket) => bucket.timeframe)], ["over_limit", ["day", "month"]])
})
