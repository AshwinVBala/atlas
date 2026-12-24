# Seyali Admin Console

Identity, security, spend, and compliance for Seyali Agent (ParaFrames). One MIT-licensed service with its own
SQLite database; it does not use or change anything under `ee/`.

| Surface | Path | Who calls it |
|---|---|---|
| Seyali Guard | `/v1/*` | Seyali CLI and engine, with a member's own key (`PARAFRAMES_MODEL_BASE_URL=<console>/v1`) |
| Policy for Seyali clients | `/seyali/v1/policy`, `/seyali/v1/coding-events`, `/seyali/v1/whoami` | Seyali CLI and engine, with a member's own key |
| Admin API | `/api/v1/*` | The console UI (session cookie) and automation (admin API key) |
| Sign-in | `/auth/login`, `/auth/callback`, `/auth/logout` | Browsers (OpenID Connect) |
| Provisioning | `/scim/v2/*` | The identity provider (SCIM token) |
| Console UI | `/` | Admins and members |
| Artifact links | `/artifacts/<app id>` | Members' browsers (console session) |
| Remote sessions | `/api/den/v1/sessions`, `/api/den/v1/remote-sessions/*`, `/api/den/v1/push/devices` | The Seyali Agent iPhone app, with a member's own key |
| Session runners | `/api/den/v1/session-runners/*`, `/api/den/v1/remote-session-*`, `/api/den/v1/automation-runner*` | Seyali Agent on members' computers, with a runner token |
| Customer accounts | `/account/*` (public host only) | Customers' browsers, signed in with Firebase |
| Staff area | `/staff/api/*` (internal host only) | ParaFrames staff with `platform.manage` or `cyber.review` |
| Apple notifications | `POST /v1/apple/notifications` (public host only) | Apple, for Sign in with Apple |

## Run

```bash
pnpm --filter @openwork/seyali-admin exec node bin/seyali-admin.ts bootstrap --owner you@paraframes.org
```

```bash
SEYALI_ADMIN_DB=/var/lib/seyali/seyali-admin.db HOST=0.0.0.0 PORT=8787 pnpm --filter @openwork/seyali-admin start
```

`bootstrap` creates the first owner and prints an admin API key that expires in 7 days. Sign in to the console
with it, set up single sign-on under Security, then sign in with your company account. Put the service behind
HTTPS and set Security › Proxies in front of the console to the number of proxies that append to
`X-Forwarded-For`, so the IP allowlist sees real client addresses.

## Identity and access

- **Roles.** Owners hold every permission. Admins hold every permission except `owners.manage`, which covers the
  model providers and owner changes. Members hold what custom roles grant them, directly or through a
  group. The organization always keeps at least one owner.
- **Keys.** Personal keys (`sey_`) for the CLI, admin API keys (`sey_adm_`), SCIM tokens (`sey_scim_`), and console
  sessions (`sey_ses_`). Only SHA-256 hashes are stored. An admin key acts with the permissions of the member who
  created it.
- **Sign out everywhere** stamps the member; every key and session issued before that moment stops working on its
  next request. Suspending someone, or deactivating them through SCIM, does the same.
- **Single sign-on.** OpenID Connect authorization code flow with PKCE, state, and nonce. The ID token signature is
  checked against the provider's published keys (RS256, RS384, RS512, ES256, ES384), and so are the issuer,
  audience, expiry, and nonce. The email must be verified and on a company domain; domains match exactly, so
  each subdomain (`intern.paraframes.org`, `guest.paraframes.org`) is listed on its own. With auto-join on, company
  accounts become members on first sign-in, and nobody new joins until at least one domain is listed. With Google
  as the provider and personal accounts blocked, the ID token must carry a Workspace `hd` claim that is one of the
  company domains, which refuses personal Google accounts registered with a company address. Writes made with a session cookie need the `x-seyali-csrf: 1` header,
  which other sites cannot send.
- **Domain rules.** On the Members page, or with `seyali-admin domains rule add <domain> --group <name>
  [--group <name>]... --seat standard|premium` (`list`, `remove <domain>`), an organization maps an exact email
  domain to groups and a seat. Someone who joins from that domain by single sign-on or an invitation starts there; an
  admin who picks a seat when adding someone keeps that seat. Rules never move existing members, and admins change
  anyone afterwards as before. A group deleted after the rule was made is skipped, with a
  `domain_rule.group_missing` audit entry, and the sign-in goes ahead. Saving and removing rules needs
  `members.manage` and is audited.
- **SCIM 2.0.** Users and groups, with `eq` filters and the PATCH forms Okta and Entra send. Groups pushed by the
  identity provider are ordinary groups: policies, roles, and budgets attach to them.

## Policy

Agent rules, model access, and retention are set for the organization and, optionally, per group. A member's
effective policy is the organization's, tightened by each of their groups:

- **Agent rules:** the strictest effect wins for shell defaults and work outside the workspace; file deny lists
  and blocked sites add up; the browser is on only if every level allows it; MCP servers must be allowed at every
  level. Seyali clients receive them as engine policy statements from `/seyali/v1/policy`. `deny` blocks; `ask`
  becomes an `experimental.tool.auto` deny, so the agent asks every time and never remembers the answer.
- **Model access:** a model must match an organization or group `allow` pattern (an empty organization list allows
  every model), match no `deny`, and, if it matches a Premium pattern, belong to a member with a Premium seat. The
  default model and default effort come from the first group that sets them, else the organization. The maximum
  effort is the lowest any level sets.
- **Retention:** zero data retention applies if the organization or any of the member's groups turns it on. The
  transcript period is the shortest set, and never under 30 days.
- **Connectors:** remote MCP servers can only reach hosts compiled into `seyali`. Connector domains (Data &
  compliance › Connectors) narrow that to the listed domains and their subdomains. MCP servers on the member's
  own computer are not affected.

Seyali has no public sharing of chats and sends no product feedback to vendors, so the console has no switch for
either.

Patterns use `*` for any run of characters, across folders too, so `*.env*` matches every `.env` file.

## Seyali Guard

For every request: the member's key, the IP allowlist, model access, the default model and effort, budgets, then
the DLP service, in that order. A refusal is an OpenAI-style error with `type: "seyali_guard"` and is recorded in
usage with its reason. A provider sees the organization's key for that provider, never the member's. Streaming
replies pass through, translated for OpenAI's API and unchanged for other providers, while Guard collects text, tool
calls, and token usage. Only `/v1/models` and `/v1/chat/completions` are served.

### Model providers

Owners add providers under **Model providers**: any OpenAI-compatible endpoint (vLLM, OpenAI, the Gemini API,
Together, Fireworks, Groq) with its key, or Google Vertex AI with a project, a location, and a service account key.
Guard mints Vertex AI access tokens from the key and reuses each one until shortly before it expires.

A provider lists its models, or Guard asks its `/models` endpoint and keeps the answer for a minute. An optional
prefix keeps names apart: with prefix `openai`, the provider's `gpt-5` is offered as `openai/gpt-5` and forwarded as
`gpt-5`. `/v1/models` merges every enabled provider's list, filtered by model access, and a request goes to the
first provider in the list that offers the model. A provider that cannot be reached does not hide the others.

Requests for a provider at `api.openai.com` go to OpenAI's Responses API (`/v1/responses`), because newer OpenAI
models refuse function tools together with `reasoning_effort` in Chat Completions. Guard translates each request
and reply, streamed or not, so clients keep speaking Chat Completions: system messages become developer messages,
tool calls and results become `function_call` and `function_call_output` items, `reasoning_effort` becomes
`reasoning.effort` (no reasoning summary, which OpenAI refuses for organizations it has not verified), and the
output limit becomes
`max_output_tokens`. Requests go with `store: false`. The Responses API has no `stop`, `seed`, `logprobs`, penalties
or `n`, so Guard drops the first four and refuses `n` above 1, as it refuses audio input. Reasoning from earlier
turns is not sent back to OpenAI. OpenAI's errors reach the client with their status. Every other provider receives
the Chat Completions request as sent.

Some self-hosted servers refuse request fields they don't support, such as `reasoning_effort` or `temperature`,
with an error that doesn't say which. **Refused fields** on a provider lists optional fields Guard leaves out of
every request to that provider only. Leaving out `stream_options` stops token counts for streamed replies.

**Model limits.** The table of models has **Context** and **Max output** for each model, in tokens, kept with the
provider under the model's own name (`modelLimits`, such as `{"seyali-cyber": {"context": 16384, "output": 1024}}`).
Empty means unknown. The context window is at least 1,024 tokens and the output limit is less than it. Guard's
`/v1/models` publishes them as `context_window` and `max_output_tokens`, and the desktop provider list as the model's
`limit`, so Seyali Agent sizes its requests, output limit and compaction to the model. Guard also enforces the output
limit on every request to that model: a larger `max_tokens` or `max_completion_tokens` is lowered to it, and a request
that names none gets `max_tokens` set to it, or `max_completion_tokens` when the provider refuses `max_tokens`. For
OpenAI's Responses API the limit goes out as `max_output_tokens`. See [docs/model-limits.md](docs/model-limits.md).

Upgrading from a console with a single model endpoint turns it into the first provider, key included.

**Images.** The table of models on **Model providers** has an **Accepts images** switch for each model. It starts on
for OpenAI's `gpt-4o`, `gpt-4.1`, `gpt-5` and `gpt-6` families (matched on the name after any prefix) and off for every
other model, `qwen3-coder` included; an owner can turn it on or off per model, and the choice is kept with the provider
under its own model name (`imageInput`). Guard's `/v1/models` reports it as `input_modalities` (`["text", "image"]` or
`["text"]`), and the desktop provider list (`/api/den/v1/llm-providers`) as each model's `attachment` and
`modalities.input`, so Seyali Agent sends pictures only to models that read them. Image parts (`image_url`) pass to
OpenAI-compatible providers unchanged and become `input_image` for OpenAI's Responses API. DLP gets the text parts as
prompts and the images as files. A request body over 32 MB is refused with 413 `too_large`, whether or not it declares
its length.

Stored transcripts and transcripts sent to the SIEM never hold image, file or audio bytes: each inline part is
replaced with a text part such as `[image: image/png, 240 KB]` (`[image: linked]` for an image given by URL). Usage
records hold token counts only.

### Budgets

| Scope | Counts |
|---|---|
| Organization | Everyone's spend |
| Group, shared | The spend of everyone in the group |
| Group, each member | Each member's own spend |
| Member | That member's spend |
| Seat tier | Each Standard or Premium member's own spend |

Periods are UTC days, ISO weeks starting Monday, and calendar months. A hard budget refuses requests once it is
reached; a soft one serves them with an `x-seyali-budget-warning` header. Costs use Spend › Model prices, in USD per
million tokens, with `*` patterns.

### DLP hook

Guard posts each request to the DLP service before the model sees it:

```json
{
  "requestId": "req_…",
  "member": { "id": "mem_…", "email": "dev@paraframes.org" },
  "model": "qwen-coder",
  "prompts": [{ "role": "user", "text": "…" }],
  "files": [{ "name": "report.pdf", "mediaType": "application/pdf", "data": "<base64>", "url": null }],
  "toolCalls": [{ "name": "shell", "arguments": "{…}" }],
  "toolResults": [{ "toolCallId": "call_1", "content": "…" }]
}
```

With a secret set, the request carries `X-Seyali-Signature: sha256=<hex HMAC-SHA256 of the body>`. The service
answers `{"action": "allow"}`, `{"action": "block", "reason": "…"}`, or `{"action": "redact", "messages": [...]}`
with replacement chat messages. When the service fails or times out, the request is refused unless "Refuse
requests when DLP is unavailable" is off.

## Seyali Agent desktop app

The desktop app signs in to the console the way it signs in to Den, so it needs no Den. Point the app at the
console's address (`desktop-bootstrap.json` `baseUrl`, or type it on the first-launch screen).

1. The app reads `/api/runtime-config`, which places the Den-compatible API at `/api/den` on the same origin.
2. It opens the console in the browser. After Google sign-in, `/desktop/sign-in` issues a one-time code that works
   for 5 minutes and hands it back through `openwork://den-auth`. The page also shows the code, for pasting.
3. The app exchanges the code at `/api/den/v1/auth/desktop-handoff/exchange` for a personal key named "Seyali Agent
   desktop". It appears under **My CLI keys** and in the member's keys, where it can be revoked.
4. `/api/den/v1/llm-providers` offers one organization provider, `lpr_seyali`, whose endpoint is Guard's `/v1` and
   whose models are the ones that person may use. The app's engine calls Guard with the person's own key, so model
   access, budgets, DLP, usage, and transcripts apply to desktop requests as they do to the CLI.

`/api/den/v1/me/desktop-config` gives the app's engine the member's agent rules as the same policy statements the
CLI receives, in a locked managed configuration the app restores if it is edited, and the organization's default
model. Org-wide rules from **Agent & models** therefore cover the desktop app and the CLI alike. It also turns on the
app's pages the console serves: Artifacts, Automations, Library and connectors.

**Settings › Usage** in the app shows the member's own Guard usage for the past 30 days
(`/api/den/v1/gateway/usage/me`) and, for each period, the budget closest to running out
(`/api/den/v1/gateway/usage-limits/me`). Spend counts only models with a price under **Spend**.

A code is refused once used, after 5 minutes, when the person is suspended, or when they were signed out everywhere
after it was issued. Signing out of the app revokes its key. Den features the console does not run (the AI Gateway,
cloud computers, cloud chats, organization settings inside the app) stay off: the console answers their checks with
empty lists or turned-off switches, so the app hides them.

## Shared library

Skills, agents and commands can be shared across the organization. A plugin holds one or more of them and belongs
to the member who published it, from the desktop app's Library, from chat when the agent saves a skill, or from the
console's **Library** page. It is private until shared with people, groups, or everyone. Its owner and members with
`library.manage` can change, share and archive it; every change is in the audit log.

Engines reach shared skills through the console's MCP server at `/mcp/agent`, which the desktop app registers as
`openwork-cloud` with the member's own key (`/api/den/v1/mcp/token`). It serves:

- `skill://index.json`: the skills shared with that member, each with a capability name and a SHA-256 digest of
  its `SKILL.md`, and `skill://<plugin>/<skill>/SKILL.md` for each body. A skill can also carry helper files
  (scripts, rule files; at most 50, 1 MB in all). The index lists each with its path, size and SHA-256, and
  `skill://<plugin>/<skill>/<path>` serves it. The desktop checks every digest, writes the skill to a read-only
  folder, and its engine loads the skill from there, so the agent can run the scripts by path. Editing `SKILL.md`
  keeps the files.
- Tools: `list_skills`, `search_capabilities`, `get_skill`, `execute_capability`, `create_skill` (saves a private
  skill for the caller), and `update_skill` (only for skills the caller may change).

The desktop engine's rules allow the `openwork-cloud` MCP server and no other unless **Agent & models** allows it.

Engines started with a console address and key (`PARAFRAMES_MODEL_BASE_URL` with `PARAFRAMES_MODEL_API_KEY` or
`PARAFRAMES_MODEL_API_KEY_FILE`, as the Mac app and the `seyali` CLI start them) also read the member's skills from
`/seyali/v1/skills/index.json` and `/seyali/v1/skills/<skill>/<file>` with that key, and the engine sends the key to
that origin only. Either way a skill shared with a member reaches their agent with nothing to install.

**Skills for some models only.** A library manager can offer a skill only to chosen models: **Library › Models ›
Change**, or `PUT /api/v1/library/<plugin>/items/<item>/models` with `{"models": ["seyali-cyber"]}`. Each must be a
model Guard offers; a `paraframes/` or `lpr_seyali/` prefix is dropped so both the desktop and the CLI engine
match. The console writes the list into the served `SKILL.md` as `models: [...]` (so the digest covers it) and into
the index. The engine lists such a skill to the model, and loads it with the skill tool, only while the session runs
on one of those models; for any other model it is not listed, a call by name is refused as if the skill did not
exist, and switching models mid-session re-lists or withdraws it on the next step. The MCP tools `list_skills`,
`search_capabilities`, `get_skill` and `execute_capability` leave such skills out, since they cannot see the
session's model. This routes the skill; it does not hide its text from members who can read the Library.

**Ready-made skills.** The console ships skills under `skills/`, each a `SKILL.md` and its files. A library
manager adds one from **Library › Ready-made skills**, or on the host:

```bash
SEYALI_ADMIN_DB=/var/lib/seyali/seyali-admin.db node bin/seyali-admin.ts library add-builtin security-scan \
  --models seyali-cyber --everyone
```

`--everyone` shares it with every member; without it the skill stays private to the owner (or `--owner`) until
shared from the Library page. `security-scan` needs `--models`. Adding it again updates it to the version this
console ships and keeps its sharing and models unless you pass new ones. The admin API has the same:
`GET /api/v1/library/builtin` and `POST /api/v1/library/builtin/<name>` (body
`{"orgWide": true, "models": ["seyali-cyber"]}`).

### Security scan skill

`security-scan` is a defensive review of the organization's own code, made for a small local model such as
`seyali-cyber` (16,384-token context, at most 1,024 output tokens, about 5.6 tokens a second). The model never reads
the whole repository. Scanners on the console cover it, and the model triages what they report, three findings at a
time. Nothing is installed on members' computers: the skill is `SKILL.md` (about 600 tokens) and `secscan.sh`, a
POSIX shell client that needs only `sh`, `curl`, `tar`, `awk` and `sed`, which macOS ships. It does not use Python,
because `/usr/bin/python3` on a Mac without the command line tools only offers to install them.

How a scan works:

1. A member whose agent runs on one of the skill's models asks for a security scan.
2. `sh secscan.sh scan` packs the project folder: the files git tracks plus untracked files git does not ignore,
   never `.git`, `.seyali` or `node_modules` (without git: every file except those folders and other dependency and
   cache folders). It uploads the archive to `POST /v1/security-scans` with the key the agent uses for Guard.
3. The console checks that the member may use one of the skill's models, unpacks the copy into a fresh folder inside
   the cloud sandbox and runs semgrep, gitleaks and osv-scanner from the toolbox there, under Landlock and with no
   network: the launcher's seccomp filter refuses every new socket. Each scanner also runs in its offline mode.
4. The copy and the scanners' output are deleted as soon as the scan ends, whether it succeeded or not. The results
   are kept only in the console's memory until the client fetches them, then dropped.
5. The client unpacks the results into the project's `.seyali/security/` and adds `.seyali/security/` to
   `.git/info/exclude`, so they are not committed by accident. It never edits the project's `.gitignore`.
6. The model triages with the rest of the client, which works on those files alone:

| Command | What it does |
| --- | --- |
| `sh secscan.sh scan` | Uploads, waits, and prints about ten lines: counts by severity and scanner, and any scanner the console lacks. |
| `sh secscan.sh next [N]` | Prints the next N (default 3) untriaged findings, each with about 10 lines of redacted code around it. |
| `sh secscan.sh triage <id> confirmed\|false-positive\|needs-review "<reason>"` | Records a decision in `.seyali/security/triage.tsv`. |
| `sh secscan.sh note <id> "<fix>"` | Records a short fix suggestion. |
| `sh secscan.sh status` | Shows triage progress. |
| `sh secscan.sh report` | Gathers the findings, decisions and notes into `.seyali/security/report-material.md` and lists the confirmed findings. It writes no report. |
| `sh secscan.sh report finding <id>` \| `review` \| `false-positives` \| `method` | Prints one part of that material: a confirmed finding with code around it, the needs-review or false-positive lines, or the scanners, versions and scan date. |
| `sh secscan.sh report start` | Begins `.seyali/security/SECURITY-REPORT.md` with its title. |
| `sh secscan.sh report add` | Appends the section on standard input, at most 6,000 bytes, so each reply writes one small section. |

The results are `findings.jsonl` and `findings.tsv` (one finding per line: id, scanner, rule, severity, file, line,
a short message; duplicates on one line merged, sorted by severity), `context/<id>.txt`, `summary.txt`, `scan.json`
and the scanners' raw JSON in `raw/`. No secret value is in them: gitleaks runs with `--redact`, semgrep's matched
text and metavariables are dropped, and code around a finding has the matched span and anything shaped like a key
replaced with `[REDACTED]`. The scanner runner is `sandbox/security-scan/scan.py`, with the skill's own semgrep
rules in `sandbox/security-scan/rules/seyali-baseline.yml` (MIT, 25 rules for command injection, SQL built from
strings, eval, unsafe deserialization, turned-off TLS checks, hardcoded credentials, private keys, pipe-to-shell
installs and GitHub Actions script injection). It also uses the Semgrep Rules the toolbox hook downloads. semgrep runs
as `osemgrep`, semgrep's own command line inside `semgrep-core`, which loads the rules in about a second instead
of about 45 seconds through the Python wrapper.

#### The `/report` command

People with cyber access get a `/report` command in Seyali Agent. It writes `.seyali/security/SECURITY-REPORT.md`
on `seyali-cyber`, whatever model the session was on, one section at a time, because the model writes at most
1,024 tokens a reply and has 90 seconds a request: it runs `status` (and offers a scan when there is none), gathers
the material with `report`, then appends an executive summary, one section per confirmed finding (what, where,
impact, fix), the needs-review items, the false positives as a short list, and the method. The prompt is
`commands/report.md`.

- **Who gets it.** A member has cyber access when they may use one of the vetted-access models through an active
  grant or one of its internal groups, or one of the security-scan skill's models under the normal model rules.
  `GET /api/den/v1/me` and `GET /api/v1/me` return it as `capabilities.cyber`.
- **How it reaches the engine.** The member's policy (`GET /seyali/v1/policy`) carries the command under `commands`,
  with `model: "paraframes/<model>"` (`seyali-cyber` first). Running it switches the session to that model; the
  app switches back to the model the person picked with their next message. Everyone else's policy carries a
  `command.use` deny for `report` instead, and the engine hides the command and refuses to run it, whatever
  defines it.

**Access and limits.** Only members the skill is shared with, who may use at least one of its models under the
model policy, can start a scan (`403` otherwise); they get one scan at a time (`429`). Uploads are at most
`SEYALI_SCAN_MAX_UPLOAD_MB` (default 50, `413`), and at most `SEYALI_SCAN_MAX_UNPACKED_MB` (500) and
`SEYALI_SCAN_MAX_FILES` (50,000) unpacked; symbolic links and special files in the upload are skipped.
`SEYALI_SCAN_CONCURRENCY` (default 2) scans run at once, each for at most 20 minutes. Scans need the cloud sandbox
on and its toolbox ready; nothing is scanned unsandboxed. Scan folders live in `SEYALI_SCAN_ROOT` (default
`<SEYALI_WORKER_ROOT>/scans`, else `seyali-scans` next to the database).

**Zero data retention.** Scans work for members under zero data retention, and the console treats every member's
scan the same way, following the rules for cloud handoff copies:

- The uploaded copy is temporary working data. It is written only to the scan's sandbox folder (0700, the console's
  service user), deleted with the scanners' output as soon as the scan ends, success or failure, never copied
  elsewhere, never indexed, and never shown in the admin console. Leftover folders are removed when the console
  starts and by an hourly sweep after 7 days at the latest.
- Results are never written to the console's database or disk. They are held in memory until the member's client
  fetches them, dropped on the first successful fetch, and dropped after 24 hours or on a restart; the client then
  says "Scan results expired or were already fetched. Run the scan again."
- The audit log records `security_scan.finished`, `security_scan.failed` and `security_scan.refused` with the
  member, the time, the upload size, the number of files, the duration, counts per severity and per scanner, and
  never file names, paths, code, rule messages or secret values.
- The findings that come back live on the member's own computer, in `.seyali/security/`, kept out of git.

Limits:

- Scanners find patterns, not every vulnerability. Logic flaws, authorization gaps and most data flow across files
  are out of reach of the open source semgrep engine and of these rules.
- Finding IDs come from the scanner, rule, file and line, so a decision is lost when the code above it moves.
- osv-scanner checks the versions that lockfiles and pinned manifests name. Offline it does not resolve the
  dependencies of unpinned manifests, and it reports nothing for an ecosystem whose database is missing; the
  summary names that ecosystem.
- The client needs the console address and key in the agent's environment. The Mac app and the `seyali` CLI set
  them; the Electron desktop app's engine does not yet, so `scan` says so there.

## Connectors

Connectors are MCP servers inside the network that members' agents may use. A connector's address must be within the
connector domains (Data & compliance › Connectors); with none listed, no connector can be added, and removing a
domain stops its connectors at once. Each connector has no key, one shared key, or each person's own key, and is
offered to everyone, chosen groups, or chosen people. Members with `connectors.manage` set them up on the
**Connectors** page or in the desktop app.

Keys stay in the console. Engines find the connectors a member may use, and has a key for, in
`openwork://connect/mcp-servers/index.json` on the library MCP server, and call each one through
`/mcp/connections/<id>`, where the console checks access and the domain again and adds the connector's key. The
desktop engine's rules allow these servers (`openwork-direct-*`).

## Automations and cloud worker

Members create Automations in the desktop app: instructions, a model, and a schedule. Supported schedules are once,
daily, weekly, and every few hours within a daily window, on chosen weekdays, all in the schedule's own time zone.
Times that daylight saving skips run when the clock jumps; times that repeat run once. Meeting triggers (`calendar`)
are accepted but marked as needing attention, since the console does not connect to Google Calendar, and `event`
schedules run only when started by hand. The console checks every 15 seconds for due Automations and queues one
run per due time. The model must be one the owner may use; if the owner loses access, the run fails with
`model_access_lost` and the Automation needs attention until access returns. Suspended members' Automations do not
run. Owners and admins see every Automation and recent run on the **Automations** page (`automations.read`) and
can turn one off or cancel a run.

Runs execute in one of two places:

- **Desktop**: on the owner's computer while Seyali Agent is open and signed in. The app exchanges the member's key
  for a runner credential at `/api/den/v1/automation-runners/token`: an hour-long token signed by the console
  (HMAC-SHA256 with a secret generated on first use and kept in the database), bound to the console's address,
  the member, the computer and the member's desktop key. Signing out, signing out everywhere, or suspension ends
  it. The app polls for work every minute, claims a run, and holds a 60 second lease that its heartbeat renews. A
  run whose computer goes quiet is retried once after 30 seconds, then fails with `lease_lost`. A run no computer
  claims within 15 minutes is skipped with `runner_unavailable`.
- **Cloud**: on the console's own host, when the worker is configured. For each run it issues the owner a personal
  key that lasts the run's time limit plus 5 minutes, runs `seyali run --standalone --format json --model
  paraframes/<model> --title <name>` with the instructions on stdin in a new private folder, and revokes the key
  and deletes the folder afterwards. The engine sees only `PATH`, `HOME`, `TMPDIR`, `XDG_*` (all inside that
  folder), `PARAFRAMES_MODEL_BASE_URL` (the console's public address plus `/v1`) and `PARAFRAMES_MODEL_API_KEY_FILE`,
  a file in the run's folder that holds the key, so Guard applies the owner's models, budgets and DLP, and the
  engine fetches the owner's agent rules. Runs stop at their time limit or when cancelled. With the
  [cloud sandbox](#cloud-sandbox) on, each run is sandboxed. The worker needs the `seyali` CLI on the same host,
  built from this repository (it reads the key from the file):

| Variable | Meaning |
| --- | --- |
| `SEYALI_WORKER_BIN` | Path to the `seyali` CLI. With `SEYALI_WORKER_ROOT`, turns the worker on |
| `SEYALI_WORKER_ROOT` | A folder only the console's user can write to; runs use `<root>/runs/<run id>` |
| `SEYALI_WORKER_CONCURRENCY` | Runs at once, default 2 |
| `SEYALI_WORKER_CONSOLE_URL` | Address the engine uses to reach Guard, default the public address in Security |

The desktop app offers cloud Automations only while a worker has checked in within the last 2 minutes. Remote
sessions, push notifications to the desktop, saved scripts as Automations, and calendar or event triggers are not
available. Headless cloud runs cannot answer the engine's permission questions, so anything your agent rules set
to ask is refused there.

Run results and event text follow the owner's retention: under zero data retention they are not stored (token
counts still are), and the retention run clears them once the transcript period has passed, except for members
under a legal hold. So that people under zero data retention still see what their Automations did, the console
holds a run's result and event text in memory only: the owner's receipt shows them until ten minutes after they
first open it, or 24 hours if they never do, and a restart of the console forgets them. Admins never see them, and
the receipt's `retention` field says whether the result was kept and until when it can be seen.

## Remote sessions and the iPhone app

Members follow and steer agent sessions on their own computers from the Seyali Agent iPhone app: see what runs,
read the conversation, send a follow-up, stop a turn, approve or reject a permission request, answer a question,
and start a new session in one of a computer's folders. The console is the relay. Each computer connects out to
it and keeps an event stream open; the phone talks only to the console; nothing on a computer accepts a
connection. It is the same wire protocol the OpenWork desktop speaks to Den, so the existing desktop app works
with it as is. The full contract, for the Mac runner and the iPhone app, is in
[docs/remote-sessions.md](docs/remote-sessions.md).

- **Who sees what.** A member only ever sees and reaches their own computers and sessions. Each computer's owner
  chooses on the computer what phones may reach (nothing, sessions a phone started, or all sessions); the
  organization's ceiling under **Security › Mobile app** caps that choice, and can require owners to opt in.
- **Credentials.** A computer's runner token is bound to its owner, the computer and the sign-in that minted it,
  and lasts an hour. Signing out on the computer, signing the member out everywhere, suspending them, or
  **Computers › Disconnect** ends it at once; a disconnected computer stays off until someone signs in on it again.
- **Privacy.** Prompts, transcripts and answers pass through the console's memory only and are never written to
  its database. Transcript tails are kept for 15 minutes, and not at all under zero data retention. The audit log
  records who created, attached, sent, stopped or answered what kind of command on which computer and session,
  never the text.
- **Notifications.** With an Apple Team ID, Key ID and `.p8` key under **Security › Mobile app**, the console
  sends a notification through Apple Push Notification service when a session needs approval, has a question,
  finishes or fails. APNs is outside the company network, so a notification carries only a fixed sentence and
  opaque ids; the phone fetches the details from the console. Members can mute each phone, signing out removes
  its registration, and phones Apple reports as gone are removed. **Send test** checks the setup against your
  own iPhone.
- **Computers.** The **Computers** page lists every signed-in computer with its owner, platform, last contact and
  what phones can reach on it, the sessions that moved to the cloud, and every registered phone.

## Cloud handoff

When a member's Mac goes offline for two minutes while one of their sessions is working, the session moves to a
private cloud copy on the console and keeps going; their iPhone follows it on a computer named **Cloud** and
answers its approvals there. When the Mac is back, the console pauses the cloud run at the next step, hands the
session and its file changes back, and deletes the cloud copy once the Mac confirms. Files both sides changed keep
the Mac's version, with the cloud's saved next to it as `name.cloud.ext`. The contract for the Mac app is
[docs/cloud-handoff.md](docs/cloud-handoff.md).

- **Checkpoints.** While a session runs, the Mac saves the session and its folder's files after each step. Files
  are content-addressed per member, so each checkpoint uploads only new content, and git-ignored files are left
  out. A folder may hold at most 2 GB and a file at most 100 MB (**Security › Cloud handoff**); larger
  checkpoints are refused with a message the Mac shows.
- **Who decides.** The organization switch (on by default) and the owner's switch on each Mac must both be on.
- **In the cloud.** Each moved session runs in its own `seyali serve` on loopback, in `<root>/<handoff id>` (mode
  0700) with its own HOME and XDG folders, and the owner's own personal key that lasts a day and is revoked when
  the session comes back. Guard, budgets, DLP and the owner's agent rules apply as on the Mac. Approvals wait for
  the phone, up to 30 minutes, then are denied. The engine runs as the console's user, in the
  [cloud sandbox](#cloud-sandbox) when it is on, as cloud Automations do.
- **Retention.** Checkpoints and cloud copies are the member's temporary working state: never shown to admins,
  kept even under zero data retention, and deleted when the session comes back, when it is discarded, when the
  owner turns handoff off, after a day idle, or after 7 days at most. The audit log records moves, returns,
  discards and expiries with ids and counts only. The **Computers** page lists handoffs (member, computer, state,
  size, age) and can discard one.

On the console's host it runs inside the console with the cloud worker; set `SEYALI_WORKER_BIN` and `SEYALI_WORKER_ROOT` as
above. Then:

| Variable | Meaning |
| --- | --- |
| `SEYALI_HANDOFF_ROOT` | Where checkpoints and cloud copies live, default `<SEYALI_WORKER_ROOT>/handoff` (without a worker, `seyali-handoff` next to the database, which stores checkpoints but moves nothing) |
| `SEYALI_HANDOFF_CONCURRENCY` | Cloud sessions at once, default `SEYALI_WORKER_CONCURRENCY` |

Plan disk for the root: up to the folder limit per member with a session running, plus their cloud copies (a
restored folder and the session's engine data). `du -sh $SEYALI_HANDOFF_ROOT` shows it, and the Computers page
shows the total the console holds. Each cloud session is one engine process (a few hundred MB of memory). The
console checks for offline Macs every 15 seconds and removes unused content in the hourly retention run. Cloud
sessions survive a console restart: the console starts their engines again from their folders.

## Cloud sandbox

Cloud sessions and cloud Automations run on the console's own host as the console's own Unix user, next to the
console's database, its keys and every other member's cloud work, and, on a hosted console, next to other
customers' runs. The cloud sandbox keeps each run to its own files, its own processes and its own share of the
host. It needs no root, containers, user namespaces or virtual machines (no `/dev/kvm`): it uses Landlock and
seccomp, which any process may apply to itself, a supervisor outside each run, and one cgroup per run. All of it is
`seyali-sandbox`, one C file (`sandbox/seyali-sandbox.c`, libc and kernel headers only) that
`seyali-admin sandbox prepare` compiles on the host.

**Threat model.** Anything inside a run is untrusted: the agent's commands, the packages it installs, the project it
was handed. Runs of different members and different customers share one host, one kernel and one Unix user. The
sandbox aims to keep a run from:

- reading or changing another run's files, the console's database and keys, or the service user's home;
- signalling, renicing, limiting, tracing or reading another run's processes, its supervisor, or the console;
- starving the host of memory, processes, CPU or disk;
- binding the ports other runs use, or connecting to them;
- connecting to the organization's own model servers and other protected services on the host, so Seyali Guard
  stays the only way to the models.

It is weaker than a virtual machine. Every run shares the host's kernel, so a kernel bug reachable from inside a
run (in Landlock, seccomp, a file system, the network stack or any other system call the filter allows) can escape
the sandbox and reach every other run. Side channels such as CPU caches and timing are not addressed. What stays
visible is listed under **What it does not cover**.

**What a run may touch.** Read and run: `/usr`, `/bin`, `/sbin`, `/lib*`, the world-readable entries directly in
`/etc` and `/opt` (an entry only the service user's groups may read stays out), `/run/systemd/resolve` for DNS,
`/proc`, `/sys`, the `seyali` binary, the toolbox, and certificate files named by `SSL_CERT_FILE`,
`SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS` or `REQUESTS_CA_BUNDLE`. Read only: the secret files the run is given, by
name (the folder that holds them cannot be listed). Read and write:
its own `work` folder, private home, temporary folder and XDG folders, plus `/dev/null`, `/dev/zero`,
`/dev/urandom`, `/dev/tty` and `/dev/pts`. Nothing else can be read, listed, written or run: not other sessions,
not the console's folder or database, not the service user's home, not the shared `/tmp` or `/dev/shm`. Symbolic
links, `..`, hard links and renames are checked against the same rules.

**How a run starts.** The console runs `seyali-sandbox run --policy <run>/sandbox.json`, inside a new cgroup (see
**Cgroups and limits**). The launcher forks. The child moves into the run's cgroup, starts a new session, turns
core dumps off and caps the size of any file it writes (`SEYALI_SANDBOX_FILE_SIZE_GB`, default 16), drops every
capability and sets `no_new_privs` (so set-user-ID programs such as `crontab` gain nothing), installs the seccomp
filter, hands the filter's notification descriptor to the parent over a socket pair, restricts itself with Landlock,
closes every other descriptor and runs the command. The parent stays outside the sandbox as the run's supervisor and
exits with the command's status. Every process the run starts inherits all of it. Any launch failure exits with
code 125 and a message that starts with `seyali-sandbox:`, and nothing runs.

**The seccomp filter.** It refuses, for every process of the run:

- new Unix domain sockets, because Landlock does not cover connecting to them and they lead outside the sandbox
  (the user's systemd and D-Bus, which can start processes unsandboxed, `ssh-agent`, terminal multiplexers). Socket
  pairs still work. With `"network": "none"` it refuses every new socket;
- `io_uring` (which can create sockets without the socket system call), the kernel keyring, System V shared
  memory, message queues and semaphores, and POSIX message queues, which all of the user's processes share
  (`ENOSYS`);
- `ptrace`, `process_vm_readv`, `process_vm_writev`, `pidfd_getfd`, `perf_event_open`, `bpf`, `userfaultfd` and
  `fanotify_init`, even on the run's own processes (`EPERM`);
- `fcntl(F_SETOWN_EX)` and the `FIOSETOWN`, `SIOCSPGRP` and `TIOCSTI` ioctls, which name a process through a
  pointer the supervisor cannot read, or push input into a terminal (`EPERM`);
- `sendto`, `sendmsg` and `sendmmsg` with `MSG_FASTOPEN`, which connect a TCP socket without `connect`, as if
  the host had TCP Fast Open turned off (`EOPNOTSUPP`), so every connection meets the port rules below;
- system calls for another CPU architecture, and x32.

**The supervisor.** Every process of the run is the console's user, and Linux lets a process signal or change any
other process of its user. So the filter hands the system calls that act on another process by number to the
supervisor (`SECCOMP_RET_USER_NOTIF`, which an unprivileged process may use once it has `no_new_privs`): `kill`,
`tkill`, `tgkill`, `rt_sigqueueinfo`, `rt_tgsigqueueinfo`, `pidfd_open`, `pidfd_send_signal`, `setpriority`,
`getpriority`, `ioprio_set`, `prlimit64`, `sched_setaffinity`, `sched_setscheduler`, `sched_setparam`,
`sched_setattr`, `get_robust_list`, `kcmp`, `process_madvise`, `process_mrelease` and `fcntl(F_SETOWN)`. Calls on
the caller itself (a process id of 0, for example `prlimit64(0, ...)`, `kill(0, ...)` for its own process group, or
`setpriority` with `who` 0) are answered by the filter without asking. The supervisor allows a call only when its
target belongs to the same run, and answers `EPERM` otherwise:

- A process belongs to the run when its cgroup, read from `/proc/<pid>/cgroup`, is the run's `sandbox` cgroup or
  one beneath it. Runs cannot change cgroups (Landlock keeps `/sys` read only), and the supervisor itself sits in a
  sibling cgroup, so a run cannot signal or stop its own supervisor either.
- A negative id names a process group. Each run starts in its own session and `setpgid` only joins groups of the
  caller's session, so a group belongs to the run when any of its processes does. `kill(-1, ...)` is refused.
- `PRIO_USER` and `IOPRIO_WHO_USER` reach every process of the user: setting them is refused.
- `pidfd_open` is done by the supervisor, which checks the process while it holds the pidfd and hands it over with
  `SECCOMP_IOCTL_NOTIF_ADDFD`, so the check and the open concern the same process. `pidfd_send_signal` also accepts
  a descriptor of a `/proc/<pid>` folder, which any run can open. The supervisor resolves the descriptor through
  `/proc/<caller>/fdinfo` (or the folder's name), checks the process, and sends the signal through its own pidfd,
  so swapping the descriptor in another thread after the check changes nothing. One with a `siginfo` is refused.
- Before it lets a call continue, the supervisor checks the notification with `SECCOMP_IOCTL_NOTIF_ID_VALID`, so an
  answer never applies to a caller whose process id was reused. For a target, it holds a pidfd while it reads the
  cgroup and checks the process is still alive afterwards, so the answer is about one process. A target id could
  still be reused between the answer and the kernel acting on it only if the target exits and Linux hands out every
  other process id (up to `kernel.pid_max`, 4194304 on Ubuntu 24.04) in those microseconds.

The supervisor can only read the call's number arguments. Reading the caller's memory needs ptrace rights, which
`kernel.yama.ptrace_scope` 2 refuses to non-root processes, so every check is designed on values alone, and the
calls that pass a process through a pointer are refused instead. Landlock adds a second layer: from ABI 1 it stops a
run from tracing, or reading `/proc/<pid>/environ`, `cwd`, `root`, `fd`, `maps` and `mem` of, any process outside its
own run, and from ABI 6 (Linux 6.12) it also scopes signals; the launcher uses that where the kernel has it. The
console keeps secrets out of environments anyway: the member's key and the engine's password are files in the run's
`secrets` folder (see [docs/cloud-handoff.md](docs/cloud-handoff.md)).

Each checked call costs a round trip to the supervisor. On the test machine 100,000 `kill(child, 0)` calls took
0.04 to 0.1 s without the sandbox and 1.0 to 2.0 s with it, about 10 to 19 microseconds more per call. A `pytest`
run of 340 small tests (some starting subprocesses and threads) took 885 ms unsandboxed and 1,012 ms sandboxed,
median of five; most of the difference is the launch itself, below.

**Cgroups and limits.** Each run gets its own cgroup, which is both its limit and its identity. On a host where the
console runs as a systemd user service, the console starts each run with

```
systemd-run --user --scope --collect --quiet --unit=seyali-sbx-<id> --slice=app.slice -p Delegate=yes \
  -p MemoryMax=<memory + 256M> -p MemorySwapMax=0 -p CPUQuota=<cpu + 50>% -p TasksMax=<tasks + 32> -p IOWeight=<weight> \
  -- seyali-sandbox run --policy <run>/sandbox.json
```

The launcher checks that it runs in that scope, moves itself into `<scope>/supervisor`, puts the command in
`<scope>/sandbox` and sets the run's own limits there: `memory.max`, `memory.swap.max` 0, `pids.max`, `cpu.max` and
`io.weight`. The scope's limits are a little higher, so the supervisor keeps running when the command reaches its
own. The defaults are 4 GB of memory, 200% CPU (two cores), 512 tasks, IO weight 50 and 20 GB of disk;
`SEYALI_SANDBOX_MEMORY_GB`, `SEYALI_SANDBOX_CPU_PERCENT`, `SEYALI_SANDBOX_TASKS`, `SEYALI_SANDBOX_IO_WEIGHT`,
`SEYALI_SANDBOX_DISK_GB` and `SEYALI_SANDBOX_DISK_FILES` change them, and the console may set them per run.

A limit works only when the user's service manager has the controller. `sandbox status` reads
`/sys/fs/cgroup/user.slice/user-<uid>.slice/user@<uid>.service/cgroup.controllers` and says how each limit is
enforced. Ubuntu 24.04 delegates `cpu`, `memory` and `pids` but not `io`, so IO weight is reported as not weighted.
Without `pids`, the supervisor also intercepts `clone`, `clone3`, `fork` and `vfork` and refuses them with `EAGAIN`
once the run's cgroup holds as many threads as its limit (a burst of forks at the same moment can pass it by at
most the number of threads already running). Without `memory`, the supervisor sums the run's resident memory every
100 ms and kills the largest process when the total is over the limit. Without `cpu` there is no CPU limit.

Disk has no quota without root. The supervisor sums the size of the run's writable folders every 5 seconds,
without following symbolic links, and stops the whole run when they hold more than the disk limit, more files than
the file limit, or folders nested deeper than 256 levels; the run exits with code 137 and a message that starts with
`seyali-sandbox: stopped:`. `RLIMIT_FSIZE` still caps each file, so one write cannot fill the disk between checks.

When the command ends, the supervisor kills everything left in the run's cgroup with `cgroup.kill`, including
processes that started new sessions or daemonized, and exits. When the console stops a run it sends `SIGTERM`,
which the supervisor passes to the command, then `SIGKILL` after a grace period. If the supervisor dies, the
command's first process gets `SIGKILL` (`PR_SET_PDEATHSIG`), and the console, which writes `cgroup.kill` for the
run's whole scope whenever a launcher exits, kills the rest. If the console itself dies, each supervisor gets
`SIGTERM` and kills its run, and at its next start the console kills any `seyali-sbx-*` cgroup left over.

A host without a systemd user manager can give the console a cgroup v2 folder it may write instead, with
`SEYALI_SANDBOX_CGROUP_PARENT` (for example the console's own service cgroup with `Delegate=yes`). The launcher
then creates `seyali-sbx-<id>` there and sets the same limits on the controllers enabled in that folder's
`cgroup.subtree_control`. With neither, the sandbox is unavailable: it never runs a session without a cgroup.

**Ports.** With Landlock ABI 4 (Linux 6.7), each run gets 20 ports of its own from 20000 to 29999, in `PORT` and
`SEYALI_PORTS` (for example `20140-20159`). It may bind only those and ephemeral ports (port 0), so it cannot take a
port another run's tools expect, and it cannot connect to the ports of the other runs, so one run's dev server is
out of another's reach. Connecting elsewhere, on the internet or to the console, works as before. Landlock has no
port ranges, so this takes one rule per port: about 80 ms more to start a run and about 4 MB of kernel memory per
run. `SEYALI_SANDBOX_PORT_BASE` moves the block. Runs with
`"network": "none"` get no port rules, since they cannot make sockets.

**Protected ports.** Seyali Guard is the only way a run should reach a model: it applies the plan's limits, vetted
access for cyber models, zero data retention and the audit log. A self-hosted model such as `seyali-cyber` runs on
the console's host behind its own API key, and Guard proxies to it. Without more, a customer's run on the same host
could connect to that server's port directly and try to skip all of that. So runs cannot connect to the protected
ports, on any address (`127.0.0.1`, `::1`, the host's own addresses alike: Landlock port rules are not tied to an
address), and get `EACCES`. The protected ports are, together:

- every port in `SEYALI_SANDBOX_PROTECTED_PORTS`, a comma-separated list of ports and ranges such as
  `5432,9000-9010`;
- the port of every model provider of the organization and every platform provider whose base URL points at this
  host: a loopback address (`127.0.0.0/8`, `::1`), `localhost`, one of the host's own addresses, or a name that
  resolves to one. The console works this out again for every run, so a provider added or changed in the console
  is protected from the next run on, without a restart;
- the ports `cloudflared` listens on (its metrics server), found from the process.

The console's own port is never protected, because runs reach Guard there, and neither are the ports runs get. If
`SEYALI_SANDBOX_PROTECTED_PORTS` names the console's port (`PORT`, default 8787) or a port runs get, the sandbox
refuses to start runs and says why, under **Security › Cloud sandbox**, in `seyali-admin sandbox status` and when
the console starts. A provider on the console's port, or on port 80 or 443 that runs need for websites, is not
protected; status shows a note for it. A run is never given the 20 ports that hold a protected port. Protecting a
port only leaves it out of the connect rules, so it costs no extra rules or start time (measured: about 55,750
Landlock rules and 60 ms to start a run, with or without protected ports). It needs Landlock ABI 4, like the rest
of the port rules.

Serve a self-hosted model on loopback only (for example `--host 127.0.0.1`), never on `0.0.0.0` or a public
address, and give it a long random API key (for example `openssl rand -hex 32`) that only the console knows. Then a
run cannot reach it, and nobody who could reach it has the key.

**Turning it on.** At start the console probes the host with `seyali-sandbox probe`, which tries a real sandbox:
the filter, the supervisor answering a signal inside and refusing one outside, a pidfd handed over, and Landlock. If
the probe succeeds, the launcher matches the checksum `prepare` recorded, the console has a cgroup for runs, and
nobody has chosen yet, **Security › Cloud sandbox** turns on and stays on. While it is on but the host cannot run it
(Landlock missing or older than ABI 3, the launcher missing, changed since `prepare` or built from an older
`seyali-sandbox.c`, or no cgroup for runs), cloud Automations fail with the reason and cloud handoff keeps sessions
on their Macs (`sandbox_unavailable`); nothing runs unsandboxed. An owner or admin may turn it off. The Security and
Computers pages show the state, the Landlock ABI, the toolbox and the protected ports; `seyali-admin sandbox status`
prints the rest on the host. On a host whose service manager delegates no controllers, its cgroup, limit and port
lines read:

```
Cgroups: folders in /sys/fs/cgroup/seyali, controllers: none
Limits per run:
  memory 4096 MB: the supervisor polls the run's memory and stops its largest process, because the memory controller is not delegated
  tasks 512: the supervisor counts the run's threads at each fork, because the pids controller is not delegated
  CPU 200%: not limited, because the cpu controller is not delegated
  IO weight 50: not weighted, because the io controller is not delegated
  disk 20480 MB and 1000000 files: the supervisor sums the run's folders every few seconds
  largest file 16384 MB: RLIMIT_FSIZE
Ports: each run gets 20 of the ports 20000 to 29999, may bind only those and ephemeral ports, and cannot connect to other runs' ports
Protected ports: runs cannot connect to these ports on any address
  5432 (SEYALI_SANDBOX_PROTECTED_PORTS)
  8001 (provider seyali-cyber, platform provider seyali-cyber)
  20241 (cloudflared)
```

With controllers delegated, a limit reads `cgroup memory.max`, `cgroup pids.max` and so on.

The sandbox needs Linux 6.2 or later (Landlock ABI 3) with `landlock` in `/sys/kernel/security/lsm`, cgroup v2,
and `gcc` on the host for `prepare`; Ubuntu 24.04 has ABI 4. The file rules behave the same on every ABI from 3 up,
and the tests run each check at the machine's own ABI and as ABI 4 and 3.

**The toolbox.** Runs cannot use `apt`, and the system's Python has no `pytest`. The toolbox is a read-only set of
tools every run shares, prepared once on the host without root:

```bash
SEYALI_ADMIN_DB=/var/lib/seyali/seyali-admin.db node bin/seyali-admin.ts sandbox prepare
```

It first compiles `seyali-sandbox` into `<toolbox>/libexec/` with the host's `gcc`
(`-O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 -fPIE -pie`) and records the SHA-256 of
the binary and of the source in the toolbox manifest; the console refuses to sandbox with a launcher that does not
match them. Then it downloads uv from PyPI and checks it against the checksum PyPI publishes, installs a uv-managed CPython 3.12
with `pip`, `pytest` and `uv`, and installs the current Node.js LTS from nodejs.org after checking it against the
release's `SHASUMS256.txt`. It needs `pypi.org`, `files.pythonhosted.org`, `releases.astral.sh` and `nodejs.org`;
behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`. `SEYALI_TOOLBOX_NODE_VERSION` and
`SEYALI_TOOLBOX_UV_VERSION` pin versions. Run it again to update, while no cloud run is active, since it
replaces the tools in place; the console picks the toolbox up for the next run without a restart. To add tools, pass `--hook script` (repeatable): each script runs after the built-in
tools with `SEYALI_TOOLBOX` set and the toolbox on `PATH`, and anything it puts in `$SEYALI_TOOLBOX/bin` is on
every run's `PATH`.

Inside a run, `PATH` is the run's own `~/.venv/bin` and `~/.local/bin`, then the toolbox, then `/usr/local/bin`,
`/usr/bin`, `/bin`. On first use the run gets its own virtual environment in `~/.venv` that sees the toolbox's
packages, so `python -m pytest` works and `pip install` and `uv pip install` install into the run's home.
`npm install -g` installs into `~/.local`. Proxy and certificate variables set for the console pass through.

| Variable | Meaning |
| --- | --- |
| `SEYALI_SANDBOX_TOOLBOX` | Where the toolbox lives, default `seyali-toolbox` next to the database |
| `SEYALI_SANDBOX_PYTHON` | Python 3 that `prepare` uses to unpack wheels, default `/usr/bin/python3` |
| `SEYALI_SANDBOX_CC` | C compiler that `prepare` builds the launcher with, default `gcc` |
| `SEYALI_SANDBOX_FILE_SIZE_GB` | Largest file a run may write, default 16 |
| `SEYALI_SANDBOX_MEMORY_GB` | Memory per run, default 4 |
| `SEYALI_SANDBOX_CPU_PERCENT` | CPU per run, in percent of one core, default 200 |
| `SEYALI_SANDBOX_TASKS` | Processes and threads per run, default 512 |
| `SEYALI_SANDBOX_IO_WEIGHT` | IO weight per run (1 to 10000), default 50 |
| `SEYALI_SANDBOX_DISK_GB` | Disk per run, summed over its folders, default 20 |
| `SEYALI_SANDBOX_DISK_FILES` | Files and folders per run, default 1000000 |
| `SEYALI_SANDBOX_PORT_BASE` | First of the 10000 ports runs get 20 each of, default 20000 |
| `SEYALI_SANDBOX_CGROUP_PARENT` | A cgroup v2 folder for runs' cgroups, on a host without a systemd user manager |
| `SEYALI_SANDBOX_PROTECTED_PORTS` | Ports and ranges runs may not connect to, such as `5432,9000-9010`; model providers on this host are added for you |

**Security scanners.** `sandbox/hooks/security-scanners.sh` adds the scanners that security scans (see Shared
library) run in the sandbox:

```bash
SEYALI_ADMIN_DB=/var/lib/seyali/seyali-admin.db SEYALI_SEMGREP_RULES_LICENSE=accept \
  node bin/seyali-admin.ts sandbox prepare --hook sandbox/hooks/security-scanners.sh
```

Leave out `SEYALI_SEMGREP_RULES_LICENSE=accept` to skip the Semgrep Rules (see the licence below). The hook
installs, all pinned:

| Tool | Version | Checked with |
| --- | --- | --- |
| semgrep, in its own virtual environment under `semgrep/venv`, also as `osemgrep` | 1.190.0 | `uv pip install --require-hashes` against `sandbox/hooks/semgrep-requirements.txt`, which pins semgrep and all 66 dependencies with every file's SHA-256 |
| Semgrep Rules, `semgrep/semgrep-rules` at `bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3` | about 1,100 rule files | SHA-256 of the archive, pinned in the hook |
| gitleaks, Linux x64 and arm64 | 8.30.1 | SHA-256 pinned in the hook, and the release's `checksums.txt` must list the same |
| osv-scanner, Linux x64 and arm64 | 2.8.1 | SHA-256 pinned in the hook, and the release's `SHA256SUMS` must list the same |
| OSV vulnerability databases for PyPI, npm, Go, Maven, crates.io, RubyGems, Packagist, NuGet, Pub and Hex (about 310 MB) | the day's export | the MD5 the storage server sends, and a zip integrity test |

Of the Semgrep Rules it keeps only rule files under `security/` folders for Python, JavaScript, TypeScript, Go,
Java, Ruby, PHP, C, generic secrets, Dockerfile, Terraform and GitHub Actions, and every Swift rule, with the
licence file. `SEYALI_OSV_ECOSYSTEMS` (space-separated) changes which databases it downloads. It needs `curl`,
`sha256sum` and `tar` on the host and reaches `pypi.org`, `files.pythonhosted.org`, `github.com`,
`release-assets.githubusercontent.com`, `codeload.github.com` and `osv-vulnerabilities.storage.googleapis.com`.

In `$SEYALI_TOOLBOX/bin` it puts:

- `semgrep` and `osemgrep`, wrappers that set `SEMGREP_SEND_METRICS=off` and `SEMGREP_ENABLE_VERSION_CHECK=0`,
  always pass `--metrics=off --disable-version-check` (and `--experimental` for `osemgrep`), need a `--config`
  that is a local file or folder (or `-e`), and refuse `ci`, `login`, `publish` and other commands that talk to
  semgrep.dev.
- `gitleaks`, the release binary. It makes no network calls.
- `osv-scanner`, a wrapper that always runs `scan source --offline --offline-vulnerabilities` with
  `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` set to the toolbox databases, and refuses `--download-offline-databases`,
  `fix`, `update` and image scans. The databases are only read, so the read-only toolbox suits them.

The wrappers keep the scanners offline in any run, and security scans also run with `"network": "none"`, where the
launcher's seccomp filter refuses every new socket on any Landlock ABI. Other cloud runs keep an open network (see
below). Running the hook again is safe: it
skips what is installed at the pinned version and downloads fresh OSV databases, so refresh them by running
`sandbox prepare` with the hook again (weekly, for example), while no cloud run is active. `sandbox status` lists
the scanners in the toolbox and the date of the OSV databases.

**Semgrep Rules licence.** The rules in `semgrep/semgrep-rules` are under the Semgrep Rules License v1.0, not an
open source licence. It allows using the rules "only for your own internal business purposes" and does not allow
distributing them or "making them available to others as a service". Scanning your organization's own code on its
own console fits that; this repository therefore does not include the rules, and the hook downloads them only when
the person running it sets `SEYALI_SEMGREP_RULES_LICENSE=accept`, which accepts the licence for their
organization. Do not offer a console with the Semgrep Rules to people outside your organization, for example as a
hosted scanning service. The skill's own rules (MIT) always run, with or without them.

The launcher's policy can set `"network": "none"`: then the seccomp filter refuses every `socket` call (socket pairs
still work), so the command reaches no network, TCP or UDP, on any Landlock ABI. Security scans use it.

**What it does not cover.** Every run is still the console's Unix user on the host's kernel, so:

- A kernel bug reachable from inside a run escapes the sandbox; a virtual machine per run would contain it.
- A run can see the host's process list: the ids, names, command lines, states, cgroups and memory use of every
  process in `/proc`, the listening sockets in `/proc/net`, and other runs' cgroup statistics under `/sys`. Hiding
  them needs a PID or mount namespace (`hidepid`), which needs root or user namespaces.
- File names and sizes outside the sandbox can be probed with `stat`, though not read or listed. `inotify` can watch
  any folder whose path a run knows and so learn the names of the files another run creates there and when:
  Landlock does not cover it, and its path is a pointer the supervisor cannot read. Runs' folder names are random,
  but other runs' command lines often show them.
- A run may open another run's terminal under `/dev/pts`, which the same user owns, and read or write it; runs need
  `/dev/pts` for their own terminals. Pushing input with `TIOCSTI` is refused.
- The network is open: runs reach the console for models and the internet for packages, and they can reach any
  service listening on the host's loopback except the protected ports. Ports are separated and protected only for TCP, only with Landlock ABI 4, and not for
  ephemeral ports: a cloud engine listens on one, and needs its own password, which only it can read. UDP is not
  separated.
- Without the `cpu` and `io` controllers there is no CPU limit or IO weight; without `memory` and `pids` the
  supervisor's checks stand in, as above, and are looser than the kernel's. Disk use is checked every 5 seconds, so
  a run can pass its disk limit by what it writes in that time, one file at most `SEYALI_SANDBOX_FILE_SIZE_GB` each.
- Side channels between runs on the same CPUs, such as caches and timing, are not addressed.
- `/dev/shm` is not available, so Python's `multiprocessing` locks fail inside a run.
- The probe warns when `kernel.yama.ptrace_scope` is 0. Landlock and the filter keep runs from tracing processes
  outside their own run either way, but set it to 1 or more.

For stronger isolation an administrator of the host can add the service user to the `kvm` group, so each run gets
its own virtual machine as the desktop's sandbox does (`packages/sandbox-microsandbox`), or give each run its own
Unix user.

## Slack

Off by default. When an owner or admin turns it on under **Security › Slack**, members mention the Seyali app in a
channel, or message it directly, and the console starts a cloud run as that member and replies in the thread with
the result. Requests and results pass through Slack, which is outside your infrastructure.

- The console connects out to Slack with Socket Mode, so it needs no public address. It needs an app-level token
  (`xapp-`, scope `connections:write`) and a bot token (`xoxb-`) with `app_mentions:read`, `chat:write`,
  `im:history` and `users:read.email`, subscribed to the `app_mention` and `message.im` events.
- The Slack user is matched to a member by email. Anyone else is turned away, and so are bot messages.
- Runs go through the cloud worker, so they get the member's models, budgets, DLP and agent rules. Without a
  running worker the bot says so instead of starting anything.
- Every delivery is acknowledged; an event Slack delivers twice is handled once. Starts and refusals are audited.

## Artifacts

Artifacts are interactive views an agent builds in chat. The agent calls `prepare_app` for a starter, then
`create_app` with one React module (TSX that `export default`s a component), optional CSS, and a plain text
fallback. Later it uses `read_app` and `update_app`, which needs the current revision id so two edits cannot
overwrite each other. Every revision is kept.

- **Build.** The console bundles the module with React and the MCP Apps bridge into one HTML page with esbuild:
  inline script and styles, no external files, and a policy that blocks network requests. The module may import
  only `react`, `react-dom` and `@modelcontextprotocol/ext-apps`. A page over 1.5 MiB, or a build over 30 seconds,
  is refused. Build errors go back to the agent with file positions so it can fix them. The component receives
  `callTool(name, args)` and `storage` (`read`, `insert`, `update`, `remove`, `available`).
- **Serving.** Each artifact is its own MCP server at `/mcp/agent/connections/<app id>`, listed for the desktop in
  `openwork://connect/mcp-servers/index.json` and `/api/den/v1/mcp-apps`. Its `open_app` tool points at the page
  (`text/html;profile=mcp-app`). The desktop connects to it directly; the engine never sees it, so the agent
  rules need no change.
- **Sharing.** Each artifact lives in its own private library plugin. Its owner shares it from the desktop app with
  people, groups, or everyone. The organization link (`/artifacts/<app id>`) opens it in a browser for signed-in
  members who already have access; others are refused, and visitors who are not signed in go to sign-in first.
  There are no public links or sites.
- **Saved data.** An artifact can declare up to 8 collections of typed fields. Rows are read and written through
  the artifact's `storage_read` and `storage_write` tools, or by the agent with `read_app_data` and
  `write_app_data`. The console checks every value against its field, and enforces each collection's `personal`
  scope and `creator` edit rule. Limits: 16 KB per row, 10,000 rows and 20 MiB per artifact. Rows follow the
  owner's retention: under zero data retention nothing is read or saved, and the retention run removes rows
  older than the owner's transcript period unless a legal hold covers the owner.
- **Connector tools.** An artifact can declare tools bound to a connector tool as `connector:<connector id>/<tool
  name>`. The console reads the tool's schema when the artifact is built, and each call runs as the person using
  the artifact, with their access and key, through the same domain checks as other connector calls. Tools that can
  change data ask for approval in the desktop app. Workflow and API tools are refused.
- **Admin.** Library managers see every artifact on the **Artifacts** page, with its owner, audience, revisions
  and saved rows, and can delete one. Deleting removes its revisions and saved data at once.

In the browser, the page answers the artifact's tool calls through the console with the visitor's session and asks
before any tool that can change data. It does not support opening links, downloads, display modes, or messages to
the chat.

## Compliance

- **Transcripts** are stored per request unless zero data retention applies, and deleted after their retention
  period unless a legal hold covers the member or everyone. Turning on organization zero data retention deletes
  stored transcripts at the next retention run (hourly, or Data & compliance › Apply retention now).
- **SIEM streaming.** Audit events, usage, and (when chosen) transcripts are queued and posted every 30 seconds
  as NDJSON, oldest first, at least once, signed like the DLP hook. A failed batch stays queued.
- **Audit log.** Every admin change, sign-in, refusal, compliance read, and SCIM change, kept for at least 180
  days and exportable as CSV or NDJSON. CSV exports neutralize cells that a spreadsheet would read as formulas.

## Vetted access for cyber models

Some models, such as `seyali-cyber`, are strong enough at offensive security work that ParaFrames offers them only
to security teams it has vetted, the way trusted-access programs for cyber models work. An owner marks those models
vetted-access only. Seyali Guard then serves them only to people a cyber reviewer approved, on top of every other
model rule. A company applies through one of its members, names the people who need access, and accepts the
acceptable use policy in [`src/data/cyber-aup.md`](src/data/cyber-aup.md).

### Make yourself the reviewer and restrict the model

```bash
seyali-admin cyber reviewer add you@paraframes.org   # give the Cyber reviewer role to one named person
seyali-admin cyber restrict seyali-cyber             # serve seyali-cyber only to approved people
seyali-admin cyber status                            # restricted models, reviewers, applications waiting
```

In the console, an owner does the same under **Roles** (assign the built-in **Cyber reviewer** role to a member)
and **Agent & models** › **Vetted access** (list the models, one per line, and save). Owners and admins do not hold
`cyber.review` by default. Only an owner can give it, only to named people, not groups, and only an owner can
change the list of restricted models, how long access lasts, or the monitoring thresholds. Reviewers cannot decide
an application they submitted or are named in, so add a second reviewer before you apply for yourself.

### Internal groups

Your own staff don't apply. An owner lists internal groups per restricted model, and their members use it
without an application, on top of every other model rule. Leaving the group, or removing the group from the
list, ends access on the next request. Add the group before you restrict the model, so nobody inside loses access.

```bash
seyali-admin cyber internal add seyali-cyber "Security team"     # members of the group use seyali-cyber
seyali-admin cyber internal remove seyali-cyber "Security team"
```

In the console it's the **Internal groups** list under **Agent & models** › **Vetted access**. Internal use is
monitored like any other model use in Usage, not in the review queue, since there is no grant to review.

### The flow

1. **Apply.** A member signs in to the console and opens **Vetted access** (`/#vetted-access`). The desktop apps
   can use the same API at `/seyali/v1/vetted-access` with the member's Seyali key. The form asks for the legal
   company name and website, the country of incorporation and the applicant's country, a named security lead
   (name, role, work email), the use case (up to 4,000 characters), the systems in scope with an attestation that
   the company owns them or may test them, the people who need access (members, or emails to invite), the models,
   and acceptance of the acceptable use policy. The console records the policy version and its SHA-256.
2. **Automatic checks.**
   - *Embargoed places.* An application naming a place under comprehensive US sanctions, for the company or the
     applicant, is refused at once with a neutral message and is not stored. The list lives in
     [`src/data/embargoed-regions.json`](src/data/embargoed-regions.json) with a note on when to review it.
   - *Domain ownership.* The applicant adds a TXT record `_seyali-verify.<domain>` with the value shown, then
     checks it. The applicant or a reviewer can check again at any time; a record that disappears un-verifies the
     domain. The security lead and everyone listed must have an email at that domain.
3. **Review.** Cyber reviewers see **Cyber review**, with a badge counting applications waiting. Each application
   shows its answers, the automatic checks and the checklist below. A reviewer can **approve** (every checklist
   item and a verified domain are required, and the reviewer picks who on the list gets access), **reject** with a
   reason the applicant sees, or **ask for more information**, after which the applicant edits and resubmits. A
   resubmission clears the checklist. The console has no email sending, so applicants see their status and the
   reviewer's message on the Vetted access page.
4. **Access.** Approval creates one grant per person per model, lasting 365 days by default. In the last 30 days
   before it ends, and up to 30 days after, the holder renews it on the Vetted access page by confirming that the
   authorization still stands, that the use case has not changed, and the current policy. A reviewer revokes one
   person's grant or a whole application at any time, and Guard refuses the next request.

### The reviewer's checklist

| Item | What to check |
| --- | --- |
| Company verified | The legal name appears in a company registry or official filing for the country given, and the website belongs to that company. |
| Security lead verified | The named person holds that role at the company, for example on the company site or a professional profile, and answers at the work email. |
| Screened against sanctions lists | Search the company, the security lead and every listed person on OFAC Sanctions List Search (linked from the checklist). The console records who ticked it and when. It never sends names to a sanctions service itself. |
| Use case acceptable | The work is defensive and on systems the company owns or is authorized to test, and nothing in it exposes the model to the company's customers or other third parties. |

### How Guard enforces it

- A restricted model without an active grant gets `403` with code `vetted_access_required` and a message that says
  how to apply, renew, or that access was revoked. The normal allow, block and Premium rules still apply first.
- Guard's `/v1/models` and the desktop model list hide restricted models from people without a grant, because a
  model in those lists is one the app offers to run. The Vetted access page lists them as "Requires approval".
- Grants are read from the database on every request, with no cache, so a revocation or expiry takes effect on the
  next request.
- The security-scan skill's model gate uses the same check, so scans limited to `seyali-cyber` follow the grant.

### What is monitored and what is not

For each grant, reviewers see requests, tokens in and out, days active, security scans run, when it was last used,
and the number of distinct network addresses in the last 7 days. These come from Guard's existing usage records
(model, tokens, status) and the scan audit entries, plus one keyed hash per address per day, deleted after 14 days.
Two flags mark a grant for a closer look: more requests in 24 hours than the spike factor times the 7-day daily
average (default 5 times, from 50 requests), and more distinct addresses in 7 days than the limit (default 5).

The program never stores prompts, responses, file names or scan findings. For members under zero data retention
nothing else does either: `test/cyber-access.test.ts` searches every table for a prompt, a file name and a reply
after a request and finds none. Grants, approvals, rejections, requests for information, checklist ticks, DNS
checks, renewals and revocations are all in the audit log.

### API

Member endpoints, under `/api/v1/vetted-access` with a console session and `/seyali/v1/vetted-access` with a
Seyali key: `GET /` (models, own applications and grants, policy text, countries), `POST /applications`,
`PUT /applications/:id`, `POST /applications/:id/verify-domain`, `POST /grants/:id/renew`.

Reviewer endpoints, under `/api/v1/cyber-review`, need `cyber.review`: `GET /summary`,
`GET /applications?status=`, `GET /applications/:id`, `POST /applications/:id/verify-domain`,
`PUT /applications/:id/checklist`, `POST /applications/:id/approve`, `POST /applications/:id/reject`,
`POST /applications/:id/request-info`, `POST /applications/:id/revoke`, `GET /grants`, `POST /grants/:id/revoke`.

## Customers on the public host

ParaFrames runs one console for its own organization on the internal host and for customers on
`seyali.canoe-ai.com`. How organizations are kept apart, which settings are the platform's and which each
organization's, plans, accounts, Apple's notifications and Cloudflare's limits are in
[docs/tenancy.md](docs/tenancy.md). Without `SEYALI_PUBLIC_HOST` the console serves one organization as before;
unsetting it is the kill switch.

These steps set it up on a host without root, where the console already runs as a systemd user service behind
Caddy and Tailscale for the internal host. The internal host does not change.

### 1. Firebase

In the Firebase console, in the project ParaFrames already has:

1. **Project settings › Your apps › Add app › Web.** Note `apiKey`, `authDomain` (`<project>.firebaseapp.com`) and
   `projectId`. No Firebase Hosting is needed.
2. **Authentication › Sign-in method.** Turn on **Email/Password** with **Email link (passwordless sign-in)** and
   leave the password half off. Turn on **Google**. Turn on **Apple**; it needs the Services ID, Team ID, Key ID and
   private key from the Apple steps below, so you can come back to it. Firebase shows the return URL,
   `https://<project>.firebaseapp.com/__/auth/handler`, which Apple needs. Phone and anonymous sign-in can stay on for
   other apps in the same project: the console accepts only email links, Google and Apple (`SEYALI_FIREBASE_PROVIDERS`).
3. **Authentication › Settings › Authorized domains.** Add `seyali.canoe-ai.com`. Remove `localhost` once you are
   done testing.
4. **Authentication › Settings › User account linking.** Keep "Link accounts that use the same email".
5. **Authentication › Templates › Email address sign-in.** Set the sender name to Seyali.
6. In Google Cloud, **APIs & Services › Credentials**, restrict the browser key to the website
   `https://seyali.canoe-ai.com/*` and to the Identity Toolkit and Token Service APIs. The console sends invites
   with the same key and that referrer.

### 2. Apple

At developer.apple.com, **Certificates, Identifiers & Profiles**. Web sign-in with Apple goes through Firebase,
and Firebase needs four things from Apple: a Services ID, your Team ID, and a key with its Key ID. Nothing on the
console itself needs them; the console only needs the identifiers notifications are addressed to.

1. **Identifiers.** The list opens on App IDs, so it shows the iPhone app's App ID (listed as iOS) and nothing else;
   that is expected. Open it and turn on **Sign in with Apple**, as **Enable as a primary App ID**. Under its
   **Edit** button, set **Server-to-Server Notification Endpoint** to
   `https://seyali.canoe-ai.com/v1/apple/notifications`, and save.
2. **Identifiers › + › Services IDs.** The Services ID is the web counterpart of the App ID, and you create it here:
   choose **Services IDs** (not App IDs) after **+**, give it a description and an identifier such as
   `com.paraframes.seyali.web`, and register it. It appears in the list once you pick **Services IDs** in the filter
   at the top right. Open it, turn on **Sign in with Apple**, **Configure**: primary App ID from step 1, domain
   `<project>.firebaseapp.com`, return URL `https://<project>.firebaseapp.com/__/auth/handler` (Firebase shows it
   when you turn Apple on). Save, then **Continue** and **Save** again.
3. **Keys › +.** Name it, tick **Sign in with Apple**, **Configure** it with the primary App ID, and register it.
   Download the `.p8` file: Apple offers it once. Note the Key ID beside it, and the Team ID at the top right of the
   page.
4. In Firebase, **Authentication › Sign-in method › Apple**: Services ID from step 2, and under **OAuth code flow
   configuration** the Team ID, Key ID and the contents of the `.p8` file.
5. **Services › Sign in with Apple for Email Communication.** Add `noreply@<project>.firebaseapp.com` (or the
   sender in your Firebase email template) so sign-in links reach private relay addresses.

`SEYALI_APPLE_CLIENT_IDS` lists the Services ID and the App ID: the audiences Apple's notifications carry. The
iPhone app's own Sign in with Apple, if it adds one, needs only the App ID.

### 3. The console

Add to the console service's environment file (for example `~/.config/seyali/console.env`, read with
`EnvironmentFile=` in its unit), then restart it:

```bash
SEYALI_PUBLIC_HOST=seyali.canoe-ai.com
SEYALI_INTERNAL_HOST=seyali-admin.internal.paraframes.org
SEYALI_TRUST_CLOUDFLARE=1
SEYALI_FIREBASE_PROJECT_ID=<projectId>
SEYALI_FIREBASE_API_KEY=<apiKey>
SEYALI_FIREBASE_AUTH_DOMAIN=<project>.firebaseapp.com
SEYALI_INTERNAL_DOMAINS=canoe-ai.com,intern.paraframes.org,guest.paraframes.org,paraframes.org
SEYALI_APPLE_CLIENT_IDS=com.paraframes.seyali.web,<the iPhone app's bundle id>
HOST=127.0.0.1
PORT=8787
```

Keep `HOST=127.0.0.1`: Caddy and `cloudflared` both reach the console on loopback, and nothing else should.

`SEYALI_INTERNAL_DOMAINS` sends people with those addresses from the public sign-in page on to the internal host
(docs/tenancy.md, "ParaFrames staff on the public host"). They then sign in there with single sign-on, which admits
only the internal organization's allowed domains: on the internal host, **Security › Company domains**, list the same
four. If one is missing, the console says so in its log at start.

The first start migrates: it copies the database to `<SEYALI_ADMIN_DB>.pre-tenancy-<timestamp>.bak`, logs where,
creates `seyali-platform.db` and the `seyali-orgs` folder next to it, and makes ParaFrames the internal
organization: every table gets an `org_id` column set to ParaFrames' organization, and no row is otherwise
changed. Every key, session and desktop sign-in keeps working.
Check it:

```bash
journalctl --user -u <console unit> | grep 'Tenancy migration'
set -a; . ~/.config/seyali/console.env; set +a
node bin/seyali-admin.ts orgs list
node bin/seyali-admin.ts platform staff add you@paraframes.org
```

`orgs list` shows `org_seyali internal enterprise active` and the member count. `platform staff add` gives a
member of the internal organization `platform.manage`, for the **Customers**, **Platform models** and **Platform
audit** pages. Back up `seyali-platform.db` and `seyali-orgs/` with the main database from now on.

### 4. Caddy

No change. Caddy keeps serving the internal host over Tailscale. It must pass the original `Host` header, which
`reverse_proxy` does unless a `header_up Host` line changes it: the console answers 421 to any host name it does not
serve.

### 5. Cloudflare Tunnel

`canoe-ai.com` must be a zone in the Cloudflare account. Install `cloudflared` for your user, and create the tunnel:

```bash
mkdir -p ~/.local/bin
curl -fsSLo ~/.local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x ~/.local/bin/cloudflared
cloudflared tunnel login
cloudflared tunnel create seyali
cloudflared tunnel route dns seyali seyali.canoe-ai.com
```

`tunnel login` opens a browser to pick the zone and saves `~/.cloudflared/cert.pem`; `tunnel create` writes
`~/.cloudflared/<tunnel id>.json`. Write `~/.cloudflared/seyali.yml`:

```yaml
tunnel: <tunnel id>
credentials-file: /home/<user>/.cloudflared/<tunnel id>.json
ingress:
  - hostname: seyali.canoe-ai.com
    service: http://127.0.0.1:8787
    originRequest:
      connectTimeout: 10s
      keepAliveTimeout: 90s
  - service: http_status:404
```

Leave `httpHostHeader` unset, so `cloudflared` passes `Host: seyali.canoe-ai.com` through: the console picks the
public host by it. The last rule answers 404 to any other host name. Run it as a user service,
`~/.config/systemd/user/cloudflared-seyali.service`:

```ini
[Unit]
Description=Cloudflare Tunnel for seyali.canoe-ai.com
After=network-online.target

[Service]
ExecStart=%h/.local/bin/cloudflared --no-autoupdate tunnel --config %h/.cloudflared/seyali.yml run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now cloudflared-seyali
loginctl enable-linger "$USER"
```

`enable-linger` keeps user services running after you log out; if the host refuses it, an administrator runs it
once for your user. In the Cloudflare dashboard, set **SSL/TLS** to Full (the tunnel is encrypted end to end) and
leave caching at its defaults: the console's responses are not cached.

### 6. Check it

```bash
curl -s https://seyali.canoe-ai.com/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://seyali.canoe-ai.com/staff/api/orgs
```

The first answers `{"ok":true}`, the second `404`. Then sign up at `https://seyali.canoe-ai.com/account/sign-in`
with an email link, Google and Apple, create a personal workspace, and sign in from the desktop app with the
console URL `https://seyali.canoe-ai.com`. The new organization appears under **Customers** on the internal host.
Apple's notifications show as `apple.*` entries in **Platform audit**.

To turn customers off, remove `SEYALI_PUBLIC_HOST` and restart the console; stop the tunnel with
`systemctl --user stop cloudflared-seyali`.

## Tests

```bash
pnpm --filter @openwork/seyali-admin test
```

The tests run the whole service in memory against a fake upstream, DLP service, SIEM, and identity provider.
`test/handoff-engine.test.ts` moves a real engine session to the cloud and back; it runs when
`SEYALI_HANDOFF_ENGINE` names a `seyali` binary whose model hosts include `127.0.0.1` (build one with
`make cli SEYALI_MODEL_HOSTS=127.0.0.1`), and is skipped otherwise. `test/sandbox.test.ts` checks the launcher on
this machine's kernel and as Landlock ABI 4 and 3, and `test/sandbox-isolation.test.ts` runs two sandboxes and
a console process side by side: signals and the other process calls across them, pid reuse, a fork bomb, a memory
hog, a disk fill, ports, cleanup when a run ends or its supervisor dies, and the supervisor's overhead. Both build
the launcher with `gcc` into the temporary folder, need a cgroup v2 folder they may write (their own cgroup, or
`SEYALI_SANDBOX_TEST_CGROUP_PARENT`), and are skipped where any of that, or Landlock, is missing.
`test/sandbox-engine.test.ts` moves a session to a sandboxed cloud engine and runs a sandboxed cloud Automation,
where the agent runs `pytest`, is refused a file outside its folder, and installs local wheels with `pip` and `uv`;
it also needs `SEYALI_SANDBOX_TOOLBOX` naming a toolbox made with `seyali-admin sandbox prepare`.
`test/security-scan.test.ts` runs the console's scan runner against fake scanners, drives the `sh` client's
`next`, `triage`, `note` and `report` subcommands, adds the skill through the Library and reads every file back over MCP, and
installs it with the desktop's own skill-folder code when `apps/server` is built, then lists it in a `seyali` engine
when `SEYALI_ENGINE` (or `dist/seyali/cli/linux-x64/seyali`) exists. `test/security-scan-e2e.test.ts` uploads a
project with the client to a running console, scans it in the sandbox with the toolbox's scanners, and checks
that nothing is left on the console's disk, in memory or in the database, that results expire, the access, size and
one-at-a-time limits, and that a no-network sandbox refuses sockets. It needs `SEYALI_SANDBOX_TOOLBOX` naming a
toolbox prepared with the security scanners hook, and is skipped otherwise.
`test/report-command-engine.test.ts` runs `/report` in a real engine against a stand-in for `seyali-cyber` that refuses
any request for more than 1,024 output tokens, and checks that the report is written in separate small appends,
that every step ran on `seyali-cyber`, and that a member without cyber access neither sees nor runs the command. It
needs `SEYALI_REPORT_ENGINE` naming a `seyali` binary and `SEYALI_REPORT_CONSOLE_HOST` naming a host that binary
allows as a model host and that resolves to `127.0.0.1` (for the default build, add a
`*.internal.paraframes.org` name to `/etc/hosts`), and is skipped otherwise.
`test/tenancy.test.ts`, `test/tenancy-matrix.test.ts`, `test/account.test.ts`, `test/apple.test.ts` and
`test/cloudflare.test.ts` cover organizations and the two hosts: the migration of a database with a row in every
table, the route matrix across two organizations, Firebase and Apple tokens signed with keys made in the test,
and the keepalives and limits Cloudflare needs.
`test/electron-runner.test.ts` drives the desktop app's own session runner (`apps/desktop/electron`) against the
console; it needs the desktop's runner packages built, which `npm run test:electron-runner` does first, and is
skipped by `test` when they are not.
