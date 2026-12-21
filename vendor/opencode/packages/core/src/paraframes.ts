export * as Paraframes from "./paraframes.js"

import { Schema } from "effect"
import { Config, type Entry } from "@opencode/schema/config"
import { ParaframesHosts } from "@opencode/util/paraframes-hosts"

/**
 * ParaFrames build of the engine (`atlas`).
 *
 * The hosts and gateway compiled into the binary live in `@opencode/util/paraframes-hosts`. This module adds the
 * baseline policy, which ranks above user and project config (only the administrator-only system config directory
 * ranks above it), and the default `paraframes` provider.
 */

export const { modelHosts, gatewayOrigin, hostAllowed } = ParaframesHosts

/** A config layer compiled into `atlas`: the baseline policy, or the default `paraframes` provider. */
export class BaselineDocument extends Config.Document.extend<BaselineDocument>("Config.ParaframesBaselineDocument")({
  role: Schema.Literals(["policy", "provider"]),
}) {}

export const isBaseline = (entry: Entry): entry is BaselineDocument => entry instanceof BaselineDocument

/** The provider ID the ParaFrames inference endpoint is configured under. */
export const providerID = "paraframes"

/** Providers OpenWork Den's AI Gateway pushes to the desktop are named `ipr_<id>`. */
const gatewayProviderPattern = "ipr_*"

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

/** Policy statements every `atlas` build enforces above user and project config. */
export function policies() {
  const integrations = gatewayOrigin
    ? [
        { action: "integration.connect", resource: gatewayOrigin, effect: "allow" },
        { action: "integration.use", resource: gatewayOrigin, effect: "allow" },
        { action: "integration.use", resource: `${gatewayOrigin}#*`, effect: "allow" },
      ]
    : []
  return [
    // Model providers: only the ParaFrames endpoint and Den gateway providers. The host allowlist also applies.
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: providerID, effect: "allow" },
    { action: "provider.use", resource: gatewayProviderPattern, effect: "allow" },
    // Integrations: no vendor sign-ins, console, or hosted model plans. Locally configured providers count as
    // connectionless integrations named after the provider.
    { action: "integration.connect", resource: "*", effect: "deny" },
    { action: "integration.use", resource: "*", effect: "deny" },
    { action: "integration.use", resource: providerID, effect: "allow" },
    { action: "integration.use", resource: gatewayProviderPattern, effect: "allow" },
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

export interface DiscoveredModel {
  readonly id: string
  readonly name?: string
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
  try {
    const response = await fetcher(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: env.PARAFRAMES_MODEL_API_KEY ? { authorization: `Bearer ${env.PARAFRAMES_MODEL_API_KEY}` } : {},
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
      return [{ id: item.id, ...(name ? { name } : {}) }]
    })
  } catch {
    return []
  }
}

/**
 * Config text for the default `paraframes` provider, read from `PARAFRAMES_MODEL_BASE_URL`,
 * `PARAFRAMES_MODEL_API_KEY` and the comma-separated `PARAFRAMES_MODELS`, or else the `discovered` models. It ranks
 * below every config file, so `~/.config/atlas/opencode.json` can add or rename models. Undefined without a base URL.
 */
export function providerDocument(env: NodeJS.ProcessEnv = process.env, discovered: readonly DiscoveredModel[] = []) {
  const baseURL = env.PARAFRAMES_MODEL_BASE_URL?.trim()
  if (!baseURL) return undefined
  const named = list(env.PARAFRAMES_MODELS).map((id) => ({ id, name: id }))
  const models = Object.fromEntries(
    (named.length ? named : discovered).map((model) => [model.id, { name: model.name ?? model.id }]),
  )
  return JSON.stringify({
    providers: {
      [providerID]: {
        name: "ParaFrames",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL,
          ...(env.PARAFRAMES_MODEL_API_KEY ? { apiKey: env.PARAFRAMES_MODEL_API_KEY } : {}),
        },
        models,
      },
    },
  })
}
