import { z } from "zod"

export const MemberRow = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.enum(["owner", "admin", "member"]),
  seat_tier: z.enum(["standard", "premium"]),
  status: z.enum(["active", "suspended"]),
  source: z.enum(["manual", "scim", "sso"]),
  external_id: z.string().nullable(),
  signed_out_at: z.number(),
  created_at: z.number(),
})

export const GroupRow = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(["manual", "scim"]),
  external_id: z.string().nullable(),
  created_at: z.number(),
})

export const KeyRow = z.object({
  id: z.string(),
  member_id: z.string(),
  kind: z.enum(["personal", "admin", "scim", "session"]),
  name: z.string(),
  prefix: z.string(),
  created_at: z.number(),
  expires_at: z.number().nullable(),
  revoked_at: z.number().nullable(),
  last_used_at: z.number().nullable(),
})

export const BudgetRow = z.object({
  id: z.string(),
  scope_type: z.enum(["org", "group", "member", "tier"]),
  scope_id: z.string(),
  period: z.enum(["day", "week", "month"]),
  limit_usd: z.number(),
  mode: z.enum(["hard", "soft"]),
  pooled: z.number(),
})

export const AuditRow = z.object({
  seq: z.number(),
  ts: z.number(),
  actor: z.string(),
  action: z.string(),
  target: z.string(),
  detail: z.string(),
  ip: z.string(),
})

export const TranscriptRow = z.object({
  id: z.string(),
  usage_id: z.string(),
  ts: z.number(),
  member_id: z.string(),
  model: z.string(),
  request: z.string(),
  response: z.string(),
})

export const LegalHoldRow = z.object({
  id: z.string(),
  member_id: z.string().nullable(),
  reason: z.string(),
  created_at: z.number(),
  released_at: z.number().nullable(),
})

export const SignInAttemptRow = z.object({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  return_to: z.string(),
  created_at: z.number(),
})

export const RoleRow = z.object({ id: z.string(), name: z.string(), permissions: z.string() })
export const RoleAssignmentRow = z.object({ role_id: z.string(), subject_type: z.enum(["member", "group"]), subject_id: z.string() })
export const PermissionsRow = z.object({ permissions: z.string() })
export const ValueRow = z.object({ value: z.string() })
export const BodyRow = z.object({ body: z.string() })
export const NameRow = z.object({ name: z.string() })
export const CountRow = z.object({ n: z.number() })
export const SumRow = z.object({ s: z.number() })
export const VersionRow = z.object({ version: z.number() })
export const MemberIdRow = z.object({ member_id: z.string() })
export const GroupIdRow = z.object({ group_id: z.string() })
export const OutboxRow = z.object({ seq: z.number(), event: z.string() })

export const ProviderRow = z.object({ id: z.string(), position: z.number(), config: z.string(), updated_at: z.number() })
