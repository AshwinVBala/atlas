export * as Paraframes from "./paraframes.js"

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Schema } from "effect"
import { Config, type Entry } from "@opencode/schema/config"
import { ParaframesHosts } from "@opencode/util/paraframes-hosts"

/**
 * ParaFrames build of the engine (`seyali`).
 *
 * The hosts and gateway compiled into the binary live in `@opencode/util/paraframes-hosts`. This module adds the
 * baseline policy, which ranks above user and project config (only the administrator-only system config directory
 * ranks above it), and the default `paraframes` provider.
 */

export const { modelHosts, gatewayOrigin, hostAllowed, loopbackHost } = ParaframesHosts

/** A config layer compiled into `seyali`: the baseline policy, or the default `paraframes` provider. */
export class BaselineDocument extends Config.Document.extend<BaselineDocument>("Config.ParaframesBaselineDocument")({
  role: Schema.Literals(["organization", "policy", "provider"]),
  connectorDomains: Schema.optional(Schema.Array(Schema.String)),
}) {}

export const isBaseline = (entry: Entry): entry is BaselineDocument => entry instanceof BaselineDocument

/** The domains an organization's console limits remote MCP servers (connectors) to. Empty when it sets none. */
export function connectorDomains(entries: readonly Entry[]): readonly string[] {
  return entries.flatMap((entry) => (isBaseline(entry) && entry.role === "organization" ? (entry.connectorDomains ?? []) : []))
}

/**
 * True when a remote MCP server at `url` may be used: on a host compiled into `seyali` or this machine, and, when
 * the organization lists connector domains, on one of those domains or their subdomains.
 */
export function connectorAllowed(url: string, domains: readonly string[]) {
  if (!hostAllowed(url, { loopback: true })) return false
  const host = new URL(url).hostname.toLowerCase()
  if (!domains.length || loopbackHost(host)) return true
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/** The provider ID the ParaFrames inference endpoint is configured under. */
export const providerID = "paraframes"

/** Providers OpenWork Den's AI Gateway pushes to the desktop are named `ipr_<id>`. */
const gatewayProviderPattern = "ipr_*"

/** Organization providers the desktop receives from Den or the Seyali Admin Console are named `lpr_<id>`. */
const organizationProviderPattern = "lpr_*"
/** Integration the Seyali Agent desktop app's local server assigns to providers whose keys it supplies. */
const desktopProviderKeyIntegration = "openwork-provider-key"

function list(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

type WithSettings = { readonly settings?: { readonly [key: string]: unknown } | undefined }

function endpointOf(item: WithSettings | undefined) {
  return item?.settings?.["baseURL"] ?? item?.settings?.["endpoint"]
}

/**
 * The base URL each model request would use, provider settings first, then model, then each variant. A request
 * is allowed only when every one of them names an allowed host, so a model or variant cannot redirect a provider.
 */
export function requestEndpoints(
  provider: WithSettings,
  model: WithSettings & { readonly variants?: readonly WithSettings[] },
) {
  const base = endpointOf(model) ?? endpointOf(provider)
  return [base, ...(model.variants ?? []).map((variant) => endpointOf(variant) ?? base)]
}

/** Policy statements every `seyali` build enforces above user and project config. */
export function policies() {
  const integrations = gatewayOrigin
    ? [
        { action: "integration.connect", resource: gatewayOrigin, effect: "allow" },
        { action: "integration.use", resource: gatewayOrigin, effect: "allow" },
        { action: "integration.use", resource: `${gatewayOrigin}#*`, effect: "allow" },
      ]
    : []
  return [
    // Model providers: only the ParaFrames endpoint and organization providers. The host allowlist also applies.
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: providerID, effect: "allow" },
    { action: "provider.use", resource: gatewayProviderPattern, effect: "allow" },
    { action: "provider.use", resource: organizationProviderPattern, effect: "allow" },
    // Integrations: no vendor sign-ins, console, or hosted model plans. Locally configured providers count as
    // connectionless integrations named after the provider.
    { action: "integration.connect", resource: "*", effect: "deny" },
    { action: "integration.use", resource: "*", effect: "deny" },
    { action: "integration.use", resource: providerID, effect: "allow" },
    { action: "integration.use", resource: gatewayProviderPattern, effect: "allow" },
    { action: "integration.use", resource: organizationProviderPattern, effect: "allow" },
    // The desktop app's local server marks providers whose keys it supplies with this integration. provider.use above
    // still decides which providers may run.
    { action: "integration.use", resource: desktopProviderKeyIntegration, effect: "allow" },
    ...integrations,
    // Hosted web search sends queries to third parties.
    { action: "websearch.use", resource: "*", effect: "deny" },
    // Fetching arbitrary URLs can carry code or prompts out in the request.
    { action: "tool.use", resource: "webfetch:*", effect: "deny" },
    // No pairing, remote devices, or remote access tunnel.
    { action: "experimental.server.pair", resource: "*", effect: "deny" },
  ] as const
}

/** Config text for the managed baseline: policies only. */
export function policyDocument() {
  return JSON.stringify({ policies: policies() })
}

/**
 * The member's key for the ParaFrames endpoint: `PARAFRAMES_MODEL_API_KEY`, or else the contents of the file named by
 * `PARAFRAMES_MODEL_API_KEY_FILE`. A console that runs engines for several people on one host passes a file, so the
 * key never appears in the engine's environment, which other processes of the same user can read. The file is read
 * on every call, so the console can replace a key without restarting the engine. Undefined when neither is set or
 * the file cannot be read.
 */
export function modelApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = env.PARAFRAMES_MODEL_API_KEY?.trim()
  if (direct) return direct
  const file = env.PARAFRAMES_MODEL_API_KEY_FILE?.trim()
  if (!file) return undefined
  try {
    return readFileSync(file, "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * The member's Library skills on their organization's console, `<console>/seyali/v1/skills/`, when the engine has a
 * console address on an allowed host and a key. Skill discovery reads it with the member's key (see
 * `consoleAuthorization`), so skills shared with the member arrive with nothing to install.
 */
export function librarySkillsUrl(env: NodeJS.ProcessEnv = process.env) {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  if (!baseURL || !URL.canParse(baseURL) || !hostAllowed(baseURL) || !modelApiKey(env)) return undefined
  return new URL("/seyali/v1/skills/", baseURL).href
}

/** `Bearer <member key>` for a request to the console this engine's models come from, and for no other origin. */
export function consoleAuthorization(url: string, env: NodeJS.ProcessEnv = process.env) {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  if (!baseURL || !URL.canParse(baseURL) || !URL.canParse(url)) return undefined
  if (new URL(url).origin !== new URL(baseURL).origin) return undefined
  const key = modelApiKey(env)
  return key ? `Bearer ${key}` : undefined
}

export interface DiscoveredModel {
  readonly id: string
  readonly name?: string
  /** What the model reads, from the endpoint's `input_modalities` (e.g. `["text", "image"]`). Unset when not said. */
  readonly input?: readonly string[]
  /**
   * The model's context window and most output in tokens, from the endpoint's `context_window` and
   * `max_output_tokens` (the Seyali Admin Console's names), or the `context_length`, `max_model_len` and
   * `max_completion_tokens` other servers use. Holds only what the endpoint says; unset when it says neither.
   */
  readonly limit?: { readonly context?: number; readonly output?: number }
}

const MODALITIES = new Set(["text", "image", "audio", "video", "pdf"])

function inputModalities(item: object): readonly string[] | undefined {
  if (!("input_modalities" in item) || !Array.isArray(item.input_modalities)) return undefined
  const input = item.input_modalities.filter((value: unknown): value is string => typeof value === "string" && MODALITIES.has(value))
  return input.includes("text") ? [...new Set(input)] : undefined
}

const CONTEXT_FIELDS = ["context_window", "context_length", "max_model_len"]
const OUTPUT_FIELDS = ["max_output_tokens", "max_completion_tokens"]

function tokens(item: object, fields: readonly string[]) {
  for (const field of fields) {
    const value: unknown = (item as Record<string, unknown>)[field]
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

function limitOf(item: object): DiscoveredModel["limit"] {
  const context = tokens(item, CONTEXT_FIELDS)
  const output = tokens(item, OUTPUT_FIELDS)
  if (context === undefined && output === undefined) return undefined
  return { ...(context ? { context } : {}), ...(output ? { output } : {}) }
}

/**
 * The models the endpoint offers this person, from its OpenAI-style `GET <base>/models`, called with their own key.
 * The Den AI Gateway answers with exactly the models the member is granted, and a revoked key gets none. Used only
 * when `PARAFRAMES_MODELS` does not name the models, and only on an allowed host. Never throws: an unreachable
 * endpoint lists no models, as it could not serve them either.
 */
export async function discoverModels(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
): Promise<readonly DiscoveredModel[]> {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  if (!baseURL || list(env.PARAFRAMES_MODELS).length || !hostAllowed(baseURL)) return []
  const key = modelApiKey(env)
  try {
    const response = await fetcher(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return []
    const body: unknown = await response.json()
    const data = typeof body === "object" && body !== null && "data" in body ? body.data : undefined
    if (!Array.isArray(data)) return []
    return data.flatMap((item: unknown) => {
      if (typeof item !== "object" || item === null || !("id" in item) || typeof item.id !== "string") return []
      const name = "name" in item && typeof item.name === "string" && item.name.trim() ? item.name : undefined
      const input = inputModalities(item)
      const limit = limitOf(item)
      return [{ id: item.id, ...(name ? { name } : {}), ...(input ? { input } : {}), ...(limit ? { limit } : {}) }]
    })
  } catch {
    return []
  }
}

/**
 * Config text for the default `paraframes` provider, read from `PARAFRAMES_MODEL_BASE_URL`, the key (see
 * `modelApiKey`) and the comma-separated `PARAFRAMES_MODELS`, or else the `discovered` models. It ranks
 * below every config file, so `~/.config/seyali/opencode.json` can add or rename models. Undefined without a base URL.
 * A discovered model whose endpoint says what it reads gets those input capabilities, so the engine replaces an image
 * with a note for a model that cannot see it instead of sending it. One whose endpoint gives its context window or most
 * output gets that limit, so requests, their output limit and compaction fit the model.
 */
export function providerDocument(
  env: NodeJS.ProcessEnv = process.env,
  discovered: readonly DiscoveredModel[] = [],
  defaultModel: string | null = null,
) {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  if (!baseURL) return undefined
  const key = modelApiKey(env)
  const named: readonly DiscoveredModel[] = list(env.PARAFRAMES_MODELS).map((id) => ({ id, name: id }))
  const models = Object.fromEntries(
    (named.length ? named : discovered).map((model) => [
      model.id,
      {
        name: model.name ?? model.id,
        ...(model.input ? { capabilities: { input: model.input } } : {}),
        ...(model.limit ? { limit: model.limit } : {}),
      },
    ]),
  )
  const skills = librarySkillsUrl(env)
  return JSON.stringify({
    ...(defaultModel ? { model: `${providerID}/${defaultModel}` } : {}),
    ...(skills ? { skills: [skills] } : {}),
    providers: {
      [providerID]: {
        name: "ParaFrames",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL,
          ...(key ? { apiKey: key } : {}),
        },
        models,
      },
    },
  })
}

/** What an organization's Seyali Admin Console may decide for the agent. Providers and integrations stay compiled in. */
const ORGANIZATION_ACTIONS = new Set(["tool.use", "experimental.tool.auto", "mcp.use", "command.use"])

/** A slash command the console gives this member: a prompt, optionally run on one of the `paraframes` models. */
export interface OrganizationCommand {
  readonly template: string
  readonly description?: string
  readonly model?: string
}

export interface OrganizationPolicy {
  readonly policies: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" }[]
  readonly defaultModel: string | null
  readonly connectorDomains: readonly string[]
  readonly commands: Readonly<Record<string, OrganizationCommand>>
}

const COMMAND_NAME = /^[a-z][a-z0-9-]{0,63}$/
const COMMAND_TEMPLATE_MAX = 50_000
const COMMAND_DESCRIPTION_MAX = 500
const COMMANDS_MAX = 20

/**
 * The commands in the console's answer. A command names only a template, a description and a `paraframes` model, and
 * its template runs no shell command.
 */
function organizationCommands(value: unknown): Record<string, OrganizationCommand> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const entries = Object.entries(value).flatMap(([name, item]: [string, unknown]): [string, OrganizationCommand][] => {
    if (!COMMAND_NAME.test(name) || typeof item !== "object" || item === null) return []
    const { template, description, model } = item as Record<string, unknown>
    if (typeof template !== "string" || !template.trim() || template.length > COMMAND_TEMPLATE_MAX) return []
    // A template's !`command` would run on this machine when the command is used, before any permission prompt.
    if (template.includes("!`")) return []
    if (description !== undefined && (typeof description !== "string" || description.length > COMMAND_DESCRIPTION_MAX))
      return []
    if (model !== undefined && (typeof model !== "string" || !/^paraframes\/[^/#\s]+$/.test(model))) return []
    return [[name, { template, ...(description ? { description } : {}), ...(model ? { model } : {}) }]]
  })
  return Object.fromEntries(entries.slice(0, COMMANDS_MAX))
}

/** The console's answer, keeping only statements and commands an organization may set. Undefined when it is not a policy. */
export function parseOrganizationPolicy(body: unknown): OrganizationPolicy | undefined {
  if (typeof body !== "object" || body === null || !("policies" in body) || !Array.isArray(body.policies)) return undefined
  const policies = body.policies.flatMap((item: unknown): OrganizationPolicy["policies"] => {
    if (typeof item !== "object" || item === null) return []
    const { action, resource, effect } = item as Record<string, unknown>
    if (typeof action !== "string" || !ORGANIZATION_ACTIONS.has(action)) return []
    if (typeof resource !== "string" || (effect !== "allow" && effect !== "deny")) return []
    return [{ action, resource, effect }]
  })
  const model = "defaultModel" in body && typeof body.defaultModel === "string" && body.defaultModel ? body.defaultModel : null
  const connectors =
    "connectorDomains" in body && Array.isArray(body.connectorDomains)
      ? body.connectorDomains.flatMap((domain: unknown) =>
          typeof domain === "string" && /^[a-z0-9.-]+$/i.test(domain.trim()) ? [domain.trim().toLowerCase()] : [],
        )
      : []
  const commands = organizationCommands("commands" in body ? body.commands : undefined)
  return { policies, defaultModel: model, connectorDomains: connectors, commands }
}

export interface PolicyCache {
  readonly read: () => Promise<string | undefined>
  readonly write: (text: string) => Promise<void>
}

export function fileCache(file: string): PolicyCache {
  return {
    read: () => readFile(file, "utf8").catch(() => undefined),
    write: async (text) => {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text, { mode: 0o600 })
    },
  }
}

/**
 * The member's policy from the Seyali Admin Console (`<endpoint origin>/seyali/v1/policy`), fetched with their own
 * key. The last good answer is kept for that key, so an offline start keeps enforcing it. Undefined when no
 * console answers and nothing is cached: the compiled-in baseline still applies.
 */
export async function fetchOrganizationPolicy(
  cache: PolicyCache,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
): Promise<OrganizationPolicy | undefined> {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  const key = modelApiKey(env)
  if (!baseURL || !key || !hostAllowed(baseURL)) return undefined
  const owner = createHash("sha256").update(key).digest("hex")
  try {
    const response = await fetcher(new URL("/seyali/v1/policy", baseURL), {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    })
    if (response.ok) {
      const policy = parseOrganizationPolicy(await response.json())
      if (policy) {
        await cache.write(JSON.stringify({ owner, policy })).catch(() => undefined)
        return policy
      }
    }
  } catch {
    // Offline or no console: fall back to the last policy this key received.
  }
  const cached = await cache.read()
  if (!cached) return undefined
  try {
    const parsed = JSON.parse(cached) as { owner?: unknown; policy?: unknown }
    return parsed.owner === owner ? parseOrganizationPolicy(parsed.policy) : undefined
  } catch {
    return undefined
  }
}

