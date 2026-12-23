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
| `SEYALI_APPLE_CLIENT_IDS` | The Services ID and the App ID that Sign in with Apple notifications are addressed to, comma-separated. |

## Two hosts

The console reads the `Host` header of every request and refuses (421) any name that is neither host.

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

The isolation is structural in a second way: each organization file records its own id under the
`organization_id` settings key, and the console refuses to open a file whose id differs from the one it asked for.

This is a deliberate departure from an `org_id` column on every table. A column needs every one of the console's
queries to filter on it, forever; a file per organization needs none, keeps each organization's export, backup,
restore and purge to one file, and left ParaFrames' own rows where they are.

`test/tenancy-matrix.test.ts` lists every route an organization's app, the account pages, the Apple endpoint and the
platform app register, and fails for a route nobody classified. It seeds two organizations through the API, then
calls every route with org A's keys and every id from org B's database: no response may contain org B's names,
emails, ids or secrets, none may succeed for org B's id, and org B's database must be byte for byte the same
afterwards. It also checks that every staff route, with every kind of credential, is 404 on the public host.

## Platform-wide and per-organization settings

| Setting | Internal organization | Customer organization |
|---|---|---|
| Name, domains, auto-join, personal accounts, IP allowlist, session hours, key lifetime | its own | its own |
| Zero data retention, retention days, policies, groups, roles, budgets, Library, Automations | its own | its own |
| Remote sessions ceiling, handoff on or off, folder size | its own | its own |
| Handoff file size | its own | its own, capped at 95 MB for Cloudflare |
| Model providers | its own | the platform's, limited to the plan's models; Enterprise may add its own |
| Model prices | its own | the platform's prices win over its own |
| DLP hook, SIEM, connector domains | its own | Enterprise only; empty on other plans |
| Single sign-on, proxies in front | its own | set by ParaFrames: Firebase sign-in, no proxy hops |
| Mobile app (APNs), cloud sandbox, Slack | its own | the internal organization's mobile app and sandbox; no Slack |
| Vetted access: restricted models | its own | the internal organization's list |
| Vetted access: internal groups | its own (the cybersecurity group) | always empty; customers apply and ParaFrames staff review |
| `cyber.review`, `platform.manage` permissions | owners grant them to named people | cannot be granted |

A customer's admin sees the settings ParaFrames sets but cannot change them: the API answers 403 and names them.

## Plans

`src/plans.ts` holds the plans and their rules in one place: Free, Plus and Pro for one person, Team and Enterprise
for companies. Each rule says which platform models the plan offers, whether it may connect its own model
endpoints, DLP and SIEM, whether it may apply for vetted access, and a monthly token allowance (none yet).
`SIGN_UP_PLAN` says what sign-up gives: a personal workspace starts on Free, a team organization on Team. Staff move
an organization to another plan from the staff area or with `seyali-admin orgs plan`. Billing comes later and will
change the `plan` field only.

## Migration

The first start with `SEYALI_PUBLIC_HOST` set:

1. copies the database with `VACUUM INTO` to `<SEYALI_ADMIN_DB>.pre-tenancy-<timestamp>.bak` and logs where;
2. creates the platform database with ParaFrames as the one `internal` organization (id `org_seyali`, the id the
   desktop app already knows) on Enterprise;
3. makes a user and a membership for each existing member.

The console's own database is not changed: no table, column or row. Existing admin keys, console sessions,
personal and desktop keys, desktop sign-in codes, runner tokens, the cybersecurity group's zero data retention and
its restricted-model access keep working. Later starts find the internal organization and take no second backup.
`test/tenancy.test.ts` builds a database with the schema from before tenancy, puts a row in every one of its 48
tables, migrates, and compares every table.

To go back, unset `SEYALI_PUBLIC_HOST`. The platform database and the organization files stay on disk for when it is
set again.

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

### What the apps need

- A default console URL of `https://seyali.canoe-ai.com`, and a managed setting that points ParaFrames' staff at
  `https://seyali-admin.internal.paraframes.org`. Nothing else in the sign-in or API calls changes.
- Keep `denBaseUrl` from the sign-in link as the base URL, not the default: it says which host issued the key.
- The paste-a-code screen on Mac, Windows and iPhone, since an email link may be opened on another device.
- On iPhone, open the sign-in page in `ASWebAuthenticationSession` as today. Google and Apple sign-in open a
  pop-up; if a pop-up does not open there, the email link and the pasted code still work.
- Treat `403` with `"code": "organization_unavailable"` as "this organization is suspended" and show the message.
- An organization id is no longer always `org_seyali`; read it from the exchange response and `/api/den/v1/me`.

## Apple server-to-server notifications

Paste this into "Server-to-Server Notification Endpoint" for the Services ID under Sign in with Apple:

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
  first token and between tokens. A request that has no answer after 20 seconds gets its headers then, and the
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
