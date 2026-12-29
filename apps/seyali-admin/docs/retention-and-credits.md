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

## Private details sent to outside models

Before Guard sends a request to a model provider that keeps requests, it replaces the secrets and personal details
it finds with stand-ins, and puts the real values back in the reply. The member sees normal text, and the provider
gets only the stand-ins. This is a placeholder layer built on patterns, so it misses what the patterns don't cover.
It changes nothing about retention: those models are still "Kept by the model provider for up to 30 days", and
organizations with zero data retention still can't use them unless an owner allowed it.

### Where it applies

| Provider | Hiding |
|---|---|
| A platform provider whose retention isn't `none`, OpenAI and any provider added later included | On |
| The internal organization's providers whose retention isn't `none` | On |
| Any provider with `retention.kind` `none`, such as a model server on loopback | Off: the request goes out byte for byte as before |
| An Enterprise organization's own providers | Off by default, because its own contract applies. Owners turn it on. |

Guard does this after the DLP check, routing, the retention check and abuse attribution, and before it builds the
provider's request. It works on a copy: the organization's transcript and an Enterprise DLP service see the real
text.

### What it hides

- **Secrets, whenever detected (this can't be turned off):** private key blocks (PEM); API keys and tokens in known
  formats (`sk-`, GitHub `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and `github_pat_`, GitLab `glpat-`, npm `npm_`,
  Hugging Face `hf_`, Seyali's own `sey_`, `sey_adm_`, `sey_scim_` and `sey_ses_` keys, AWS access key IDs, Slack
  `xox` and `xapp-`, Google `AIza`, Stripe `sk_` and `rk_` live and test keys and `whsec_`); JWTs; `Bearer` values;
  `Authorization` header values; the password in `scheme://user:password@host`; and literal values assigned to
  names ending in `password`, `passwd`, `passphrase`, `pwd`, `_pass` (such as `DB_PASS`), `secret`, `token`,
  `api_key`, `apikey`, `access_key`, `secret_key`, `secret_key_base`, `private_key` or `client_secret`, in .env
  files, JSON (backslash-escaped JSON too, as in curl commands), YAML, code and command-line flags such as
  `--password value` and `--password=value`. `PWD` and `OLDPWD` hold folders, not passwords, and are left alone. A
  bare word in code, such as `token = getToken` or `apiKey: config.apiKey`, is read as a variable and left alone;
  on a line of its own in a .env or YAML file it is hidden. A secret found once is hidden everywhere else it appears
  in the request. Detection can miss secrets in other formats.
- **Personal details:** email addresses; phone numbers in international (`+44 20 7946 0958`) and North American
  (`(415) 555-0100`) form; payment card numbers that pass the Luhn check; US Social Security numbers written
  `123-45-6789`; IBANs that pass their checksum; the user name in `/Users/<name>`, `/home/<name>` and
  `C:\Users\<name>`.
- **Names:** the full names (two words or more) of the organization's own members, from its own member list, also
  in the possessive (`Avery Quillfeather's`, with a straight or curly apostrophe; the `'s` stays outside the
  stand-in). A middle initial is optional: a member saved as `Jordan B. Pikeworth` is found as `Jordan B. Pikeworth`,
  `Jordan B Pikeworth` and `Jordan Pikeworth`. Each written form gets its own stand-in. A first name or a last name
  alone is never hidden. Guard never guesses other names, and never uses one organization's members for another.
- **Internal network:** private IPv4 addresses (10/8, 172.16/12, 192.168/16, 100.64/10), IPv6 addresses in
  fc00::/7 and fe80::/10, and host names ending in `.internal`, `.local`, `.corp` or `.lan`.

It leaves alone commit hashes, UUIDs, `localhost`, `127.0.0.1`, addresses at `example.com`, `example.org`,
`example.net` and the `.example`, `.test`, `.invalid` and `.localhost` domains, references such as
`process.env.KEY`, `${KEY}`, `$KEY` and `{{ secrets.KEY }}`, tool names and JSON keys. A string is never hidden
only because it looks random.

### Which parts of a request

- Text in every message role, as a string or as content parts, the system prompt and tool results included.
- Tool call arguments, in every message of the conversation, legacy `function_call` arguments included: Guard
  parses the JSON, changes only string values and writes valid JSON back. A string under a key whose name marks a
  secret, such as `password`, `API_TOKEN` or `client_secret`, at any depth, is hidden whole; under an
  `Authorization` key the scheme (`Basic`, `Bearer`) stays and the credential is hidden.
- Tool descriptions, the descriptions, titles, enums, defaults and examples in tool schemas, in the legacy
  `functions` list and in `response_format` (string values only, never keys), message `name` fields and file names.
- `metadata` is dropped. `prompt_cache_key` is replaced with an HMAC-SHA256 of the organization id and the key,
  with the platform secret used for abuse attribution, so caching still works and the provider never sees the
  original. On the chat path a `store` the client sent is removed; the Responses path always sends
  `store: false`.
- Images, PDFs, audio and other files go out unchanged in this version, and so does base64 media data inside
  text.

### Stand-ins

A stand-in is `SEYALI_<TYPE>_<four digits>`, such as `SEYALI_EMAIL_0001`: letters, digits and underscores, fixed
width, so it survives quoting and no stand-in is the start of another. The types are `SECRET`, `EMAIL`, `PHONE`,
`CARD`, `SSN`, `IBAN`, `USER`, `NAME`, `IP`, `HOST` and `PLACEHOLDER`. The same value gets the same stand-in
throughout a request, numbered in order of first appearance through the messages, then the tools. A later turn of
the conversation sends the same earlier messages, so they get the same stand-ins and the provider's prompt cache
keeps working. Text that already looks like a stand-in is treated as a value and gets a `PLACEHOLDER` stand-in of
its own. A request with more than 9,999 values of one type is refused.

When anything was replaced, Guard adds one short system message first, telling the model the stand-ins are real
values and must be copied exactly.

The table from stand-ins to real values lives in memory for that one request. It is never written to the database,
logs, audit entries or errors.

### Replies

Guard puts the real values back in the content, refusals, reasoning text and tool call arguments, where each value
is escaped for JSON. In a stream it does this after the reply is translated to chat chunks and before usage and
the transcript are recorded. A stand-in can arrive split across chunks, so Guard holds back only a tail that could
be the start of one, separately for each text field and each tool call, and sends what it held before the finish
chunk. Keepalives pass through.

A stand-in the model changed, such as `seyali_email_0001` or `SEYALI_EMAIL_00012`, or one that wasn't in the
request, is left as it came and counted. The count, with no values, goes to the platform audit
(`guard.privacy_unmatched`; the internal organization's own audit log for its requests).

### The response header

Each response to a request the layer covered carries `x-seyali-redactions` with the number of distinct values
hidden by type, such as `x-seyali-redactions: email=2,secret=1`, or `none` when nothing was found. Requests the
layer doesn't cover have no header. The apps can show the counts later; Guard keeps no other record of them.

### The switches

- **Secrets** are hidden whenever detected, and this can't be turned off. Detection can miss some.
- **Personal details** (`privacy.hideDetails` in the organization's settings, on by default): an owner, or the
  person on a personal plan, turns off hiding of personal details, names and internal network addresses under
  **Data & compliance › Private details sent to outside models** or with
  `PATCH /api/v1/settings { "privacy": { "hideDetails": false } }`. It needs `owners.manage`. The audit log records
  `privacy.details_not_hidden` and `privacy.details_hidden`.
- **Own providers** (`privacy.ownProviders`, off by default): an Enterprise organization's owner turns hiding on for
  the organization's own providers. The audit log records `privacy.own_providers_on` and
  `privacy.own_providers_off`.
- **Emergency pause** for staff with `platform.manage`: **Platform models › Pause hiding**, or
  `PUT /staff/api/privacy { "paused": true, "reason": "..." }` on the internal host (`GET /staff/api/privacy` reads
  it). It turns the whole layer off for every organization, the internal one included, and requests go out as they
  did before the layer existed. The platform audit records `platform.privacy_paused` and
  `platform.privacy_resumed`, and customer consoles show that it is paused. A console run for one organization,
  without the platform, has no pause.

### When something goes wrong

Detection runs in a pool of worker threads (up to four), so one customer's long or hostile text never stalls Guard
for everyone. Each check has 2 seconds; past that the worker is stopped and replaced. The patterns are written to
run in linear time: each one starts only at the beginning of a run of characters and has bounded repeats, and the
values found once are searched for everywhere else with a single pass. Base64 media data is skipped.

If detection fails or runs out of time, Guard sends nothing to the provider. It answers 503 with code
`privacy_check_failed`:

> Seyali couldn't check this request for private details, so it wasn't sent. Try again in a moment. If it keeps
> happening, send a shorter request or contact support.

It releases the credit hold, records the request with the verdict `blocked_privacy`, and writes
`guard.privacy_check_failed` with only the reason to the platform audit. It never sends the original text instead.
If putting the real values back fails, the reply ends with the usual plain error.

Measured on a development container, the layer adds about 1 to 3 ms to a normal request, about 35 ms to a 500 KB
request and about 50 to 65 ms to a 500 KB request crafted to slow the patterns down.

### Customer wording, approved by the owner, not yet shown to customers

Use these words as they stand. If the layer changes what it hides, the wording needs a new approval.

> When you use an outside model such as OpenAI's, Seyali looks for passwords, keys, email addresses, phone numbers
> and your teammates' full names, and replaces the ones it finds with stand-ins before your request leaves our
> server. The real details go back into the reply. Detection can miss things, so don't rely on it for anything that
> must never leave. The rest of your request still goes to the provider, including your code, other people's
> names, images and files, along with an anonymous ID for your account. OpenAI says it keeps API requests for up to
> 30 days to check for abuse, and longer if the law requires it or it's needed to prevent harm. Seyali's own server
> still handles your real text.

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
