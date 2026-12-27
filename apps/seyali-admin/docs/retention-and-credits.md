# Data retention and credits

Two things decide whether a member may send a request to a model: whether the model's provider keeps requests, and
whether the organization has credits left this month. Guard checks both on every request, and the model lists the
engines get leave out what a member can't use.

## Provider retention

Each model provider, on the internal organization's **Model providers** page, on **Platform models** for staff, and
an Enterprise organization's own providers, says whether it keeps the requests Guard sends it:

```json
{ "retention": { "kind": "none" } }
{ "retention": { "kind": "provider", "days": 30, "note": "OpenAI keeps API requests for abuse monitoring" } }
{ "retention": { "kind": "provider", "days": null } }
```

`days: null` means the provider keeps requests for a time nobody has recorded. A new provider starts there, whatever
its address, until an owner or staff member says otherwise. The **Retention** button on each provider changes it, and
the audit log records the change (`provider.updated`, `platform.provider_updated`).

The update labels the providers that already exist:

| Base URL | Label |
|---|---|
| A loopback address (`127.0.0.0/8`, `::1`, `localhost`) | `none`: a model server on the console's host keeps nothing |
| `https://api.openai.com/...` | `provider`, 30 days, "OpenAI keeps API requests for abuse monitoring" |
| Anything else, Vertex AI included | `provider`, unknown |

### What Guard publishes

`GET /v1/models` and the desktop provider list (`GET /api/den/v1/llm-providers`, on each model entry) carry the
model's retention:

```json
{ "id": "openai/gpt-5-mini", "retention": { "kind": "provider", "days": 30, "label": "Kept by the model provider for up to 30 days" } }
{ "id": "qwen3-coder-30b", "retention": { "kind": "none", "days": 0, "label": "Not kept" } }
```

Customers see the kind, the days and the label. They never see a platform provider's name or the note.

## Zero data retention

Zero data retention is on for the whole organization (**Data & compliance**) or for a group (the group's retention
settings). Besides keeping no transcripts, it now means members under it can use only models whose provider keeps
nothing. Guard refuses anything else with 403, code `zero_retention_required`:

> gpt-5 isn't available with zero data retention, because OpenAI keeps requests. Ask your administrator.

For a platform model the reason names "the model provider" instead of the provider. The models a member can't use are
left out of `/v1/models` and the desktop provider list, so the apps don't offer them.

### The exception

**Allow models that keep data, even with zero data retention** is a setting of the organization
(`zdrAllowRetainingModels`) and of each group's retention policy (`allowRetainingModels`). It is off by default and only
owners change it. The audit log records `zdr.exception_granted` and `zdr.exception_removed`. Each source of zero data
retention needs its own exception: a member in a group with zero data retention and no exception is held to models
that keep nothing, whatever the organization's setting says. With the exception on, the provider still keeps the
members' prompts, for example up to 30 days for OpenAI.

The update grants the exception once, on the internal organization only: every group with zero data retention, and
the organization if its zero data retention is on, gets it, so they keep the models they use today. The audit log
records `zdr.exception_granted` with `via: "migration"` and the group ids, the console logs a line at start naming the
groups, and the settings key `zdr_enforcement_migrated` records that it ran. A later start grants nothing again, so an
exception an owner removed stays removed. Customer organizations get no exception.

### Only models with zero data retention

`onlyZeroRetentionModels` (**Data & compliance**, admins with `retention.manage`) holds the whole organization to
models that keep nothing, with or without zero data retention. No exception lifts it.

## Abuse attribution

For a platform provider on `api.openai.com`, Guard sends a stable anonymous identifier for each member: the
HMAC-SHA256 of the organization id and the member id with a platform secret, generated on first use and kept in the
platform database. It goes in `safety_identifier`, OpenAI's current field for this; `SEYALI_SAFETY_ID_FIELD=user`
sends it in the older `user` field instead. Guard removes any `user` or `safety_identifier` a client sent on every
platform request. Self-hosted platform providers, an Enterprise organization's own providers and the internal
organization's providers get no identifier.

Guard also removes `service_tier` from every request to a platform provider. Credits are charged at a model's one
price, and OpenAI's faster tiers cost more than that, so a customer can't pick one on ParaFrames' account. An
Enterprise organization's own providers and the internal organization's providers keep the tier they ask for.

## Credits

### Prices

Staff set each platform model's price on **Platform models**, in credits per million input tokens and per million
output tokens (`credits` on the provider, by upstream model name). A model on a loopback provider costs nothing until
it has a price. A model on any other provider has no price until staff set one: customers can't use it ("<model>
isn't available yet. Contact support if you need it."), it is left out of their model lists, and the page warns staff.
An Enterprise organization's own providers cost no credits.

### Plan allowances

`src/plans.ts` holds each plan's allowance:

| Plan | Credits a month | Requests a minute, per member | Cloud handoff hours | Security scans |
|---|---|---|---|---|
| Free | 50 | 10 | none | none |
| Plus | 1,000 | 30 | 10 | 5 |
| Pro | 5,000 | 60 | 50 | 25 |
| Team | 3,000 per member | 60 | 40 per member | 20 per member |
| Enterprise | 5,000 per member | 120 | 100 per member | 50 per member |

Team and Enterprise pool every allowance for the organization: credits, hours and scans are the per-member amount
times the organization's active members. Enterprise's numbers are fair-use defaults that staff replace per
organization. Months are calendar months in UTC.

Staff override an organization's allowance (`PUT /staff/api/orgs/<id>/allowance` with any of `monthlyCredits`,
`requestsPerMinute`, `handoffHours`, `securityScans`, `perMember`, or `null` for the plan's) and grant extra credits
for the current month (`POST /staff/api/orgs/<id>/credits` with `credits` and `reason`). The platform audit records
`organization.allowance_set` and `organization.credits_granted`. The internal organization is not charged and plan
allowances don't apply to it.

### How Guard charges

1. Per-member rate limit: past the plan's requests a minute, Guard answers 429 `rate_limited` with `Retry-After`.
2. Before sending, Guard holds an estimate of the request's cost in the organization's database, in one SQLite
   transaction that also checks what is spent and held. When the month's credits are spent, it answers **402**,
   code `credits_exhausted`: "Your organization has used this month's credits. They reset on January 1, 2027."
3. After the reply, Guard replaces the hold with a charge from the token counts it records, streamed replies
   included. A request that fails is charged only for the tokens the provider reported; one with no counts costs
   nothing. A hold whose request never finished, such as a stream the client dropped, lapses after 15 minutes.
4. From 80% of the month's credits, replies carry `x-seyali-credits-warning: <percent>` and
   `x-seyali-credits-reset: <ISO time>`.

The estimate is the request's size in bytes divided by four, as input tokens, plus the model's output limit, the
request's `max_tokens`, or 4,096 tokens of output. Parallel requests can't all slip past the line: each one is
admitted only while what is spent and held is under the allowance, so at most one request ends past it.

402 rather than 429: OpenAI-compatible clients retry 429 on their own, which for a monthly allowance means retrying
until the month ends. They don't retry 402, so the member reads the message at once.

### Cloud handoff and security scans

Cloud handoff counts the time from a session's move to the cloud until it starts coming back or ends there. When the
organization's hours are used, or its plan has none, new moves are refused with `handoff_hours_used` or
`plan_no_handoff`; a session already in the cloud carries on. A security scan counts when it is submitted, and a scan
that fails is not counted. Past the plan's scans, `POST /v1/security-scans` answers 402.

### Where usage shows

- **Usage** page of a customer's console (`GET /api/v1/usage`, `analytics.read`): credits used and left, top models by
  credits, handoff hours and scans this month.
- Each member's apps: `GET /api/den/v1/gateway/usage-limits/me` has `credits` with the member's own credits this
  month, the organization's, the allowance, what is left and the reset time.
- Staff: **Customers** (`GET /staff/api/usage`, `GET /staff/api/orgs/<id>/usage`).

These are counts only. No prompt or reply is kept for them, under zero data retention or otherwise.
