# Customers, organizations and the two host names

ParaFrames hosts one console for its own people and for customers. Customers never run it themselves. This page
says how organizations are kept apart, which settings belong to the platform and which to each organization, how
the existing database moves over, and what Cloudflare, Firebase and Apple need.

## The switch

`SEYALI_PUBLIC_HOST` turns the customer platform on. Unset, the console serves one organization exactly as before:
no platform database, no organization files, no account pages, no staff area, no Apple endpoint. Unsetting it again
is the kill switch: customers stop being served at once, ParaFrames' own organization carries on, and nothing is
deleted.

| Variable | Meaning |
|---|---|
| `SEYALI_PUBLIC_HOST` | The customers' host name, `seyali.canoe-ai.com`. Unset keeps one organization. |
| `SEYALI_INTERNAL_HOST` | ParaFrames' own host name, `seyali-admin.internal.paraframes.org`. Required with the public one, and different from it. |
| `SEYALI_PLATFORM_DB` | The platform database. Default `seyali-platform.db` next to `SEYALI_ADMIN_DB`. |
| `SEYALI_ORGS_DIR` | One database file per customer organization. Default `seyali-orgs` next to `SEYALI_ADMIN_DB`. |
| `SEYALI_TRUST_CLOUDFLARE` | `1` reads the client address from `CF-Connecting-IP` on the public host, for requests from loopback only. |
| `SEYALI_FIREBASE_PROJECT_ID`, `SEYALI_FIREBASE_API_KEY`, `SEYALI_FIREBASE_AUTH_DOMAIN` | Customer sign-in. Without all three the sign-in page answers 503. |
| `SEYALI_FIREBASE_PROVIDERS` | The Firebase sign-in providers the console accepts, comma-separated. Default `password,google.com,apple.com`: email links, Google and Apple. |
| `SEYALI_INTERNAL_DOMAINS` | Email domains of ParaFrames' own people, comma-separated, matched exactly: `canoe-ai.com,intern.paraframes.org,guest.paraframes.org,paraframes.org`. A verified sign-in on the public host with one of them goes on to the internal host. |
| `SEYALI_APPLE_CLIENT_IDS` | The Services ID and the App ID that Sign in with Apple notifications are addressed to, comma-separated. |

## Two hosts

The console reads the `Host` header of every request and refuses (421) any name that is neither host. The one
exception is `GET /healthz`, which answers `{"ok":true}` and nothing else on any name, for local health checks. It
lets the public host's origin read the answer (`Access-Control-Allow-Origin`, and `Access-Control-Allow-Private-Network`
on the preflight), so the staff page below can check that the internal host is reachable; no other origin.

- **Internal host**, over Tailscale and Caddy as today. ParaFrames' own organization with every page it had, its
  single sign-on, and the staff area at `/staff/api/*` for people holding `platform.manage` or `cyber.review`.
  Customer keys mean nothing here. With `SEYALI_TRUST_CLOUDFLARE=1`, a request that carries a `CF-Ray` header is
  refused, so the internal organization is never served through Cloudflare.
- **Public host**, through Cloudflare Tunnel. Sign-up and sign-in (`/account/*`), each customer organization's
  console and APIs, and `POST /v1/apple/notifications`. The staff area, the internal organization's keys and
  sessions, and its single sign-on routes all answer 404 here, as if they did not exist.

## How organizations are kept apart

Each customer organization has its own SQLite database file, `seyali-orgs/<org id>.db`, with the console's full
schema. ParaFrames' own organization is the existing `SEYALI_ADMIN_DB`. A small platform database holds what spans
organizations:

| Platform table | Holds |
|---|---|
| `organizations` | id, name, kind (`internal`, `customer`, `personal`), plan, status (`active`, `suspended`, `deleted`), reason, created, deleted, purge and purged times |
| `users` | one row per person across organizations: email, Firebase uid, Apple `sub`, whether their Apple relay address takes mail, deletion and purge times |
| `memberships` | which user is which member in which organization |
| `credential_routes` | the SHA-256 of each customer key, session and desktop sign-in code, and the organization it belongs to |
| `providers` | model providers ParaFrames offers to customers, with their keys |
| `audit`, `siem_outbox` | the platform audit: organizations created, suspended, deleted, purged, plan changes, staff actions, sign-ins, Apple notifications |
| `account_sessions`, `rate_limits`, `apple_events` | sign-in page sessions, rate limit counters, Apple notification ids already handled |

A request on the public host carries a key, a session cookie or a sign-in code. The console hashes it, looks up the
organization in `credential_routes`, and hands the request to that organization's app, which was built with that
organization's database handle and nothing else. Every query an organization's code runs goes to its own file, so
there is no `WHERE org_id = ?` to forget: org A's code has no handle on org B's rows. Workers, retention, the
scheduler and the cloud worker run once per organization with that organization's handle, and cloud runs,
handoff files and scan uploads live in a folder per organization.

Every table in an organization's file except `schema_version` also has an `org_id` column, added as
`org_id TEXT NOT NULL DEFAULT '<org id>' CHECK (org_id = '<org id>')`. Every row says which organization it
belongs to, the console's queries need not mention it, and SQLite refuses a row that names any other organization.
The file also records its id under the `organization_id` settings key. Before serving a file the console checks
both: a file whose settings key or whose `org_id` columns name another organization is refused with 409, so a file
copied, restored or renamed into the wrong place is never served. `stampOrgColumns` in `src/platform.ts` adds the
column to any table a later schema version creates, on the next start.

The file per organization is what keeps organizations apart; the `org_id` column is a second, independent check.
Filtering on an `org_id` column in one shared file would need every one of the console's queries to carry
`WHERE org_id = ?`, forever. A file per organization needs none, keeps each organization's export, backup, restore
and purge to one file, and left ParaFrames' own rows where they were.

`test/tenancy-matrix.test.ts` lists every route an organization's app, the account pages, the Apple endpoint and the
platform app register, and fails for a route nobody classified. It seeds two organizations through the API, then
calls every route with org A's keys and every id from org B's database: no response may contain org B's names,
emails, ids or secrets, none may succeed for org B's id, and org B's database must be byte for byte the same
afterwards. It also checks that every staff route, with every kind of credential, is 404 on the public host.

## Platform-wide and per-organization settings

| Setting | Internal organization | Customer organization |
|---|---|---|
| Name, allowed domains, IP allowlist, session hours, key lifetime | its own | its own |
| Zero data retention, retention days, policies, groups, roles, budgets, Library, Automations | its own | its own |
| Remote sessions ceiling, handoff on or off, folder size | its own | its own |
| Handoff file size | its own | its own, capped at 95 MB for Cloudflare |
| Model providers | its own | the platform's, limited to the plan's models; Enterprise may add its own |
| Model prices | its own | the platform's prices win over its own |
| DLP hook, SIEM, connector domains | its own | Enterprise only; empty on other plans |
| Single sign-on, auto-join, Google Workspace only, proxies in front | its own | set by ParaFrames: Firebase sign-in, people join by invitation, no proxy hops |
| Mobile app (APNs), cloud sandbox, Slack | its own | the internal organization's mobile app and sandbox; no Slack |
| Vetted access: restricted models | its own | the internal organization's list |
| Vetted access: internal groups | its own (the cybersecurity group) | always empty; customers apply and ParaFrames staff review |
| `cyber.review`, `platform.manage` permissions | owners grant them to named people | cannot be granted |

A customer's console pages leave out the settings ParaFrames sets; `GET /api/v1/me` lists them under
`organization.locked`. Sent anyway, the API answers 403 and names them.

## Models a customer organization sees

Platform providers are ParaFrames' business. A customer never sees their names, addresses, keys, statuses or
failure messages: not on the console's pages, in `/v1/models` (`owned_by` is `seyali`), in the desktop apps' provider
list, nor in anything the organization's audit log or usage records.

- **Model providers page.** A plan without `ownProviders` (every plan but Enterprise) gets a read-only list of the
  models it can use: the platform models its plan offers, after the organization's own allow and deny rules, with
  their image, context and output limits. `GET /api/v1/providers`, `POST /api/v1/providers`,
  `PATCH /api/v1/providers/:id`, `DELETE /api/v1/providers/:id` and `POST /api/v1/providers/:id/test` answer 403 for
  those plans. `GET /api/v1/me` says which with `organization.ownProviders`. Enterprise keeps its own providers;
  platform models appear in its table without a provider name and cannot be edited there.
- **Discovery failures.** When a platform provider cannot list its models, customers read "Some models are
  temporarily unavailable" at most. Staff see the provider and the reason on **Platform models**
  (`GET /staff/api/providers/catalog`).
- **Upstream errors.** When a platform provider refuses or fails a customer's request, Guard answers with the
  upstream status and `{"error": {"message": "<model> couldn't answer this request (error <status>). If it keeps
  happening, contact support.", "type": "invalid_request_error" or "server_error", "code": "upstream_error"}}`,
  with the `x-seyali-request-id` header. A provider that cannot be reached answers 502 the same way. In a stream, an
  error event from the provider, or a stream that breaks, becomes the same message as an SSE `error` event followed by
  `[DONE]`. The platform audit records `guard.upstream_failed` with the organization, request id, model, provider
  id, status, the error's type, code and param, and the message cut to 300 characters with keys, tokens and anything
  that looks like message content removed. Under the organization's zero data retention it records no message at
  all. The internal organization still gets the provider's own error.
- **Per-model settings.** Staff set **Accepts images**, **Context**, **Max output** and **Refused fields** for
  platform models on **Platform models**, as on the internal Model providers page. Guard enforces them for customer
  requests exactly as for the internal organization, and `/v1/models` and the desktop provider list publish them.
- **Base URL.** Guard calls a platform provider from the console's own host, so its base URL only has to be reachable
  there, such as `http://127.0.0.1:8000/v1` for a model server on the same machine. The staff API refuses a base URL
  that is the console itself: the public or internal host name, or the console's port (`PORT`, default 8787) on a
  loopback address.

### An Enterprise organization's own providers

Guard never lets an organization's own provider reach the console host's network. Its base URL must be `https://`,
carry no user name or password, and use port 443 or a port from 1024 up. The console refuses a host name that is
`localhost` or ends in `.localhost`, either of the console's own host names, and any address, given or resolved, that
is loopback, unspecified, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16 with cloud metadata,
fe80::/10), shared 100.64/10 (Tailscale), multicast or reserved, one of this host's own interface addresses, or an
IPv6 form that embeds one of those (IPv4-mapped, IPv4-compatible, NAT64, 6to4, Teredo). Every answer of a name must
pass.

The check runs when the provider is saved and again on every request, model listing and Test: Guard resolves the
name, checks every answer and connects to the checked address, with the provider's name for TLS and `Host`, so a name
that later resolves elsewhere cannot redirect it. Redirects are refused. The customer reads "That address can't be
used for a model provider."; the platform audit records `guard.provider_address_refused` with the host, the address
and the reason. Platform providers and the internal organization's providers are exempt.

## Plans

`src/plans.ts` holds the plans and their rules in one place: Free, Plus and Pro for one person, Team and Enterprise
for companies. Each rule says which platform models the plan offers, as patterns on the names customers see: the
OpenAI ones match `openai/…`, so the platform OpenAI provider must use the prefix `openai`. It also says whether it
may connect its own model endpoints, DLP and SIEM, whether it may apply for vetted access, and its allowance of
credits, requests a minute, cloud handoff hours and security scans ([Data retention and credits](retention-and-credits.md)).
`SIGN_UP_PLAN` says what sign-up gives: a personal workspace starts on Free, a team organization on Team. A
personal workspace is always on Free, Plus or Pro and a team organization on Team or Enterprise; the console
refuses any other pairing. Staff move an organization to another plan from the staff area or with `seyali-admin orgs
plan`. Billing comes later and will change the `plan` field only.

## Migration

The first start with `SEYALI_PUBLIC_HOST` set:

1. copies the database with `VACUUM INTO` to `<SEYALI_ADMIN_DB>.pre-tenancy-<timestamp>.bak` and logs where;
2. adds the `org_id` column, set to `org_seyali`, to every table of the database, and records `org_seyali` under
   the `organization_id` settings key. Adding a column with a default value rewrites no rows, so this takes a moment
   on a database of any size;
3. creates the platform database with ParaFrames as the one `internal` organization (id `org_seyali`, the id the
   desktop app already knows) on Enterprise;
4. makes a user and a membership for each existing member.

No row is added, removed or changed apart from the new column and the one settings row. Existing admin keys,
console sessions, personal and desktop keys, desktop sign-in codes, runner tokens, the cybersecurity group's zero
data retention and its restricted-model access keep working. Later starts find the internal organization and the
stamped tables, and take no second backup. If a later version adds a table, the next start takes a backup again
before adding `org_id` to it. If the database is ever replaced by a backup from before tenancy, the next start
migrates it again.

`test/tenancy.test.ts` builds a database with the schema from before tenancy, puts a row in every table, migrates,
and checks that the backup holds every table as it was, that every row is still there with `org_id` set to
`org_seyali`, that a row naming another organization is refused, that a second start takes no second backup, and
that old keys, sessions, desktop sign-in codes, zero data retention and Guard keep working.

To go back, unset `SEYALI_PUBLIC_HOST`. The console then runs as before: the `org_id` column fills itself in on
every insert and nothing reads it. The platform database and the organization files stay on disk for when it is set
again. The column can stay where it is; the `.bak` file is for recovering from a failed migration, and restoring it
drops everything written since.

## Accounts

Customers sign in through Firebase Authentication with an email link, Google or Apple. The console never sends
mail and keeps no passwords: Firebase sends the sign-in links.

1. `/account/sign-in` loads the Firebase SDK from the console itself (`src/ui/vendor/firebase-auth.js`) and signs
   the person in with Firebase.
2. The page posts the Firebase ID token to `/account/api/session`. The console checks it itself: RS256 against
   Google's published certificates (cached for as long as their `Cache-Control` says), issuer
   `https://securetoken.google.com/<project>`, audience `<project>`, expiry, issue time and a sign-in no older
   than 10 minutes, and a verified email address. It finds the user by Firebase uid, or links them by the verified
   email, and keeps the Apple `sub` from `firebase.identities["apple.com"]`.
3. The person picks an organization, or creates a personal workspace or a team organization. The console checks the
   organization's allowed domains and issues an ordinary console session for that organization.

The console accepts only the sign-in providers in `SEYALI_FIREBASE_PROVIDERS`. The Firebase project is shared with
other apps that use phone and anonymous sign-in; those tokens are refused with "Sign in with your email, Google or
Apple." Firebase reports an email link sign-in as `password`.

### ParaFrames staff on the public host

ParaFrames has no managed computers, so the apps cannot be pointed at the internal host in advance. Everyone signs in
at the public host, and the console tells staff apart by their verified email address:

1. After it has verified the Firebase ID token, the console compares the email's domain with `SEYALI_INTERNAL_DOMAINS`,
   exactly: `someone@eng.paraframes.org` is a customer unless `eng.paraframes.org` is listed. A sign-in that fails
   verification, an unverified address included, gets the customer answer and learns nothing.
2. For a staff address the console creates no user, account session or organization. It records
   `account.staff_redirected` in the platform audit, sets a cookie for 10 minutes that only `/account/staff` reads,
   and sends the browser there.
3. `/account/staff` names the internal host only now. Its script fetches `https://<internal host>/healthz` with a
   4 second timeout. When it answers, the browser goes to the same path on the internal host: `/desktop/sign-in` with
   the app's `desktopScheme`, or the web console. Otherwise the page says "You're signing in as ParaFrames staff.
   Connect to Tailscale, then try again." with a Try again button, and a link to open the internal console anyway for
   a browser that blocks the check.
4. The internal host signs them in with single sign-on as before, and hands the app a code whose link carries
   `denBaseUrl=https://<internal host>`. The apps keep that host.

Staff sign in there with the internal organization's single sign-on, which admits only its allowed domains. Add all
four domains under **Security › Company domains** on the internal host; at start the console logs each `SEYALI_INTERNAL_DOMAINS` domain the
internal organization's allowed domains leave out.

Owners and admins add people on the Members page, or with `POST /account/api/org/invites`, which also asks Firebase
to email a sign-in link. Whoever signs in with that address finds the organization waiting.

- **Delete my account** needs a sign-in within the last 10 minutes and the email typed out. Personal workspaces
  and organizations where the person is alone are deleted; they leave the others. The only owner of a team with
  other people must hand it over first.
- **Delete an organization**: an owner, or staff. Everyone is signed out at once.
- Deleted accounts and organizations are purged 30 days later: the organization's file, its memberships and keys,
  and the user row. A nameless tombstone stays in `organizations` for the platform audit.
- **Download my data** gives a person their memberships, groups, keys (no secrets) and usage as JSON. Owners
  with `compliance.export` download their organization's members, groups, roles, settings, policies, audit and
  usage.
- Rate limits: 30 sign-in attempts per address and 20 per Firebase user each 10 minutes, 5 new organizations per
  person and 20 per address a day, 50 invites per organization and 100 per address a day, 60 organization
  switches per person each 10 minutes, 10 exports per person a day, 300 Apple notifications per address a minute.

### The Firebase SDK on the sign-in page

The sign-in page loads no script from Google's CDN. `src/ui/vendor/firebase-auth.js` is `firebase/app` and
`firebase/auth` from the `firebase` npm package, version 13.5.1, under the Apache License 2.0, bundled and minified
with esbuild 0.25.12 with the packages' licence notices kept at the end of the file. `src/ui/vendor/firebase-auth.json`
records the version, licence, esbuild version and the file's SHA-256. The console serves it from
`/account/ui/firebase-auth.js`. Google and Apple sign-in open Firebase's own pop-up on `<project>.firebaseapp.com`,
and Firebase's pop-up helper loads a script from `apis.google.com`; the sign-in page's Content Security Policy allows
those two and Firebase's two APIs, and nothing else.

To rebuild it, byte for byte:

```bash
mkdir /tmp/firebase-bundle && cd /tmp/firebase-bundle
npm init -y && npm install --ignore-scripts firebase@13.5.1
cd -   # back to apps/seyali-admin
node scripts/bundle-firebase.mjs /tmp/firebase-bundle
git diff --stat src/ui/vendor/
```

No diff means the bundle is what the script makes. To update Firebase, change `VERSION` in
`scripts/bundle-firebase.mjs`, install that version, run the script and commit both files.

### Desktop and iPhone sign-in

The endpoints the apps use do not change; on the public host they go through the sign-in page.

1. The app opens `https://seyali.canoe-ai.com/desktop/sign-in?desktopScheme=<scheme>` (or `/?desktopAuth=1`).
2. Signed out, the console sends the browser to `/account/sign-in`, which comes back to `/desktop/sign-in` after
   the person picks their organization.
3. `/desktop/sign-in` hands a one-time code back through `<scheme>://den-auth?grant=...&denBaseUrl=https://seyali.canoe-ai.com`
   and shows it for pasting. An email link opened on another device ends on the same page, so the code can be
   pasted into the app.
4. The app exchanges the code at `/api/den/v1/auth/desktop-handoff/exchange` for a personal key. Every later call
   carries the key, which names the organization.

On the internal host the same steps use ParaFrames' single sign-on, as today.

### What the apps do

- A new install signs in at `https://seyali.canoe-ai.com`. Staff are sent on to the internal host by their address, so
  nothing on their computers needs setting. An install signed in to the internal host before this keeps it.
- The app keeps `denBaseUrl` from the sign-in link as its console, after sign-out too: it says which host issued the
  key. It trusts a different host only when it is one of the two it knows. A pasted code the public host does not know
  is tried at the internal host.
- "Sign in to a different server" offers Seyali (customers), another server, and ParaFrames internal once the app has
  been signed in there. A `ConsoleURL` policy (registry on Windows, `defaults` on Mac, managed configuration on
  iPhone) pins the console.
- The paste-a-code screen on Mac, Windows and iPhone, since an email link may be opened on another device.
- On iPhone, open the sign-in page in `ASWebAuthenticationSession` as today. Google and Apple sign-in open a
  pop-up; if a pop-up does not open there, the email link and the pasted code still work.
- `403` with `"code": "organization_unavailable"` shows "Your organization is suspended. Contact your administrator."
- The organization id comes from the exchange response and `/api/den/v1/me`, not `org_seyali`.

## Apple server-to-server notifications

Paste this into "Server-to-Server Notification Endpoint" in the Sign in with Apple settings of the primary App ID
(README, "Apple"):

```
https://seyali.canoe-ai.com/v1/apple/notifications
```

Apple posts `{"payload": "<JWS>"}`. The console checks the signature against Apple's keys at
`https://appleid.apple.com/auth/keys` (RS256, cached for as long as Apple's `Cache-Control` says), the issuer
`https://appleid.apple.com` and an audience listed in `SEYALI_APPLE_CLIENT_IDS`, then reads the `events` claim:

| Event | What the console does |
|---|---|
| `consent-revoked`, `account-delete` | Signs the person out everywhere (every key and session in every organization, and the sign-in page session) and deletes the account as **Delete my account** does. The only owner of a team with others is suspended in that team instead, and the platform audit records `account.sole_owner_left` for staff to hand the team over. |
| `email-disabled`, `email-enabled` | Records whether the person's private relay address takes mail. A late, older event does not overwrite a newer one. |

People are matched by the Apple `sub` the console kept at sign-in. A repeated delivery is acknowledged and
ignored. The answer is 200 when handled or for an unknown person, and 400 for a bad signature or payload. The
platform audit records the event type and the user id, never an address.

## Cloudflare

The public host runs behind Cloudflare's proxy through a Cloudflare Tunnel, which reaches the console on loopback.

- **Client addresses.** With `SEYALI_TRUST_CLOUDFLARE=1`, the console takes `CF-Connecting-IP` as the client
  address for public host requests that arrive on `127.0.0.1` or `::1`, which is where `cloudflared` connects
  from. From anywhere else the header means nothing. Customers cannot set proxy hops, so `X-Forwarded-For` is
  never read on the public host. IP allowlists, rate limits and the audit see the real address.
- **Idle connections.** Cloudflare closes a connection that sends nothing for about 100 seconds. Guard streams on
  the public host send an SSE comment (`: keepalive`) every 15 seconds while the model is silent, before the
  first token and between tokens. A request that has no answer after 15 seconds gets its headers then, and the
  comments carry it until the model answers; a non-streaming request is held open with spaces before the JSON.
  The remote session event streams and the Automation runner stream send a comment every 25 seconds, and the
  long polls (remote session `waitMs`, handoff `returns`) wait 20 seconds at most.
- **Request bodies.** Cloudflare refuses bodies over 100 MB. In customer organizations a handoff file, a handoff
  session upload and a security scan upload are each capped at 95 MB, and Guard's limit is 32 MB.
- **No caching.** Every console response is dynamic; leave the default cache rules, which do not cache HTML or API
  responses.

## Subprocessors

Customer data passes through these services. List them in the customer terms.

| Service | What it sees | Why |
|---|---|---|
| Cloudflare (proxy and Tunnel) | Every request and response on the public host, including prompts and model replies, decrypted at Cloudflare's edge | TLS, DDoS protection and reaching the console without opening a port |
| Google Firebase Authentication | Email addresses, Google and Apple account ids, sign-in times and IP addresses | Sign-in, email links |
| Apple (Sign in with Apple) | The fact that a person uses Seyali with their Apple ID; relay addresses | Sign in with Apple and its notifications |
| Apple Push Notification service | Device tokens and fixed notification sentences, as before | iPhone notifications |
