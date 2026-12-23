import { z } from "zod"
import { globMatch } from "./glob.ts"

export const PLANS = ["free", "plus", "pro", "team", "enterprise"] as const
export const PlanName = z.enum(PLANS)
export type PlanName = z.infer<typeof PlanName>

export interface PlanRules {
  label: string
  audience: "personal" | "team"
  platformModels: readonly string[]
  ownProviders: boolean
  vettedAccess: boolean
  monthlyTokens: number | null
}

export const PLAN_RULES: Readonly<Record<PlanName, PlanRules>> = {
  free: { label: "Free", audience: "personal", platformModels: ["openai/gpt-*-mini", "openai/gpt-*-nano", "*qwen3-coder*", "seyali-lite*"], ownProviders: false, vettedAccess: false, monthlyTokens: null },
  plus: { label: "Plus", audience: "personal", platformModels: ["openai/gpt-*-mini", "openai/gpt-*-nano", "openai/gpt-5*", "*qwen3-coder*", "seyali-*"], ownProviders: false, vettedAccess: false, monthlyTokens: null },
  pro: { label: "Pro", audience: "personal", platformModels: ["openai/*", "*qwen3-coder*", "seyali-*"], ownProviders: false, vettedAccess: false, monthlyTokens: null },
  team: { label: "Team", audience: "team", platformModels: ["*"], ownProviders: false, vettedAccess: true, monthlyTokens: null },
  enterprise: { label: "Enterprise", audience: "team", platformModels: ["*"], ownProviders: true, vettedAccess: true, monthlyTokens: null },
}

export const SIGN_UP_PLAN: Readonly<Record<"personal" | "team", PlanName>> = { personal: "free", team: "team" }

export function planRules(plan: PlanName): PlanRules {
  return PLAN_RULES[plan]
}

export function planOffers(plan: PlanName, model: string) {
  return PLAN_RULES[plan].platformModels.some((pattern) => globMatch(pattern, model))
}
