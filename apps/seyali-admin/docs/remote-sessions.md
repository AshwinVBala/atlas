# Remote sessions: API for the Mac runner and the iPhone app

This document is the contract between the Seyali Admin Console and two clients:

- the **computer** (the Seyali Agent desktop app, and the native Mac runner), which runs agent sessions and connects outbound to the console;
- the **phone** (the Seyali Agent iPhone app), which lists, follows and steers those sessions.

The console is the relay. The phone never talks to a computer, and a computer never accepts a connection: it polls the console and keeps one event stream open to it. Everything travels over HTTPS inside the company Tailscale network. The only traffic that leaves the network is the content-free push notification described in [Push notifications](#push-notifications).

The wire format is the one OpenWork's desktop already speaks to its control plane, so the existing Windows and Electron desktop app works against the console unchanged. Field names, status codes and error codes below are exact; a Swift client can decode every example with `Codable`.

## Contents

1. [Basics](#basics)
2. [Words used here](#words-used-here)
3. [Signing in](#signing-in)
4. [Computer API](#computer-api)
5. [Phone API](#phone-api)
6. [Event streams](#event-streams)
7. [Command and request lifecycle](#command-and-request-lifecycle)
8. [Errors](#errors)
9. [Push notifications](#push-notifications)
10. [What the console stores](#what-the-console-stores)
11. [What is not implemented from Den's protocol](#what-is-not-implemented-from-dens-protocol)

## Basics

| Item | Value |
|---|---|
| Base URL | `https://<console host>/api/den`, for example `https://seyali-admin.internal.paraframes.org/api/den`. Every path below is relative to it. |
| Transport | HTTPS. Plain HTTP is accepted only on loopback, for development. Never follow redirects. |
| Body | JSON, `content-type: application/json`, UTF-8. |
| Phone and computer sign-in | `authorization: Bearer <personal key>` (starts with `sey_`). |
| Computer credential | `authorization: Bearer <runner token>`, from [`POST /v1/session-runners/token`](#post-v1session-runnerstoken). |
| Time | Epoch milliseconds (integers) on the computer API. ISO 8601 strings on `GET /v1/sessions` and the phone's command views, because that list keeps Den's shape. Each field below says which. |
| Optional header | `x-openwork-org-id: org_seyali` is accepted and ignored; there is one organization. |

Unknown JSON fields in responses must be ignored: the console adds fields without changing the version. Requests with unknown fields are accepted and the unknown fields are dropped.

## Words used here

| Word | Meaning |
|---|---|
| Computer | One signed-in Seyali Agent on one machine. Its id is the `runnerId` the computer chose at registration (`computerId` in the phone API). A computer belongs to exactly one member. |
| Workspace | A folder the computer works in, as listed in its inventory (`workspaceId`, `name`). The phone shows it as the session's folder. |
| Session | An agent conversation on a computer, named by the computer's `sessionId` inside a `workspaceId`. |
| `sessionRef` | The console's opaque, stable id for one session on one computer (`srf_` and 32 characters). The phone uses it everywhere. It is a hash; it reveals nothing. |
| Command | Work the phone queues for a computer that is about a whole session: `remote_session_create` starts a new session with a first prompt; `remote_session_attach` lets the phone reach a session that was started on the computer itself. A delivered command "holds" its session. |
| Request | A short operation on a held session: `read` a transcript page, `send` a follow-up prompt, `stop` (interrupt) the current turn, `answer` a permission request or question. |
| Access | What the computer's owner lets phones reach: `off` (nothing), `created` (only sessions a phone started), `all` (also sessions started on the computer, after an attach). The computer enforces its owner's choice; the organization sets a ceiling in Security › Mobile app. |

## Signing in

The phone and the computer both start from a member's **personal key**. They get one through the desktop sign-in hand-off the desktop app already uses:

1. Open `https://<console host>/desktop/sign-in?desktopScheme=seyali-agent` in `ASWebAuthenticationSession`. The member signs in with the company identity provider.
2. The console redirects to `seyali-agent://den-auth?grant=<grant>&denBaseUrl=<console origin>`. The grant works once, for 5 minutes.
3. Exchange it:

```http
POST /v1/auth/desktop-handoff/exchange
{"grant": "sgr_..."}
```

```json
{
  "token": "sey_Abc...",
  "user": { "id": "mem_3tXgYgb5ZR3K2GTF", "email": "dev@paraframes.org", "name": "Dev" },
  "organization": { "id": "org_seyali", "slug": "paraframes", "name": "ParaFrames" },
  "connectEnabled": true
}
```

The base URL is `denBaseUrl` followed by `/api/den`. Keep `token` in the Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). It expires after the organization's key lifetime (90 days by default); a `401` with `"error": "invalid_token"` means sign in again.

To sign out, call `POST /api/auth/sign-out` with the key. That revokes the key, ends every runner token minted with it, and removes every push device registered with it.

An admin can also sign a member out everywhere, suspend them, or disconnect one computer. All three end runner tokens immediately; signing out everywhere and suspension also remove all the member's push devices.

## Computer API

The computer (Electron app or native Mac runner) does five things:

1. register and refresh its runner token;
2. keep the announcement stream open, and poll for work when announced and every 60 seconds;
3. publish its inventory (name, folders, models) and its session list;
4. claim commands and requests, run them, and acknowledge the result;
5. report progress for every session it holds.

All routes except the token route use the runner token. Any `401` means the token is no longer valid: mint a new one with the personal key. A `403` with `"error": "computer_disconnected"` means an admin disconnected this computer: stop polling, show "Disconnected by your organization", and do nothing until the member signs in again (a new personal key reconnects it).

### Capabilities

A computer lists what it can do when it registers. The console signs the ones it accepts into the token, and routes work by them.

| Capability | Meaning | The console sends |
|---|---|---|
| `remote_session_v1` | Can start a session for a phone. | `remote_session_create` commands |
| `remote_session_control_v1` | Can read, send and stop for sessions it holds. | read, send and stop requests |
| `remote_session_recovery_v1` | Keeps a durable journal of commands and results (see [Durability](#durability-on-the-computer)). | nothing extra; the Electron app needs it to use its journal |
| `remote_session_answer_v1` | Reports what a session waits on and takes the person's answer. | answer requests |
| `remote_session_access_v1` | Honors the owner's access choice, reports its sessions, can attach and dismiss a question. | `remote_session_attach` commands, dismissals |
| `remote_session_choice_v1` | Its owner can turn remote access off, and its session report says whether the owner chose. | nothing extra |
| `remote_session_only_v1` | Runs remote sessions only, never scheduled Automations. | no Automation runs |
| `model_attention_v1` | Desktop Automations (not part of this document). | Automation runs |

The native Mac runner registers `remote_session_v1`, `remote_session_control_v1`, `remote_session_recovery_v1`, `remote_session_answer_v1`, `remote_session_access_v1`, `remote_session_choice_v1` and `remote_session_only_v1`. Unknown capabilities are dropped.

### `POST /v1/session-runners/token`

Auth: personal key. `POST /v1/automation-runners/token` is the same route for computers that also run Automations.

Request:

```json
{
  "runnerId": "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1",
  "protocolVersion": 1,
  "supportedExecutionTargets": ["desktop"],
  "capabilities": ["remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1", "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1"],
  "appVersion": "1.0.0",
  "platform": "darwin",
  "concurrency": 1
}
```

`runnerId` is 8 to 240 characters, generated once per installation and kept (it is the `computerId`). `platform` is `darwin`, `win32` or `linux`. `concurrency` is 1 to 4. At most 8 capabilities.

Response `200`:

```json
{
  "token": "eyJ2IjoyLCJhIjoiaHR0cHM6Ly9zZXlhbGkt...LCJleHAiOjE3OTc5NzMxNDY5MDl9.2IEXoMvkR0JkPnCI86NBxxgURtS1Mw5aeL6QyUZCTXg",
  "expiresAt": 1797973146909,
  "eventsPath": "/v1/automation-runners/events"
}
```

The token is opaque to the computer (about 600 characters; allow 1024). It lasts one hour. Mint a new one every 30 minutes, and whenever a call answers `401`. Its first segment is base64url JSON; a client may read `a` (the base URL the token is bound to), `r` (runner id) and `c` (accepted capabilities), but must not depend on the rest.

Errors: `400 invalid_request` (malformed registration; retry with fewer capabilities only if the message names them), `401 invalid_token` (personal key), `403 computer_disconnected` (an admin disconnected this computer and this personal key predates that; sign in again), `409 automation_runner_identity_conflict` (another member registered this `runnerId`; generate a new one).

### `GET /v1/automation-runners/events`

Auth: runner token. Header `x-openwork-remote-session-push: 1` is required; without it the answer is `404`.

A [Server-Sent Events](#event-streams) stream. The console sends `remote_session_work_available` the moment a command or request is queued for this computer (and once on connect if something is already waiting):

```text
event: remote_session_work_available
data: {"type":"remote_session_work_available","cursor":"17"}
```

On that event, poll [`GET /v1/automation-runner/work`](#get-v1automation-runnerwork) at once. The event carries no work itself; `cursor` only increases. Comment lines (`: keepalive`) arrive every 25 seconds. Reconnect with backoff (1 s, 2 s, up to 30 s) when the stream ends.

An open stream also marks the computer online. When it closes, the phone sees the computer offline 10 seconds later unless the computer reconnects or polls. Keep it open while the app runs; close it before the Mac sleeps.

### `GET /v1/automation-runner/work`

Auth: runner token. Poll when announced, every 60 seconds otherwise, and every 2 seconds while a held session is active.

```json
{
  "items": [
    { "kind": "remote_session_create", "commandId": "rsc_4b0dad3ab31fe432d67c7814c38ebc47" },
    { "kind": "remote_session_attach", "commandId": "rsc_9e1f04c2a7d34b8e90c1d2e3f4a5b6c7" },
    { "kind": "remote_session_request", "requestId": "rsr_820770c1b9d779aeb9d9cbb79475e6bf" }
  ],
  "sessionAccess": { "ceiling": "all", "optIn": false }
}
```

Commands come first, oldest first, then any Automation runs (`{ "runId": "...", "executionTarget": "desktop" }`, only for computers without `remote_session_only_v1`), then requests. Ignore any item kind you do not know.

`sessionAccess` is the organization's policy. `ceiling` is the most the owner may allow. With `optIn: true`, a computer whose owner never chose allows nothing (`off`); with `optIn: false` it allows `created`. The access in force is the narrower of the owner's choice and the ceiling, and `all` needs `remote_session_access_v1`. Read it on every poll.

### `PUT /v1/automation-runner/inventory`

Auth: runner token. Send on connect and whenever it changes.

```json
{
  "computer": { "label": "Dev's MacBook Pro", "platform": "darwin", "appVersion": "1.0.0" },
  "workspaces": [
    {
      "workspaceId": "ws_7d1c",
      "name": "Launch docs",
      "active": true,
      "engine": "v2",
      "defaultModel": { "providerId": "lpr_seyali", "modelId": "qwen-coder" },
      "models": [{ "providerId": "lpr_seyali", "modelId": "qwen-coder", "name": "Qwen Coder" }]
    }
  ]
}
```

`label` is the name the person gave the Mac (System Settings › General › Sharing), 1 to 120 characters. At most 50 workspaces and 200 models each. `engine` is `v1` or `v2`. `defaultModel` may be `null`; its `variant` is optional.

Response `200`: `{"ok": true, "updatedAt": 1797969546918}`. A malformed body is `400 invalid_request`.

### `PUT /v1/session-runners/sessions`

Auth: runner token. Send on connect, whenever the list or the owner's choice changes, and at most about once a minute otherwise.

```json
{
  "access": "all",
  "chosen": true,
  "sessions": [
    { "workspaceId": "ws_7d1c", "sessionId": "ses_local1", "title": "Quarterly numbers", "engine": "v2", "updatedAt": 1766400000000, "working": false }
  ]
}
```

`access` is the access in force on this computer right now. `chosen` says whether the owner made a choice. List sessions only while `access` is `all` (newest first, at most 100 root sessions, no archived ones); with `created` or `off` send an empty list, which also clears what the console showed. `working` is whether a turn is running. `title` may be empty.

Response `200`:

```json
{ "ok": true, "updatedAt": 1797969546921, "sessionAccess": { "ceiling": "all", "optIn": false } }
```

When `access` is `off`, the console fails everything still queued for this computer with `remote_access_off`.

### `POST /v1/remote-session-commands/{commandId}/claim`

Auth: runner token. Body `{}`. Claim a command from the work list before acting on it.

Response `200`, a create:

```json
{
  "assignment": {
    "commandId": "rsc_4b0dad3ab31fe432d67c7814c38ebc47",
    "kind": "remote_session_create",
    "title": "Draft the launch email",
    "prompt": "Draft the launch email",
    "model": null,
    "expiresAt": 1797970146927,
    "workspaceId": "ws_7d1c"
  }
}
```

`prompt` is the first message to send, up to 100 000 characters, or `null` (create an empty session). `workspaceId` may be `null` (use the active workspace). `model`, when set, is `{"providerId": "...", "modelId": "...", "variant": null}`.

An attach:

```json
{
  "assignment": {
    "commandId": "rsc_9e1f04c2a7d34b8e90c1d2e3f4a5b6c7",
    "kind": "remote_session_attach",
    "title": "Quarterly numbers",
    "prompt": null,
    "model": null,
    "expiresAt": 1797970146927,
    "workspaceId": "ws_7d1c",
    "sessionId": "ses_local1"
  }
}
```

An attach changes nothing in the session. Check that the session exists in that workspace and that the owner's access is `all`, then acknowledge.

Claiming the same command again returns the same assignment. Errors: `404 command_not_found` (not for this computer), `409 command_expired` (nobody claimed it within 10 minutes), `409 command_completed` (already acknowledged). On `409`, skip the item.

Do not act on a command after its `expiresAt`. Fail it with `expired` instead.

### `POST /v1/remote-session-commands/{commandId}/complete`

Auth: runner token. Acknowledge the outcome of a command.

Delivered (the session exists and, for a create, the first prompt was accepted):

```json
{ "status": "delivered", "sessionId": "ses_new1", "workspaceId": "ws_7d1c", "resultSummary": "Remote session created" }
```

Failed:

```json
{ "status": "failed", "error": { "code": "workspace_unavailable", "message": "The selected workspace is not available on this desktop." } }
```

`resultSummary` is optional, at most 4096 characters, and is not stored. `error.code` is at most 60 characters, `error.message` at most 2000.

Response `200`:

```json
{ "command": { "id": "rsc_4b0dad3ab31fe432d67c7814c38ebc47", "status": "delivered", "sessionId": "ses_new1", "workspaceId": "ws_7d1c" } }
```

For a failure, `sessionId` and `workspaceId` are `null`. The acknowledgement is idempotent: repeat it until you get a `200`. A command the console no longer knows (for example after it restarted) is still answered `200`, so the computer can clear its outbox.

Common failure codes the phone understands: `workspace_unavailable`, `session_unavailable` (attach: no such session in that workspace), `session_access_denied` (attach while access is not `all`), `session_already_attached`, `remote_access_off`, `openwork_unreachable` (the local agent runtime is not running), `expired`, `ambiguous_send` (the first prompt may or may not have been accepted; never resend it), `execution_failed`.

### `POST /v1/remote-session-commands/{commandId}/session`

Auth: runner token. Report how a held session is doing. Send whenever the observation changes, and while a turn runs at least every few seconds. The phone sees each report live.

```json
{
  "status": "waiting",
  "waitingFor": "permission",
  "engine": "v2",
  "model": { "providerId": "lpr_seyali", "modelId": "qwen-coder", "variant": null },
  "latestStep": "Run a command",
  "pending": { "kind": "permission", "requestId": "per_1", "title": "Run a command", "detail": "", "command": "npm test" },
  "messageCount": 14,
  "observedAt": 1766400005000,
  "tail": { "title": "Launch email", "status": "waiting", "waitingFor": "permission", "lastError": null, "messageCount": 14, "from": "end", "messages": [], "nextCursor": "c_20" }
}
```

| Field | Type | Notes |
|---|---|---|
| `status` | `running`, `waiting`, `idle`, `error` | `waiting` means it waits on the person. |
| `waitingFor` | `permission`, `question`, `null` | Optional. |
| `engine` | `v1`, `v2` | Optional. |
| `model` | model or `null` | Optional. |
| `finalText` | string, at most 20 000 | Optional. Only on `idle`: the last answer. The phone shows its first 280 characters. |
| `error` | `{code, message}` or `null` | Optional. On `error`. |
| `messageCount` | integer | Optional. |
| `latestStep` | string, at most 240, or `null` | Optional. What the agent is doing, in words ("Run a command"). |
| `pending` | [Pending](#pending) or `null` | Optional. What it waits on. |
| `tail` | [ReadResult](#readresult) or `null` | Optional. The newest page of the transcript (about 20 messages). |
| `observedAt` | epoch ms | Required. Must not go backwards for this command. |

Response `200`: `{"ok": true}`.

Errors, all with a JSON body the computer must read:

| Status and `error` | Meaning | What to do |
|---|---|---|
| `404 command_not_found` | The console does not know this command (it restarted, or an admin disconnected the computer). | Stop reporting for it; keep the session. |
| `409 command_session_retired` | Another command now holds the session, or the command failed. | Stop reporting for it. |
| `409 command_session_stale`, with `lastObservedAt` | A newer report arrived. | Drop this report; continue with newer ones. |

### `GET /v1/remote-session-requests/pending`

Auth: runner token. Up to 5 queued requests, oldest first. Poll every 2 seconds while a held session is active, and whenever the work list has a `remote_session_request` item.

```json
{ "items": [{ "kind": "remote_session_request", "requestId": "rsr_820770c1b9d779aeb9d9cbb79475e6bf" }] }
```

### `POST /v1/remote-session-requests/{requestId}/claim`

Auth: runner token. Body `{}`.

```json
{
  "assignment": {
    "requestId": "rsr_820770c1b9d779aeb9d9cbb79475e6bf",
    "kind": "remote_session_request",
    "commandId": "rsc_4b0dad3ab31fe432d67c7814c38ebc47",
    "sessionId": "ses_new1",
    "workspaceId": "ws_7d1c",
    "engine": null,
    "expiresAt": 1797969666950,
    "action": "answer",
    "input": { "kind": "permission", "requestId": "per_1", "decision": "once" }
  }
}
```

`action` and `input`:

| `action` | `input` |
|---|---|
| `read` | `{"from": "end", "cursor": null, "limit": 30}`. `from` is `start` or `end`; `cursor` is the `nextCursor` of the previous page; `limit` is 1 to 100. Answer with a [ReadResult](#readresult). Reading changes nothing. |
| `send` | `{"prompt": "Add a short PS", "messageId": "msg_k3j2h1", "model": null}`. Send `prompt` as a new user message. `messageId` (`msg_` and letters or digits) is the id to give it; when `null`, use `msg_` plus the `requestId` without its non-alphanumeric characters. Never send the same `messageId` twice. |
| `stop` | `{"messageId": null}`. Stop the current turn, but only if its user message is `messageId` (when given) or the last message this computer sent for the session. Answer `{"stopped": false, "reason": "different_turn"}` if another turn runs. |
| `answer` | One of `{"kind": "permission", "requestId": "per_1", "decision": "once"}` (or `"reject"`), `{"kind": "question", "requestId": "q_1", "answers": [["Yes"]]}` (one list of chosen labels or free text per question), `{"kind": "dismiss", "requestId": "q_1"}` (close a question unanswered; never a permission). Check it against the live request first: fail with `stale_request` if it is no longer open and `invalid_answer` if the answer does not fit. |

The request only targets the session its `commandId` holds. Refuse with `unknown_receipt` if this computer never delivered that command for that `sessionId` and `workspaceId`. Errors: `404 request_not_found`, `409 request_expired`, `409 request_completed`.

### `POST /v1/remote-session-requests/{requestId}/complete`

Auth: runner token. Done:

```json
{ "status": "done", "outcome": { "action": "answer", "result": { "requestId": "per_1", "alreadyAnswered": false } } }
```

| `action` | `result` |
|---|---|
| `read` | a [ReadResult](#readresult) |
| `send` | `{"messageId": "msg_k3j2h1", "alreadyPresent": false}` (`alreadyPresent` when that id was already in the session) |
| `stop` | `{"stopped": true, "reason": null}` |
| `answer` | `{"requestId": "per_1", "alreadyAnswered": false}` |

Failed:

```json
{ "status": "failed", "error": { "code": "stale_request", "message": "That request was already answered on the computer." } }
```

The whole `outcome` must be at most 256 KiB of JSON; a larger one is `400 invalid_request`, and the computer then reports `{"status": "failed", "error": {"code": "result_rejected", ...}}`. Response `200`: `{"request": {"id": "rsr_...", "status": "done"}}`. Idempotent, like command acknowledgements; unknown requests are answered `200`.

### Durability on the computer

The console keeps commands and requests in memory only (see [What the console stores](#what-the-console-stores)), so the computer is the durable side. Follow the OpenWork journal rules the Electron app uses (`packages/remote-sessions`):

- Write the claimed command or request to a local journal before acting, and the result before acknowledging. After a crash, resend unacknowledged results; never redo a native effect that may have happened (report `ambiguous_send` instead).
- Keep observing every delivered command and reporting progress across restarts and token rotation, until the console answers `command_not_found` or `command_session_retired`.
- Check `expiresAt` immediately before any native effect.
- Read the owner's access choice before every native call and every report. While it is `off`, call nothing, report nothing, and fail new commands and requests with `remote_access_off`.
- Partition the journal by console URL, organization, member and runner id; a sign-in to another account uses another journal.

## Phone API

All routes use the member's personal key. A member only ever sees and reaches their own computers and sessions: anything else answers `404` exactly as if it did not exist.

### `GET /v1/sessions`

The member's computers and sessions, newest first. The shape is Den's `MemberSessionListResponse`, with extra fields.

```json
{
  "ceiling": "all",
  "optIn": false,
  "computers": [
    {
      "computerId": "mac-3f2a9c1e",
      "label": "Dev's MacBook Pro",
      "platform": "darwin",
      "kind": "computer",
      "appVersion": "1.0.0",
      "online": true,
      "lastSeenAt": "2026-12-22T19:59:06.919Z",
      "supportsAccess": true,
      "canAnswer": true,
      "access": "all",
      "chosen": true,
      "effectiveAccess": "all",
      "sessionsUpdatedAt": "2026-12-22T19:59:06.921Z",
      "workspaces": [{ "workspaceId": "ws_7d1c", "name": "Launch docs", "active": true }]
    }
  ],
  "sessions": [
    {
      "key": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz",
      "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz",
      "computerId": "mac-3f2a9c1e",
      "computerLabel": "Dev's MacBook Pro",
      "workspaceId": "ws_7d1c",
      "workspaceName": "Launch docs",
      "sessionId": "ses_new1",
      "title": "Draft the launch email",
      "origin": "remote",
      "reach": "reachable",
      "commandId": "rsc_4b0dad3ab31fe432d67c7814c38ebc47",
      "state": "waiting",
      "waitingFor": "permission",
      "pending": { "kind": "permission", "requestId": "per_1", "title": "Run a command" },
      "pendingDetail": { "kind": "permission", "requestId": "per_1", "title": "Run a command", "detail": "", "command": "npm test" },
      "latestStep": "Run a command",
      "preview": null,
      "error": null,
      "updatedAt": "2026-12-22T19:59:06.936Z"
    }
  ]
}
```

Computer fields: `online` (polled or streamed recently: an open stream, or a poll within 150 seconds), `lastSeenAt` (ISO), `effectiveAccess` (what phones can reach now), `canAnswer` (the computer takes answers), `workspaces` (for the folder picker).

`kind` is `computer` for a person's own computer and `cloud` for the console's **Cloud**: the virtual computer that runs a person's sessions while their Mac is offline ([cloud handoff](cloud-handoff.md)). The Cloud has `label: "Cloud"`, `platform: null` and an id starting with `seyali-cloud-`, and is listed only while one of the person's sessions runs there. Its sessions are `reachable` at once (no attach) and answer `read`, `send`, `stop` and `answer` like a Mac's. Starting a new session on it fails with `cloud_continues_only`; the phone should not offer the Cloud in its new-task computer picker.

Session fields:

| Field | Values |
|---|---|
| `key` | `sessionRef`, or `command:<commandId>` while a new session is starting and has no `sessionRef` yet. Use it as the list identity. |
| `sessionRef` | String, or `null` while starting. |
| `origin` | `remote` (a phone started it), `local` (started on the computer). |
| `reach` | `reachable` (read, send, stop, answer), `connecting` (a create or attach is on its way), `attachable` (attach first). |
| `state` | `starting`, `running`, `waiting`, `idle`, `error`, `unknown` (listed by the computer, never reported). Show `waiting` with `waitingFor: "permission"` as "Needs approval". |
| `pending` | Short form of what it waits on: `{kind: "permission", requestId, title}` or `{kind: "question", requestId, question, options, multiple, custom, questionCount}`. |
| `pendingDetail` | The full [Pending](#pending), to render the approval or question. |
| `latestStep` | What it does now, or `null`. |
| `preview` | The first 280 characters of the last answer once idle, or `null`. Always `null` under zero data retention. |
| `error` | `{code, message}` of a failed turn or failed start. |
| `updatedAt` | ISO. |

### `GET /v1/remote-sessions/computers/{computerId}`

The computer as above, plus its full inventory, with models, for a "new session" screen:

```json
{
  "computer": { "computerId": "mac-3f2a9c1e", "label": "Dev's MacBook Pro", "online": true, "effectiveAccess": "all", "workspaces": [] },
  "workspaces": [
    {
      "workspaceId": "ws_7d1c", "name": "Launch docs", "active": true, "engine": "v2",
      "defaultModel": { "providerId": "lpr_seyali", "modelId": "qwen-coder" },
      "models": [{ "providerId": "lpr_seyali", "modelId": "qwen-coder", "name": "Qwen Coder" }]
    }
  ]
}
```

### `POST /v1/remote-sessions/create`

Start a new session on a computer, in a folder, with a first prompt.

```json
{ "computerId": "mac-3f2a9c1e", "workspaceId": "ws_7d1c", "prompt": "Draft the launch email", "title": null, "model": null, "waitMs": 0 }
```

| Field | Notes |
|---|---|
| `computerId` | Required. |
| `workspaceId` | Optional; `null` uses the computer's active folder. Must be one of the computer's workspaces when it reported any. |
| `prompt` | Required, 1 to 100 000 characters, not only spaces. |
| `title` | Optional, 1 to 120 characters; defaults to the prompt's first line. |
| `model` | Optional `{"providerId", "modelId", "variant"}` from the inventory. |
| `waitMs` | Optional, 0 to 20 000. Hold the answer until the computer started the session or failed, or this long. |

Response `200`, a **command view**:

```json
{
  "target": "desktop",
  "commandId": "rsc_4b0dad3ab31fe432d67c7814c38ebc47",
  "kind": "create",
  "state": "queued",
  "computerId": "mac-3f2a9c1e",
  "workspaceId": "ws_7d1c",
  "sessionId": null,
  "sessionRef": null,
  "expiresAt": "2026-12-22T20:09:06.927Z",
  "error": null
}
```

`state` is `queued` (waiting for or taken by the computer), `started` (create delivered), `attached` (attach delivered) or `failed` (then `error` is `{code, message, retryable}`). Once started, `sessionRef` and `sessionId` are set.

Errors: `404 unknown_computer`, `404 unknown_workspace`, `409 desktop_offline` (retryable), `409 remote_access_off`, `409 desktop_update_required`, `409 computer_disconnected`, `409 computer_busy` (more than 20 things wait for that computer; retryable).

### `POST /v1/remote-sessions/attach`

Reach a session that was started on the computer (one with `reach: "attachable"`).

```json
{ "computerId": "mac-3f2a9c1e", "workspaceId": "ws_7d1c", "sessionId": "ses_local1", "waitMs": 10000 }
```

Response `200`: a command view with `kind: "attach"`. If the session is already held, the answer is that holder's view with `state: "attached"` (or `started`) and no new command. Errors as for create, plus `409 session_access_denied` when the computer's access is not `all`.

### `GET /v1/remote-sessions/commands/{commandId}?waitMs=`

The current command view. With `waitMs`, waits until it is delivered or failed.

### Session requests: `read`, `send`, `stop`, `answer`

Each is a `POST` that names the session and queues one request for the computer. Name the session with **one** of:

- `sessionRef` (preferred);
- `commandId` (the command that holds it);
- `sessionId`, optionally with `workspaceId` and `computerId`.

Every body also takes `waitMs` (0 to 20 000). With `waitMs`, the console holds the answer until the computer answered or the time ran out. Without it, the answer is pending at once.

#### `POST /v1/remote-sessions/read`

```json
{ "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz", "from": "end", "cursor": null, "limit": 30, "waitMs": 10000 }
```

`from` defaults to `end` (newest page), `limit` to 30 (1 to 100). For older messages, pass the previous page's `nextCursor` as `cursor`.

Done:

```json
{
  "state": "done",
  "requestId": "rsr_5a6b...",
  "commandId": "rsc_4b0d...",
  "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz",
  "action": "read",
  "title": "Launch email",
  "status": "idle",
  "waitingFor": null,
  "lastError": null,
  "messageCount": 2,
  "from": "end",
  "messages": [
    { "id": "msg_user1", "role": "user", "createdAt": 1766400001000, "text": "Draft the launch email", "truncated": false, "toolCalls": [], "error": null },
    { "id": "msg_reply1", "role": "assistant", "createdAt": 1766400002000, "text": "Here is a draft...", "truncated": false, "toolCalls": [], "error": null }
  ],
  "nextCursor": null
}
```

The transcript fields are a [ReadResult](#readresult). Messages are oldest first.

#### `POST /v1/remote-sessions/send`

```json
{ "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz", "prompt": "Add a short PS", "messageId": "msg_k3j2h1", "model": null, "waitMs": 10000 }
```

`messageId` is optional (`msg_` and letters or digits, at most 160). Generate one per message the person sends and reuse it if you retry, so the computer never adds the message twice. Done: `{"state": "sent", ..., "messageId": "msg_k3j2h1", "alreadyPresent": false}`.

#### `POST /v1/remote-sessions/stop`

Interrupt the current turn: `{"sessionRef": "...", "messageId": null}`. Done: `{"state": "stopped", ..., "stopped": true, "reason": null}`. `stopped: false` with `reason: "different_turn"` means a newer turn runs; nothing was stopped.

#### `POST /v1/remote-sessions/answer`

Approve or reject a permission request:

```json
{ "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz", "kind": "permission", "requestId": "per_1", "decision": "once", "waitMs": 10000 }
```

`decision` is `once` or `reject`. `always` is refused with `400 always_not_supported`: a remote device never grants a standing permission. Answer a question with `{"kind": "question", "requestId": "q_1", "answers": [["Yes"]]}`, one list of chosen option labels (or free text where `custom` is true) per question. Dismiss a question with `{"kind": "dismiss", "requestId": "q_1"}`.

Done: `{"state": "answered", ..., "answeredRequestId": "per_1", "alreadyAnswered": false}`. `alreadyAnswered: true` means someone answered it on the computer first.

#### Answers while pending, and failures

While the computer has not answered:

```json
{ "state": "pending", "requestId": "rsr_820770c1b9d779aeb9d9cbb79475e6bf", "commandId": "rsc_4b0d...", "sessionRef": "srf_AZAo...", "action": "answer" }
```

Poll with `GET /v1/remote-sessions/requests/{requestId}?waitMs=10000`, or with Den's form `POST /v1/remote-sessions/read {"requestId": "rsr_...", "waitMs": 10000}`, or wait for the `request` event on the stream.

A request the computer failed is still `200`:

```json
{ "state": "failed", "requestId": "rsr_...", "commandId": "rsc_...", "sessionRef": "srf_...", "action": "send", "error": "ambiguous_send", "message": "The computer couldn't confirm the message was sent. Check the session before sending it again.", "retryable": false }
```

A finished request's answer stays readable for 2 minutes, then `404 unknown_request`. Under zero data retention it can be read once.

Errors when queueing: `400 invalid_request`, `404 unknown_session`, `404 unknown_command`, `409 session_not_attached` (attach first), `409 session_starting` (retryable), `409 command_failed`, `409 desktop_offline` (retryable), `409 remote_access_off`, `409 session_access_denied`, `409 desktop_update_required`, `409 computer_busy`.

### `GET /v1/remote-sessions/tail/{sessionRef}`

The newest transcript page the computer reported, from the console's short-lived memory, without asking the computer. Use it to draw a session at once, then `read` for more.

```json
{ "threadKey": "srf_AZAo...", "sessionRef": "srf_AZAo...", "tail": null, "updatedAt": null, "expiresAt": null }
```

`tail` is a [ReadResult](#readresult) or `null` (none reported in the last 15 minutes, or zero data retention). `updatedAt` and `expiresAt` are epoch ms.

### `GET /v1/remote-sessions/stream?sessionRef=`

A live [event stream](#event-streams) of the member's computers and sessions. Without `sessionRef`, everything of the member's; with it, one session, including its transcript tail as the computer reports it. Send `accept: text/event-stream`.

### Push devices

| Method and path | Body | Answer |
|---|---|---|
| `POST /v1/push/devices` | `{"token": "<APNs device token, hex>", "platform": "ios", "environment": "production", "name": "Dev's iPhone", "enabled": true}` | `201 {"device": Device}` |
| `GET /v1/push/devices` | | `{"devices": [Device]}` |
| `PATCH /v1/push/devices/{id}` | `{"enabled": false}` and/or `{"name": "..."}` | `{"device": Device}` |
| `DELETE /v1/push/devices/{id}` | | `204` |

`token` is the APNs token as 64 or more hexadecimal characters. `environment` is `sandbox` for development builds and `production` for TestFlight and App Store builds; when left out, the console's default from Security › Mobile app applies. `name` and `enabled` are optional. Registering a token again (on every launch, after `registerForRemoteNotifications`) updates it and moves it to the signed-in member. A member can have several devices. `enabled: false` mutes one device without removing it.

```json
{ "id": "dev_IT06hVy4IG7gC1tQ", "platform": "ios", "environment": "sandbox", "name": "Dev's iPhone", "enabled": true, "tokenSuffix": "abababab", "createdAt": 1797969546957, "updatedAt": 1797969546957 }
```

The full token is never returned. A device belongs to the personal key that registered it: signing out with that key removes it.

## Event streams

Both streams are standard Server-Sent Events over a long-lived `GET`:

```text
: connected

event: snapshot
data: {"ceiling":"all","optIn":false,"computers":[...],"sessions":[...]}

: keepalive

event: session
data: {"session":{...}}
```

- Each event is `event: <name>` then one `data: <JSON>` line, then a blank line.
- Lines starting with `:` are comments: `: connected` once, `: keepalive` every 25 seconds. A stream with no bytes for 60 seconds is dead: reconnect.
- There are no event ids and no replay. After reconnecting, the phone's stream starts with a fresh `snapshot`.
- The console closes a stream when its credential stops being valid (sign-out, suspension, disconnect). Do not reconnect after a `401`.

Phone stream events:

| Event | `data` | When |
|---|---|---|
| `snapshot` | The `GET /v1/sessions` body (filtered to one session with `?sessionRef=`) | On connect, and whenever a computer's inventory or session list changes. Replace the whole list. |
| `computer` | `{"computer": Computer}` | A computer goes online or offline. |
| `session` | `{"session": Session}`, plus `"tail": ReadResult` on a stream filtered to that session | A session's state, step, pending request or title changed, or an attach to it was queued (`reach: "connecting"`) or failed (`attachable` again). Replace that row. |
| `command` | A command view | A create or attach was queued, claimed, delivered or failed. |
| `request` | `{"requestId", "commandId", "sessionRef", "action", "state"}`, `state` being `pending`, `done`, `sent`, `stopped`, `answered` or `failed` | A request changed. Fetch its answer with `GET /v1/remote-sessions/requests/{requestId}`. |

Computer stream event: `remote_session_work_available`, described under [`GET /v1/automation-runners/events`](#get-v1automation-runnersevents).

## Command and request lifecycle

```text
phone                         console                            computer
  | POST create  --------------> command queued  ---event------->  |
  |                                                 <--GET work--- |
  |                                                 <--claim------ | journal it
  |                                  claimed                       | create session, send prompt
  |                                  delivered    <--complete----- | journal result
  | <---- event: command (started)                                 |
  |                                  progress     <--session------ | running, waiting, idle...
  | <---- event: session (+ push if it needs approval)             |
  | POST answer -----------------> request queued ---event------>  |
  |                                                <--pending----- |
  |                                                <--claim------- |
  |                                  done          <--complete---- | answer once
  | <---- event: request (answered), or the held POST returns      |
```

| Thing | Expires | Then |
|---|---|---|
| Queued command | 10 minutes without a claim | Failed, `command_expired` (retryable). A computer may still acknowledge a late delivery. |
| Queued request | 2 minutes without a claim | Failed, `request_expired` (retryable). |
| Claimed request | 1 minute after its `expiresAt` without an answer | Failed, `no_answer` (retryable). A later answer from the computer is accepted and replaces it. |
| Finished request answer | 2 minutes | Forgotten (`404 unknown_request`). |
| Finished command | 1 hour, unless it holds a session | Forgotten. |
| Transcript tail | 15 minutes after the last report | Forgotten. |

A session is held by one command: the create that started it, or the attach that opened it. Holding lasts until the computer is disconnected or the console restarts. While the computer reports `access` other than `all`, requests to an attached session are refused with `session_access_denied`; they work again once it reports `all`. A held session stays in the list even when the computer stops listing it.

## Errors

Every error answer is JSON with a stable `error` code:

```json
{ "error": "desktop_offline", "message": "This computer is offline. Open Seyali Agent on it, or try again when it's back.", "retryable": true }
```

`message` is written for the person and may be shown as is. `retryable: true` means the same call may succeed later without anything changing on the phone.

| Status | `error` | Who gets it | Meaning |
|---|---|---|---|
| 400 | `invalid_request` | both | The body failed validation; `message` names the field. |
| 400 | `always_not_supported` | phone | `decision: "always"` from a phone. |
| 401 | `invalid_token` | both | Sign in again, or mint a new runner token. |
| 403 | `computer_disconnected` | computer | An admin disconnected it. Stop until the member signs in again. |
| 404 | `unknown_computer`, `unknown_workspace`, `unknown_session`, `unknown_command`, `unknown_request`, `unknown_device` | phone | Not found, or not the member's. |
| 404 | `command_not_found`, `request_not_found` | computer | Not for this computer. |
| 409 | `desktop_offline` | phone | The computer has not been seen for 150 seconds. Retryable. |
| 409 | `computer_busy` | phone | Too much is waiting for that computer. Retryable. |
| 409 | `remote_access_off` | phone | The computer's owner, or the organization, turned remote access off. |
| 409 | `session_access_denied` | phone | The computer only allows sessions a phone started. |
| 409 | `desktop_update_required` | phone | The computer's app lacks the capability for this. |
| 409 | `computer_disconnected` | phone | An admin disconnected the computer. |
| 409 | `session_not_attached` | phone | Attach to the session first. |
| 409 | `session_starting` | phone | The create or attach has not been delivered yet. Retryable. |
| 409 | `command_failed` | phone | The command that would hold the session failed. |
| 409 | `command_expired`, `command_completed`, `request_expired`, `request_completed` | computer | Skip the item. |
| 409 | `command_session_retired`, `command_session_stale` | computer | See the progress report section. |
| 409 | `automation_runner_identity_conflict` | computer | Another member owns this `runnerId`. |

Request failures reported by the computer arrive as `state: "failed"` answers (`200`), with codes such as `stale_request`, `invalid_answer`, `ambiguous_send`, `ambiguous_answer`, `session_unavailable`, `unknown_receipt`, `openwork_unreachable`, `operation_timeout`, `remote_access_off`, `session_access_denied`, `request_expired` and `no_answer`.

## Shared shapes

### Pending

A permission request:

```json
{ "kind": "permission", "requestId": "per_1", "title": "Run a command", "detail": "In Launch docs", "command": "npm test" }
```

A question:

```json
{
  "kind": "question",
  "requestId": "q_1",
  "questions": [
    { "header": "Tone", "question": "Which tone should the email use?", "options": [{ "label": "Formal", "description": "" }, { "label": "Friendly", "description": "" }], "multiple": false, "custom": true }
  ]
}
```

Text only. Never turn it into links, and never run anything from it.

### ReadResult

```json
{
  "title": "Launch email",
  "status": "idle",
  "waitingFor": null,
  "lastError": null,
  "messageCount": 14,
  "from": "end",
  "messages": [
    {
      "id": "msg_reply1",
      "role": "assistant",
      "createdAt": 1766400002000,
      "completedAt": 1766400009000,
      "text": "Here is a draft...",
      "truncated": false,
      "toolCalls": [{ "id": "call_1", "name": "bash", "status": "completed", "input": "npm test", "output": "ok", "error": null, "truncated": false }],
      "error": null,
      "parts": [
        { "type": "reasoning", "text": "The tests pass, so...", "durationMs": 1200 },
        { "type": "tool", "id": "call_1", "name": "bash", "status": "completed", "title": "Run tests", "input": "npm test", "output": "ok", "error": null, "truncated": false },
        { "type": "text", "text": "Here is a draft..." }
      ]
    }
  ],
  "nextCursor": "c_20",
  "historyScope": "full",
  "pending": null,
  "pendingItems": []
}
```

Limits: 100 messages a page, 20 000 characters of `text` a message, 2000 characters per tool field, 200 parts a message. `parts` (in order) is optional; older computers send only `text` and `toolCalls`. A user message's `parts` may start with `{ "type": "image", "mime": "image/png", "name": "shot.png", "bytes": 245760 }` for each image attached on the computer; the image itself never leaves the computer, and phones that do not know the type skip it. `historyScope` is `full` or `context` (only the current context is available). `pendingItems` lists up to 5 open requests, `pending` first.

## Push notifications

The console sends a notification to every enabled device of the session's owner when:

| `kind` | Alert body | When |
|---|---|---|
| `permission` | A session needs your approval | A held session reports a permission request it did not report before. |
| `question` | A session has a question for you | A held session reports a new question. |
| `finished` | A session finished | A held session that was running (or was just given a prompt) reports `idle`. |
| `failed` | A session failed | Same, but it reports `error`. |
| `test` | Notifications from Seyali work | An admin pressed Send test. |

Each permission or question notifies once per `requestId`. Each kind notifies at most once a minute per session. Only sessions the phone started or attached report progress, so only those notify.

The payload has **no task content**: no title, prompt, step, command, folder or reply. Only a fixed alert and opaque ids. The phone fetches details from the console after it opens.

```json
{
  "aps": {
    "alert": { "title": "Seyali Agent", "body": "A session needs your approval" },
    "sound": "default",
    "thread-id": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz"
  },
  "sessionRef": "srf_AZAo353tbMteCm7fsDjFVnyP00KM3krz",
  "computerId": "mac-3f2a9c1e",
  "kind": "permission"
}
```

`sessionRef` and `computerId` are `null` for `test`. Headers: `apns-push-type: alert`, `apns-priority: 10`, `apns-topic: <bundle id>` (default `org.paraframes.seyali-agent.ios`), `apns-expiration` one day ahead, and `apns-collapse-id: <sessionRef>`, so a newer notification about a session replaces the older one.

On tap, open the session with `sessionRef`: call `GET /v1/sessions` (or open the stream with `?sessionRef=`), then show `pendingDetail` to approve or reject.

Sending: HTTP/2 to `api.push.apple.com` (production devices) or `api.sandbox.push.apple.com` (sandbox devices), path `/3/device/<token>`, with a provider token: an ES256 JWT with header `{"alg": "ES256", "kid": "<Key ID>"}` and claims `{"iss": "<Team ID>", "iat": <seconds>}`, signed with the `.p8` key and reused for 50 minutes. When Apple answers `410`, or `400` with `BadDeviceToken` or `Unregistered`, the console removes that device. A `403` (for example `InvalidProviderToken`) signs a new token next time; Send test shows the reason.

APNs is the only service outside the company network that remote sessions use. It receives the device token, the fixed alert text and the opaque ids above, nothing else.

Admins configure it in Security › Mobile app: Apple Team ID, Key ID, the `.p8` key (stored on the console, shown only as "set", never returned), bundle ID and default environment.

## What the console stores

| Data | Where | How long |
|---|---|---|
| Computers: id, owner, platform, app version, capabilities, label, last seen, disconnected time | Database (`automation_runners`) | Until the member is removed |
| Push devices: token, owner, key, environment, name, muted | Database (`push_devices`) | Until removed, signed out, or reported gone by Apple |
| APNs settings, organization ceiling | Database (`settings`), key redacted in every answer | Until changed |
| Audit: who created, attached, sent, stopped or answered, on which computer and session, and permission decisions | Database (`audit`), and the SIEM if configured | Audit retention. Never the prompt, the answer text or the transcript. |
| Commands, requests and their results (prompts, transcript pages) | Memory only | See [lifecycle](#command-and-request-lifecycle); a prompt is dropped once the computer acknowledges it |
| Folder names, session titles, states, steps, pending requests | Memory only | While the computer reports them |
| Transcript tail and last-answer preview | Memory only | 15 minutes; never under zero data retention |

Nothing a session says is written to the database, so `applyRetention` and legal holds have nothing of remote sessions to delete or keep. Under zero data retention (organization-wide or for any of the member's groups) the console only relays: tails and previews are not kept even in memory, and a read answer is forgotten as soon as the phone has it.

A console restart forgets commands, requests and session state. Computers keep working: their progress reports for forgotten commands get `command_not_found` and stop, and their next inventory and session reports fill the list again. A session the phone started before the restart can be attached again when the computer allows `all`.

## What is not implemented from Den's protocol

| Den feature | Why it is left out |
|---|---|
| Cloud chats, cloud computers, sandboxes, shared org computers, `/v1/cloud/*` | Seyali has no cloud runtimes for interactive sessions; every session runs on a member's own computer. |
| Registered clients (`POST /v1/remote-sessions/registered`) and bound sessions (`/v1/remote-sessions/bound`, Den's `snapshot`/`update` stream of sessions bound to a parent cloud session) | Both tie a remote session to a parent session in Den's cloud agent. The phone uses `GET /v1/sessions` and the stream above instead. |
| Batched status long-poll (`POST /v1/remote-sessions/status`) | The phone gets the same information live from the event stream. |
| Creating sessions through Den's agent tools (`remote-session:create` and friends over MCP) | The phone calls `POST /v1/remote-sessions/create` directly. |
| Organization remote-session settings API (`/v1/org/remote-session-settings`) | The ceiling and opt-in are set by admins in Security › Mobile app. |
| Approving a permission "always" from another device | The protocol forbids it: a remote device answers `once` or `reject`. |
| Renaming a session | No runner command exists for it. |
| `computer_shell_v1` (shell commands in shared sandbox folders) | Not accepted at registration; no shared sandboxes. |
| Durable command storage on the server | Kept in memory on purpose; the computer's journal is the durable side. |
