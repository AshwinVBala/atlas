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
  allowance: Allowance
}

export const AllowanceSchema = z.object({
  monthlyCredits: z.number().min(0).max(100_000_000),
  requestsPerMinute: z.number().int().min(1).max(100_000),
  handoffHours: z.number().min(0).max(100_000),
  securityScans: z.number().int().min(0).max(100_000),
  perMember: z.boolean(),
})
export type Allowance = z.infer<typeof AllowanceSchema>

export const AllowanceOverrideSchema = AllowanceSchema.partial().strict()
export type AllowanceOverride = z.infer<typeof AllowanceOverrideSchema>

const personal = (monthlyCredits: number, requestsPerMinute: number, handoffHours: number, securityScans: number): Allowance => ({ monthlyCredits, requestsPerMinute, handoffHours, securityScans, perMember: false })
const perMember = (monthlyCredits: number, requestsPerMinute: number, handoffHours: number, securityScans: number): Allowance => ({ monthlyCredits, requestsPerMinute, handoffHours, securityScans, perMember: true })

export const PLAN_RULES: Readonly<Record<PlanName, PlanRules>> = {
  free: { label: "Free", audience: "personal", platformModels: ["openai/gpt-*-luna", "*qwen3-coder*", "seyali-lite*"], ownProviders: false, vettedAccess: false, allowance: personal(50, 10, 0, 0) },
  plus: { label: "Plus", audience: "personal", platformModels: ["openai/gpt-*-luna", "openai/gpt-*-terra", "openai/gpt-*-sol", "openai/gpt-*-mini", "openai/gpt-*-nano", "*qwen3-coder*", "seyali-*"], ownProviders: false, vettedAccess: false, allowance: personal(1_000, 30, 10, 5) },
  pro: { label: "Pro", audience: "personal", platformModels: ["openai/*", "*qwen3-coder*", "seyali-*"], ownProviders: false, vettedAccess: false, allowance: personal(5_000, 60, 50, 25) },
  team: { label: "Team", audience: "team", platformModels: ["*"], ownProviders: false, vettedAccess: true, allowance: perMember(3_000, 60, 40, 20) },
  enterprise: { label: "Enterprise", audience: "team", platformModels: ["*"], ownProviders: true, vettedAccess: true, allowance: perMember(5_000, 120, 100, 50) },
}

export const SIGN_UP_PLAN: Readonly<Record<"personal" | "team", PlanName>> = { personal: "free", team: "team" }

export function planRules(plan: PlanName): PlanRules {
  return PLAN_RULES[plan]
}

export function planOffers(plan: PlanName, model: string) {
  return PLAN_RULES[plan].platformModels.some((pattern) => globMatch(pattern, model))
}

export function effectiveAllowance(plan: PlanName, override: AllowanceOverride | null): Allowance {
  return { ...PLAN_RULES[plan].allowance, ...(override ?? {}) }
}
