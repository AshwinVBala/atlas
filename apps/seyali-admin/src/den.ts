import type { NodeBindings } from "./http.ts"
import type { Authenticated, Member } from "./identity.ts"
import type { Settings } from "./settings.ts"

export const ORG_ID = "org_seyali"
export const PROVIDER_ID = "lpr_seyali"
export const DEN_API_PATH = "/api/den"

export type RunnerAuth = { member: Member; runnerId: string; capabilities: readonly string[] }

export type DenEnv = { Bindings: NodeBindings; Variables: { auth: Authenticated; runner: RunnerAuth } }

export function publicUrl(settings: Settings) {
  return settings.sso.publicUrl?.replace(/\/+$/, "") ?? null
}
