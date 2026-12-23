# Cloud handoff: API for the Mac app

This document is the contract between the Seyali Admin Console and the Seyali Agent Mac app for **cloud handoff**: when a person's Mac goes offline while one of their agent sessions is working, the session moves to a private cloud copy on the console, keeps going there, and moves back when the Mac returns.

It covers what the Mac saves while a session runs, every endpoint the Mac calls, when and how a session moves, what the person's iPhone sees, the package the Mac receives when it is back, and how the Mac applies it. Field names, status codes and error codes are exact. The phone needs no new API: it sees the cloud copy through the existing [remote sessions](remote-sessions.md) API, on a computer named "Cloud".

The Electron desktop app never calls these endpoints, and nothing in the remote-sessions runner protocol changed.

## Contents

1. [The lifecycle in one page](#the-lifecycle-in-one-page)
2. [Basics](#basics)
3. [Words used here](#words-used-here)
4. [States](#states)
5. [Turning it on](#turning-it-on)
6. [What the Mac saves](#what-the-mac-saves)
7. [Endpoints](#endpoints)
8. [When a session moves](#when-a-session-moves)
9. [In the cloud](#in-the-cloud)
10. [Coming back](#coming-back)
11. [The return package](#the-return-package)
12. [Applying a return on the Mac](#applying-a-return-on-the-mac)
13. [Retention and deletion](#retention-and-deletion)
14. [Limits](#limits)
15. [Errors](#errors)
16. [Engine facts the Mac relies on](#engine-facts-the-mac-relies-on)
17. [Cases to handle](#cases-to-handle)

## The lifecycle in one page

```
Mac online, session running
  after each finished agent step:  checkpoint (session export + changed files)  ->  console stores it
  when the session starts, waits or goes idle:  status report
Mac stops reporting for 2 minutes while the session was running or waiting,
or the person quits Seyali Agent and the Mac says it is leaving (POST /v1/handoff/leave)
  console restores the folder from the checkpoint into a private cloud folder,
  imports the session into its own engine, sends "Continue where you left off."
  the phone sees the session on the computer "Cloud": follow, send, stop, Allow once / Deny
Mac comes back online
  console pauses the cloud run at the next step boundary, exports the session,
  lists the cloud's file changes against the checkpoint, and offers a return package
  Mac downloads it, applies the files, replaces its copy of the session, continues if it was mid-task
  Mac acknowledges; the console deletes the cloud folder, the session copy and every blob
```

Nothing moves unless the organization allows cloud handoff (on by default) and the person turned it on for that Mac.

## Basics

| Item | Value |
|---|---|
| Base URL | `https://<console host>/api/den`, the same as the remote-sessions computer API. Every path below is relative to it. |
| Credential | `authorization: Bearer <runner token>`, from `POST /v1/session-runners/token` (see [remote sessions](remote-sessions.md#post-v1session-runnerstoken)). The same token the Mac's runner uses; a call with it also counts as the Mac being seen. |
| Body | JSON (`content-type: application/json`), except blob uploads and downloads, which are raw bytes (`application/octet-stream`). |
| Time | Epoch milliseconds (integers) everywhere in this API. |
| Hashes | sha256, lowercase hex, 64 characters. |
| Ids | `hof_...` a handoff, `chk_...` a checkpoint. Opaque strings, at most 80 characters. |
| `workspaceId`, `sessionId` | The Mac's own ids: the `RunnerWorkspaceID` it reports in its inventory and session list, and the engine's session id. Use exactly the same values in both APIs. |

Unknown fields in responses must be ignored. Unknown fields in requests are dropped.

## Words used here

| Word | Meaning |
|---|---|
| **Handoff** | The console's record for one session of one Mac: `(member, computer, workspaceId, sessionId)`. At most one is active per session at a time. |
| **Checkpoint** | A copy of the session (its engine export) and its folder's files, saved after a finished step. The console keeps the newest committed one. |
| **Blob** | File content, stored once per person and addressed by its sha256. |
| **Cloud copy** | The private folder, engine data and session the console runs while the Mac is away. |
| **Return package** | The cloud's session export and its file changes, waiting for the Mac. |
| **Step** | One assistant message of the engine: a model call and the tools it ran. A step is finished when the message has `time.completed`. |

## States

| `state` | Where the session lives | What happens next |
|---|---|---|
| `local` | On the Mac. The console knows its status but has no checkpoint. | The first committed checkpoint makes it `checkpointed`. |
| `checkpointed` | On the Mac, with a committed checkpoint. | Moves to the cloud if the Mac goes offline while the session is running or waiting. Deleted after a day idle. |
| `moving` | Being restored into the cloud. | `cloud`, or `failed`. |
| `cloud` | In the cloud. The Mac must not run it. | `returning` as soon as the Mac is back. |
| `returning` | Paused in the cloud, the return package is being built or waits for the Mac. `returnReady` says which. | `returned` when the Mac acknowledges. |
| `returned` | Back on the Mac. Content deleted; only the record remains, for 7 days. | Deleted. |
| `discarded` | The person, an admin or expiry discarded it. Content deleted. | Deleted after 7 days. Records that never moved are deleted at once. |
| `failed` | Moving failed (`error` says why). Content deleted. The Mac's own copy is untouched. | Deleted after 7 days. |

`local`, `checkpointed`, `moving`, `cloud` and `returning` are **active**. The next checkpoint after a terminal state starts a new handoff.

`reason` explains why a `checkpointed` session that would move does not:

| `reason.code` | Meaning |
|---|---|
| `organization_off` | The organization turned cloud handoff off. |
| `computer_off` | The person turned it off for this Mac. |
| `cloud_unavailable` | The console has no cloud worker set up. |
| `no_console_url` | The console has no address the cloud engine can reach Seyali Guard at. |
| `sandbox_unavailable` | Cloud sessions must run in the console's sandbox, and its host cannot run it right now. |
| `cloud_busy` | The cloud runs as many sessions as it may. It moves when a place frees up. |
| `checkpoint_stale` | The newest checkpoint is older than the last finished step by more than 5 minutes, so moving would lose work. |
| `member_inactive` | The account is suspended. |

`POST /v1/handoff/leave` can also answer `no_checkpoint` (the session has no committed checkpoint) and `session_idle` (its newest status is `idle`) for a session that stays on the Mac.

## Turning it on

Two switches, both must be on:

- **Organization**: Security settings, "Cloud handoff", on by default. Admins also set the size limits there.
- **This Mac**: the person's choice in the Mac app, sent with `PUT /v1/handoff/settings`. The console stores it per computer. A Mac that never sent it counts as off. Turning it off deletes this Mac's checkpoints (sessions already in the cloud still come back).

The Mac shows the switch with the facts the person needs: while it is on, the Mac copies the session and its folder to the company console after each step, ignoring what git ignores, and those copies are deleted when the session comes back, when it is discarded, when the switch is turned off, or after 7 days.

## What the Mac saves

### When

- **Status reports** (`PUT /v1/handoff/status`): when a session starts working, when it starts or stops waiting for the person, and when it goes idle (finished, failed or stopped). Each report carries `lastStepAt`, the time the session's newest step finished. These are small and need no upload.
- **Heartbeats**: while any session is running or waiting, repeat its status report **every 20 seconds**. The console treats 60 seconds without a call from the Mac as the Mac being offline, even when its event stream still looks open (see [When a session moves](#when-a-session-moves)).
- **Checkpoints**: while a session is running or waiting, after each finished step: when an assistant message gets `time.completed`. Take the session export and the folder's file list right then, before the next step changes files. If the previous checkpoint is still uploading, skip this one and take the next; the console tolerates a checkpoint up to 5 minutes older than `lastStepAt`.
- When the session goes idle, send a status report. No checkpoint is needed: an idle session never moves.

A checkpoint is three calls: begin (send the manifest, learn which blobs are missing), upload the missing blobs, commit.

### The file set

The Mac decides which files belong to the folder:

1. **Never** the `.git` directory, at any depth, and nothing that is not a regular file or a symbolic link (no sockets, devices or pipes). Directories are implied by their files; empty directories are not kept.
2. **Git folders** (the folder is in a git work tree): the files `git ls-files --cached --others --exclude-standard -z` lists, run from the folder. That is tracked files plus untracked files git does not ignore. Send `git: true`, and in `ignores` the patterns of `.git/info/exclude` and of the global excludes file (`core.excludesFile`), so the console's walk on return ignores what the Mac ignored.
3. **Other folders**: every file except those matching these patterns at any depth, with gitignore meaning: `node_modules/`, `.build/`, `DerivedData/`, `dist/`, `build/`, `.venv/`, `__pycache__/`, `.DS_Store`. Send `git: false` and `ignores: []`. `GET /v1/handoff/settings` returns this list as `defaultIgnores`.
4. **Symbolic links** are sent as links with their target text, never followed. The cloud recreates only links whose target is relative and stays inside the folder; others are left out there and never reported as deleted.
5. **Paths** are relative to the folder, `/`-separated, UTF-8 exactly as the file system returns them, with no `.` or `..` segments, no leading `/`, no backslash and no NUL, each segment at most 255 bytes, the whole path at most 4096 characters.
6. **Mode**: the file's permission bits (`st_mode & 0o7777`). The cloud keeps the executable bit; the return reports a change of the executable bit as a write.
7. **Limits** (from `GET /v1/handoff/settings`): every file at most `maxFileBytes` (default 100 MB), the files plus the session export at most `maxFolderBytes` (default 2 GB), at most `maxFiles` (100,000) files. Check them before you begin and show the console's message when it refuses anyway (`file_too_large`, `checkpoint_too_large`, `too_many_files`). Do not drop files silently: a checkpoint that leaves out a file the session needs would continue on the wrong folder.

### The session export

The session blob is the UTF-8 JSON of the `data` object the engine returns for `GET /api/experimental/session/{sessionID}/export`: `{"info": {...}, "messages": [...]}`. Serialize it once, hash those exact bytes and upload the same bytes. Only top-level sessions can move (`info.parentID` must be absent). See [Engine facts](#engine-facts-the-mac-relies-on).

### Manifests: full and delta

The first checkpoint of a handoff, and any checkpoint after `base_mismatch`, is **full**: `baseCheckpointId: null` and `files` lists every file. Later checkpoints may be a **delta**: `baseCheckpointId` names the handoff's newest committed checkpoint, `files` lists the files that are new or changed since it, and `deleted` lists the paths that are gone. The console builds the full list from the base. Send a full manifest whenever you are unsure what the console has.

## Endpoints

All endpoints need the runner token and only ever act on the calling computer's own handoffs. Another person's handoff, checkpoint or blob answers 404.

### `GET /v1/handoff/settings`

What applies to this Mac.

```json
{
  "organization": { "enabled": true },
  "computer": { "enabled": false },
  "cloud": { "available": true, "reason": null },
  "limits": { "maxFolderBytes": 2147483648, "maxFileBytes": 104857600, "maxFiles": 100000, "maxSessionBytes": 268435456 },
  "offlineMoveMs": 120000,
  "retentionMs": 604800000,
  "defaultIgnores": ["node_modules/", ".build/", "DerivedData/", "dist/", "build/", ".venv/", "__pycache__/", ".DS_Store"]
}
```

`cloud.reason`, when not null, is `{ "code", "message" }` with a code from the [reason table](#states). Save checkpoints only while `organization.enabled`, `computer.enabled` and `cloud.available` are all true. Fetch this when the app starts, when the person opens the setting, and every hour.

### `PUT /v1/handoff/settings`

Request: `{ "enabled": true }`. Response: the same shape as `GET`. Audited as `handoff.computer_enabled` or `handoff.computer_disabled`. Turning it off discards this Mac's `local` and `checkpointed` handoffs.

### `PUT /v1/handoff/status`

```json
{ "workspaceId": "wsp_8f2c", "sessionId": "ses_01JQ7", "folderName": "launch-docs", "status": "running", "lastStepAt": 1766440000000 }
```

`status` is `running`, `waiting` (waiting for the person to approve or answer) or `idle`. `lastStepAt` is the time the newest step finished, or null before the first. `folderName` is the folder's display name (at most 120 characters); the phone shows it for the cloud copy.

Response: `{ "handoff": <Handoff> | null }`. Null when handoff is off, or for an idle session the console does not track. A running session with no checkpoint yet becomes a `local` handoff. Reports for a session that is in the cloud change nothing and return its handoff, so the Mac learns where it is.

### `POST /v1/handoff/leave`

The Mac is about to stop reporting: the person quits Seyali Agent (or closes its window, which quits it) while a session is running or waiting. Save a final checkpoint of each such session first, then call this. The console counts the Mac as offline for two minutes already, so its working sessions move at once instead of after the [offline delay](#when-a-session-moves).

```json
{ "sessions": [{ "workspaceId": "wsp_8f2c", "sessionId": "ses_01JQ7", "lastStepAt": 1766440000000 }] }
```

`sessions` lists 1 to 100 sessions the Mac wants moved, each with the time its newest step finished (`lastStepAt`, or null), which updates the handoff as a status report would. The leaving mark applies to the whole Mac: every `checkpointed` session of it that is running or waiting moves, listed or not, as it would after two minutes offline.

Response:

```json
{
  "items": [
    { "workspaceId": "wsp_8f2c", "sessionId": "ses_01JQ7", "moving": true, "handoff": <Handoff>, "reason": null },
    { "workspaceId": "wsp_8f2c", "sessionId": "ses_9QK2A", "moving": false, "handoff": <Handoff>, "reason": { "code": "checkpoint_stale", "message": "..." } }
  ]
}
```

`moving` is true when the session is moving or already in the cloud. Otherwise `reason` says why it stays: `no_checkpoint` (no committed checkpoint, `handoff` may be null), `session_idle`, or a code from the [reason table](#states). `cloud_busy` still moves when a place frees up, while the Mac stays away. Calling again is harmless and answers the same.

The Mac counts as leaving until its next call with a runner token, a new event stream, or a new runner token for the same computer (the app opening again). That call is the Mac coming back: sessions that moved come back through the normal [return](#coming-back), and sessions that did not move stay on the Mac.

Audited as `handoff.leave` with the number of sessions listed and moving, never their ids or names.

Errors: `400 invalid_request`, `403 handoff_off`, `409 handoff_off_here`, `503 cloud_unavailable`, `503 no_console_url` or `503 sandbox_unavailable`. When the call fails or cannot be made, quit anyway: the two-minute rule still moves a session whose checkpoint is fresh.

### `POST /v1/handoff/checkpoints`

Begin a checkpoint.

```json
{
  "workspaceId": "wsp_8f2c",
  "sessionId": "ses_01JQ7",
  "folderName": "launch-docs",
  "sessionStatus": "running",
  "stepAt": 1766440000000,
  "baseCheckpointId": null,
  "git": true,
  "ignores": ["*.local"],
  "session": { "sha256": "9f2a...e1", "size": 48211 },
  "files": [
    { "path": "src/app.ts", "kind": "file", "sha256": "1c3d...77", "size": 912, "mode": 420 },
    { "path": "scripts/run.sh", "kind": "file", "sha256": "aa01...0b", "size": 120, "mode": 493 },
    { "path": "current", "kind": "symlink", "target": "releases/v2" }
  ],
  "deleted": []
}
```

| Field | Rules |
|---|---|
| `sessionStatus` | `running`, `waiting` or `idle` at the moment of the checkpoint. |
| `stepAt` | When the step this checkpoint follows finished. |
| `baseCheckpointId` | Null for a full manifest; the newest committed checkpoint id for a delta. |
| `git`, `ignores` | How the Mac chose the file set; see [The file set](#the-file-set). At most 1000 patterns. |
| `session` | sha256 and size of the session blob, 2 bytes to 256 MB. |
| `files` | At most 100,000 entries; no path twice. A file entry has `sha256`, `size` and `mode`; a symlink entry has `target`. |
| `deleted` | Only with a base. Paths removed since the base. |

Response `201`:

```json
{ "checkpointId": "chk_Vb3...", "handoffId": "hof_Q1x...", "missing": ["1c3d...77", "9f2a...e1"], "expiresAt": 1766443600000, "files": 412, "bytes": 1873201 }
```

`missing` lists the blobs to upload, each once, whatever number of files share it. Content the console already holds for this person is never listed. Upload them and commit before `expiresAt` (one hour); an uncommitted checkpoint is then deleted. Beginning a new checkpoint replaces this session's uncommitted one.

Errors: `400 invalid_request` (a bad path, a duplicate, a malformed field), `403 handoff_off`, `409 handoff_off_here`, `503 cloud_unavailable`, `503 no_console_url` or `503 sandbox_unavailable`, `409 base_mismatch` (with the console's `checkpointId`: send a full manifest), `409 session_in_cloud` (with `handoff`), `413 file_too_large` (with `files: [{ path, size }]` and `maxFileBytes`), `413 checkpoint_too_large` (with `bytes`, `maxFolderBytes`), `413 too_many_files`.

### `PUT /v1/handoff/blobs/{sha256}`

Upload one missing blob. Body: the raw bytes. Send `content-length` when you know it. Uploads stream to disk.

Responses: `201 { "sha256", "size", "created": true }` when stored, `200` with `"created": false` when the console already has it (uploading twice is harmless).

Errors: `400 hash_mismatch` (the bytes do not hash to the address), `400 size_mismatch` (not the size the checkpoint lists), `404 blob_not_expected` (no uncommitted checkpoint of yours lists this hash). A failed upload leaves nothing behind; retry it.

### `POST /v1/handoff/checkpoints/{checkpointId}/commit`

Body: `{}`. Makes the checkpoint the handoff's newest. The previous committed checkpoint is deleted, and content no checkpoint of this person uses any more is deleted with it.

Response: `{ "checkpointId": "chk_...", "handoff": <Handoff> }`. Committing twice returns the same answer.

Errors: `404 unknown_checkpoint`, `409 blobs_missing` (with `missing`: upload them and commit again), `409 session_in_cloud`.

### `GET /v1/handoff/sessions`

This Mac's handoffs, active and recent, newest first: `{ "items": [<Handoff>] }`.

A **Handoff**:

```json
{
  "handoffId": "hof_Q1x...",
  "workspaceId": "wsp_8f2c",
  "sessionId": "ses_01JQ7",
  "state": "cloud",
  "sessionStatus": "running",
  "checkpoint": { "checkpointId": "chk_Vb3...", "stepAt": 1766440000000, "committedAt": 1766440001200, "files": 412, "bytes": 1873201 },
  "reason": null,
  "error": null,
  "movedAt": 1766440300000,
  "returnReady": false,
  "updatedAt": 1766440300500,
  "expiresAt": 1767045100000
}
```

`checkpoint` is null once content is deleted. `checkpoint.bytes` counts the files only, without the session export. `error` is `{ "code", "message" }` for `failed` and `discarded` records, otherwise null.

### `GET /v1/handoff/returns?waitMs=`

Call this when the Mac connects (app start, wake from sleep, network back) **before** resuming any session, and every 30 seconds while a session of this Mac is in the cloud. The call itself tells the console the Mac is back, and starts bringing back every session of this Mac that is in the cloud.

`waitMs` (0 to 20000) holds the answer until every listed item is ready or the time is up.

```json
{
  "items": [
    { "handoffId": "hof_Q1x...", "workspaceId": "wsp_8f2c", "sessionId": "ses_01JQ7", "state": "returning", "returnReady": true, "packagePath": "/v1/handoff/sessions/hof_Q1x.../return", "...": "the other Handoff fields" }
  ]
}
```

Items are this Mac's handoffs in `moving`, `cloud` or `returning`. `packagePath` is set once `returnReady` is true. While an item is listed, its session belongs to the cloud: show it as "Coming back from the cloud", and do not run, prompt or checkpoint it.

### `GET /v1/handoff/sessions/{handoffId}/return`

The [return package](#the-return-package). Errors: `404 unknown_handoff`, `409 return_not_ready` (with `handoff`).

### `GET /v1/handoff/blobs/{sha256}`

Download a blob of one of this Mac's return packages (the session export, or a written file). Raw bytes, `content-type: application/octet-stream`, `content-length` set. Verify the sha256 before using it. Only blobs a return package of this Mac names can be downloaded: `404 unknown_blob` otherwise.

### `POST /v1/handoff/sessions/{handoffId}/ack`

After the Mac has applied the package and replaced its session:

```json
{ "applied": true, "conflicts": 2 }
```

`conflicts` is the number of files saved as `.cloud` copies (a count only, never names). The console then deletes the cloud folder, the engine data, the checkpoints and every blob no longer needed, and the handoff becomes `returned`. Response: `{ "handoff": <Handoff> }`. Acknowledging twice returns the same answer.

Errors: `404 unknown_handoff`, `409 return_not_ready`.

### `POST /v1/handoff/discard`

Body: `{ "handoffId": "hof_..." }`, or `{ "workspaceId": "...", "sessionId": "..." }` for the session's active handoff. Deletes the handoff's checkpoints, cloud copy and return package. Response: `{ "discarded": true }`, or `false` when there was nothing active.

Call it when the person deletes a session on the Mac, and when the person chooses "Discard the cloud's work" for a session that is coming back. Discarding a session that is in the cloud loses the work done there.

## When a session moves

Every 15 seconds the console looks at each `checkpointed` handoff and moves it when all of this holds:

1. **The Mac is offline, and has been for 2 minutes**, or it said it is leaving with `POST /v1/handoff/leave` and has not called since (then it moves at once). The Mac counts as offline from the earlier of:
   - the remote-sessions presence: 10 seconds after its last event stream closed, or 150 seconds after its last call when it has no stream;
   - 60 seconds after its last call or new event stream. A Mac that sleeps or loses its network often leaves its event stream half open on the console's side for many minutes, so the console does not wait for the stream to close; this is why the Mac sends heartbeats.

   The 2 minutes count from that moment. A Mac that closes its lid while a session runs moves the session about 3 minutes after its last heartbeat.
2. **The session was working**: its newest `sessionStatus` (from a checkpoint or a status report) is `running` or `waiting`.
3. **The checkpoint is fresh**: the newest committed checkpoint's `stepAt` is at most 5 minutes older than the newest `lastStepAt`. Otherwise `reason` is `checkpoint_stale` and the session stays on the Mac.
4. The organization and this Mac have handoff on, the person's account is active, the cloud worker is set up, and the cloud has room. Otherwise `reason` says which.

Moving:

1. The handoff becomes `moving`.
2. The console creates `<handoff root>/<handoffId>/` (mode 0700) with `work`, `home`, `tmp` and XDG folders, and restores the checkpoint's files into `work` with their modes and safe links.
3. It issues the person a personal key that lives 24 hours (renewed as needed, revoked on return or discard), starts an engine for this handoff, and imports the session export into it with the cloud folder as its location. The session keeps its id.
4. It sends the session this prompt, with the Mac path from the export:

   > Continue where you left off. The Mac this session ran on went offline, so it moved to a private cloud copy of its folder. The folder that was at /Users/dev/launch-docs is now at /srv/seyali/handoff/hof_Q1x/work; use paths under the new folder. Files git ignores, and files over the size limit, were not copied.

5. The handoff becomes `cloud`. Audited as `handoff.moved` (ids, file count and size only).

If any step fails, the handoff becomes `failed` with `error.code` `move_failed` (or `session_invalid` for an export that is not this session), the cloud folder is deleted, and the session stays on the Mac as it was.

## In the cloud

**One engine per handoff.** Each cloud session runs in its own `seyali serve --stdio` on loopback, with its own HOME, TMPDIR and XDG folders under the handoff's folder, a minimal environment (`PATH`, `LANG`, those folders, `PARAFRAMES_MODEL_BASE_URL=<console>/v1`, `PARAFRAMES_MODEL_API_KEY_FILE` and `OPENCODE_SERVER_PASSWORD_FILE`) and a random server password. Model calls go through Seyali Guard with the person's own key, and the engine fetches the person's agent rules from the console, so the same models, budgets, DLP and rules apply as on the Mac. A separate engine per handoff keeps people's keys and rules apart, and deleting the handoff's folder deletes everything the engine wrote.

**Secrets live in files, not in the environment.** Every engine runs as the console's own Unix user, and any process of a user can read another's environment in `/proc/<pid>/environ`. So the console writes the person's short-lived key to `<handoff>/secrets/model-key` and the engine's password to `<handoff>/secrets/server-password-<random>` (both mode 0600), and passes only their paths. The engine reads the key from the file on every use, so a renewed key needs no new variable. The console deletes the password file as soon as the engine is listening, and the sandbox lets a run read only the files it is given, never list the folder, so the agent's own commands cannot learn the engine's password and answer its own approvals. `PARAFRAMES_MODEL_API_KEY` and `OPENCODE_SERVER_PASSWORD` still work for engines a person starts on their own Mac.

**The sandbox.** With **Security › Cloud sandbox** on (the default on a host that supports it), the engine starts through the `seyali-sandbox` launcher (`sandbox/seyali-sandbox.c`, compiled by `seyali-admin sandbox prepare`) in its own cgroup, so the engine and every command the agent runs can read the system and the shared toolbox, write only the handoff's `work`, `home`, `tmp` and `xdg` folders, and read only the secret files it is given. Other handoffs, cloud Automations, the console's database and keys, and the service user's home are out of reach. The folder the Mac sees as `/Users/...` is `<handoff>/work`, and `python`, `pip`, `uv`, `node` and `npm` come from the toolbox; `pip install`, `uv pip install` and `npm install -g` go into the session's own home. There is no `apt`. If the sandbox is on but the host cannot run it, sessions stay on their Macs with `reason: sandbox_unavailable`. The console's README describes what the sandbox does not cover.

**How many.** At most `SEYALI_HANDOFF_CONCURRENCY` cloud sessions run at once (default: the cloud worker's concurrency). More wait as `checkpointed` with `reason: cloud_busy`.

**The phone sees "Cloud".** Each person with a session in the cloud gets one virtual computer, `seyali-cloud-<memberId>`, in `GET /v1/sessions`:

```json
{ "computerId": "seyali-cloud-mem_7Hq...", "label": "Cloud", "platform": null, "kind": "cloud", "online": true, "effectiveAccess": "all", "...": "the usual computer fields" }
```

`kind` is new on every computer (`"computer"` or `"cloud"`); `platform` stays null for the Cloud so clients that only accept `darwin`, `win32` and `linux` keep working. The session is listed under the Cloud with the same `sessionId` and `workspaceId` as on the Mac, `workspaceName` the Mac's folder name, and `reach: "reachable"`: the phone needs no attach. The Mac's own listing of that session is hidden while it is in the cloud. The Cloud computer leaves the list when its last session goes back.

The phone uses the existing requests on it: `read`, `send` (follow-ups, with a model change if asked), `stop`, and `answer` with **Allow once** or **Deny** for permissions and answers to questions. Pushes fire as for a Mac: content-free "needs your approval", "finished" and "failed". Starting a new task on the Cloud fails with `cloud_continues_only`.

**Approvals wait for the phone.** Whatever the person's rules set to "ask" waits for an answer from the phone, as it would wait on the Mac. If nobody answers for **30 minutes**, the console denies it; the agent is told the request was refused and usually ends its turn, and the session waits idle for the person. A request that is pending when the Mac returns is cancelled by the pause.

**The organization's ceiling** for phones still applies: with "Nothing", the phone lists the Cloud but cannot act on it (`remote_access_off`), approvals are denied after 30 minutes, and the session otherwise continues on its own until the Mac returns. "Only sessions their phone started" does not limit the Cloud: a moved session counts as reachable.

## Coming back

The Mac is back when it makes a call with its runner token (or opens a new event stream) after the session moved, and that call is less than 60 seconds old. `GET /v1/handoff/returns` starts the return at once; any other call starts it at the next 15-second check. An old event stream that finally closes does not count. For each of the Mac's handoffs in `cloud`:

1. The handoff becomes `returning`. Requests from the phone now fail with `session_moving`.
2. **Pause at a step boundary.** If the session waits for the person, it is interrupted at once. If a step is in progress, the console waits for that step to finish (at most 2 minutes), then interrupts before the next one starts. It then waits up to 30 seconds for the engine to settle.
3. It exports the session.
4. It walks the cloud folder with the same file-set rules as the checkpoint (`.gitignore` files found in the folder, `ignores` and, for non-git folders, `defaultIgnores`), compares it with the checkpoint the cloud started from, and stores every written file as a blob.
5. The engine stops, the key is revoked, and the session leaves the phone's Cloud. The package is ready (`returnReady: true`). Audited as `handoff.return_ready` with counts.

If building the package fails, the handoff goes back to `cloud` with `error.code: return_failed`, the cloud copy is kept as it was (paused), and the console tries again at the next check while the Mac is back. If the Mac never acknowledges, the package is deleted with everything else after 7 days.

## The return package

```json
{
  "handoffId": "hof_Q1x...",
  "workspaceId": "wsp_8f2c",
  "sessionId": "ses_01JQ7",
  "baseCheckpointId": "chk_Vb3...",
  "createdAt": 1766450000000,
  "resume": true,
  "cloudStatus": "running",
  "continuePrompt": "Continue where you left off. While this Mac was offline the session ran in a cloud copy of its folder at /srv/seyali/handoff/hof_Q1x/work, and it is back on the Mac now: paths under that cloud folder are under this folder again. The cloud's file changes were applied. Where the Mac had also changed a file, the Mac's version was kept and the cloud's version is saved next to it with .cloud in its name.",
  "session": { "sha256": "77b0...3a", "size": 61290 },
  "changes": [
    { "path": "out.txt", "action": "write", "kind": "file", "sha256": "98ea...fd", "size": 3, "mode": 420, "target": null, "base": null },
    { "path": "src/app.ts", "action": "write", "kind": "file", "sha256": "4b1f...02", "size": 25, "mode": 420, "target": null, "base": { "kind": "file", "sha256": "1c3d...77", "target": null } },
    { "path": "current", "action": "write", "kind": "symlink", "sha256": null, "size": 0, "mode": 511, "target": "releases/v3", "base": { "kind": "symlink", "sha256": null, "target": "releases/v2" } },
    { "path": "notes.md", "action": "delete", "base": { "kind": "file", "sha256": "5e88...0c", "target": null } }
  ],
  "skipped": [ { "path": "data/dump.bin", "reason": "too_large" } ],
  "expiresAt": 1767045100000
}
```

| Field | Meaning |
|---|---|
| `baseCheckpointId` | The checkpoint the cloud copy started from. `base` in each change is that checkpoint's entry for the path. |
| `resume` | True when the cloud run was working (or waiting for the person) when it was paused: the Mac continues it. False when it had finished. |
| `cloudStatus` | `running`, `waiting`, `idle` or `error`: how the cloud run last looked. |
| `continuePrompt` | The text to send when `resume` is true; null otherwise. |
| `session` | The cloud's session export (same format as a checkpoint's), downloadable by its sha256. |
| `changes` | Every path the cloud wrote or deleted, sorted by path. `write` carries the new `kind`, and for a file its `sha256`, `size` and `mode`, for a link its `target`. `base: null` means the file did not exist in the checkpoint. |
| `skipped` | Paths the cloud changed that are not in `changes`: `too_large` (over `maxFileBytes`), `unsafe_link` (a link pointing outside the folder), `folder_limit` (the changes passed `maxFolderBytes`). The Mac keeps its own version of these. |

Files the cloud did not change are not listed. Ignored files the cloud created (a `node_modules` it installed, build output) are not listed.

## Applying a return on the Mac

1. Download the package. Download each `write` blob and the session blob; check every sha256.
2. For each change, compare the Mac's current file at `path` with `base`:
   - **The Mac's file equals `base`** (same kind, same sha256 or link target; both missing when `base` is null): apply the cloud's change. `write`: write the bytes to a temporary file in the same folder, set the mode, rename over the path (create parent folders as needed). `delete`: delete the file.
   - **The Mac's file already equals the cloud's version**: nothing to do.
   - **Otherwise both changed it.** Keep the Mac's version. For a `write`, save the cloud's version next to it as `name.cloud.ext` (`src/app.ts` becomes `src/app.cloud.ts`, `Makefile` becomes `Makefile.cloud`; if that name is taken, `name.cloud-2.ext`, `name.cloud-3.ext` and so on). For a `delete`, keep the Mac's file and save nothing. Count each as a conflict and remember its path.
3. Replace the session: stop it if it is somehow running, keep its local export in the app's support folder for 7 days in case the person wants it, delete it from the engine (`DELETE /api/session/{sessionID}`), and import the package's session (`POST /api/experimental/session/import` with the export and `location: { directory: <the folder> }`). The session keeps its id, so the sidebar entry and the phone's session ref stay the same.
4. If there were conflicts, tell the person in the session: list the `.cloud` files, for example with a short note above the composer, and include them when you send the continue prompt (append "Files both changed: src/app.cloud.ts, README.cloud.md.").
5. If `resume` is true, send `continuePrompt` (with the conflict list) as a new user message. The Mac continues the task.
6. `POST /v1/handoff/sessions/{handoffId}/ack` with the conflict count.
7. From now on the session is an ordinary Mac session again: status reports and checkpoints start a new handoff.

If applying fails part way, do not acknowledge. Show the person what happened and offer "Try again" (repeat from step 1; applied files now equal the cloud's version, so step 2 skips them) or "Discard the cloud's work" (`POST /v1/handoff/discard`).

## Retention and deletion

Checkpoints and cloud copies are the person's own temporary working state. They exist only so the person's session can continue while their Mac is away. They are kept even when zero data retention applies to the person, because without them the feature cannot work, and they are:

- never shown to admins: the admin console lists handoffs with member, computer, state, file count, size and age, and can discard them, but cannot open them;
- never used for anything else: not indexed, not searched, not sent to the SIEM, not used for training or analytics;
- stored on the console's host only, under `SEYALI_HANDOFF_ROOT`, in folders only the console's service account can read (0700), one blob store per person.

They are deleted:

| When | What |
|---|---|
| A new checkpoint commits | The previous checkpoint, and content no checkpoint of the person uses any more. |
| The Mac acknowledges a return | The cloud folder, engine data, checkpoints, return package and their blobs. |
| The person discards (or deletes the session on the Mac) | Everything for that handoff. |
| An admin discards | Everything for that handoff. |
| The person turns handoff off for the Mac | That Mac's checkpoints. |
| A session stays idle for a day | Its checkpoint. |
| 7 days after the newest checkpoint, or 7 days after the move | Everything, whatever the state (`discarded`, `error.code: expired`). |
| A checkpoint is not committed within an hour | The checkpoint and the uploads only it needed. |

What remains after deletion is a record without content (ids, state, counts, sizes, times), kept 7 days for the Computers page, then deleted. Records of handoffs that never moved are deleted at once.

The audit log records `handoff.leave` (with counts of sessions listed and moving), `handoff.moved`, `handoff.return_ready`, `handoff.returned` (with counts of writes, deletes and conflicts), `handoff.discarded`, `handoff.expired`, `handoff.failed`, `handoff.computer_enabled` and `handoff.computer_disabled`, with ids and counts only: never paths, file names, titles, prompts or content. Checkpoints themselves are not audited.

Inside the cloud the person's model calls go through Seyali Guard like any other, so the organization's transcript and zero-data-retention rules apply to them unchanged; the phone's tail of a zero-retention person is not kept, as for a Mac.

## Limits

| Limit | Value |
|---|---|
| Heartbeat while a session works | every 20 seconds; 60 seconds of silence counts as offline |
| Offline before moving | 2 minutes after the Mac counts as offline |
| Checkpoint freshness | `stepAt` at most 5 minutes older than `lastStepAt` |
| Largest file | `maxFileBytes`, default 100 MB, admin setting (1 MB to 2 GB) |
| Largest folder | `maxFolderBytes` (files plus session export), default 2 GB, admin setting (1 MB to 20 GB) |
| Files per checkpoint | 100,000 |
| Session export | 256 MB |
| Uncommitted checkpoint | 1 hour |
| Approval waiting for the phone | 30 minutes, then denied |
| Pause on return | up to 2 minutes for the step, 30 seconds to settle |
| Cloud key | 24 hours, renewed while the session runs |
| Everything | 7 days |
| `waitMs` on returns | 20 seconds |

## Errors

Errors are JSON: `{ "error": "<code>", "message": "<sentence to show>", ...extra }`. Show `message` to the person; it is written for them.

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_request` | A field is missing, malformed or out of range; the message names it. |
| 400 | `hash_mismatch`, `size_mismatch` | An upload is not the blob it claims to be. |
| 401 | `invalid_token` | The runner token is not valid; get a new one. |
| 403 | `computer_disconnected` | An admin disconnected this Mac. |
| 403 | `handoff_off` | The organization turned cloud handoff off. |
| 404 | `unknown_handoff`, `unknown_checkpoint`, `unknown_blob`, `blob_not_expected` | Not this Mac's, or gone. |
| 409 | `handoff_off_here` | Handoff is off for this Mac. |
| 409 | `base_mismatch` | Send a full manifest. |
| 409 | `blobs_missing` | Upload the listed blobs, then commit. |
| 409 | `session_in_cloud` | The session is in the cloud; call `GET /v1/handoff/returns`. |
| 409 | `return_not_ready` | Wait for `returnReady`. |
| 413 | `file_too_large`, `checkpoint_too_large`, `too_many_files` | Over a limit; the message says which and how to fix it. |
| 503 | `cloud_unavailable`, `no_console_url`, `sandbox_unavailable` | The console cannot run cloud sessions; stop saving checkpoints until settings say `available`. |

## Engine facts the Mac relies on

These were checked against the engine (`vendor/opencode`, the `seyali` build) and are covered by `test/handoff-engine.test.ts`.

- **Export** (`GET /api/experimental/session/{id}/export`) returns `{ "data": { "info", "messages" } }`. `info` is the session record (id, title, model, agent, permissions, metadata, location, times, tokens, cost). `messages` are the full messages (user text, assistant content with text, reasoning and tool parts with their input, output and status, model, tokens). Only **settled** messages are exported: an assistant message without `time.completed` (a step in progress) and running shell or compaction entries are left out. So an export taken mid-step resumes at the last step boundary, and a tool call waiting for approval is not in the export; the continued agent asks again. Child sessions (helpers) are not exported.
- **Import** (`POST /api/experimental/session/import` with `info`, `messages` and `location`) keeps the session id and message ids. It refuses with `409` when the session id, or any message id, already exists. Deleting the session first (`DELETE /api/session/{id}`) frees both, after which the import succeeds with the same id.
- **Continue**: after an import the session is idle. A new user message (`POST /api/session/{id}/prompt` with `{ id, text }`) starts the agent on the full history. Interrupting (`POST /api/session/{id}/interrupt`) marks the step in progress as failed with `aborted` and adds an `idle` message with outcome `interrupted`; the session is still exported and continued normally.
- The engine reads the person's key from `PARAFRAMES_MODEL_API_KEY_FILE` and the server password from `OPENCODE_SERVER_PASSWORD_FILE` when the variables themselves are not set. Cloud engines need a `seyali` built with that change.

## Cases to handle

- **The Mac comes back while the session is `moving`.** The move finishes, then the session comes straight back. Keep calling `GET /v1/handoff/returns` and do not run the session meanwhile.
- **The Mac kept running while it looked offline.** Model calls go through the console, so a Mac that cannot reach the console cannot make progress either; at most its step in progress fails. The return replaces the Mac's copy of the session with the cloud's, so the Mac's own steps after the checkpoint are dropped from the conversation (kept in the local export of step 3) and file changes it made count as conflicts.
- **The person quits the app while a session runs.** The Mac saves a final checkpoint and calls `POST /v1/handoff/leave`, so the session moves at once. After a force quit or a crash nothing is sent, and the session moves after the offline delay from its last checkpoint. To keep a session from moving, stop it, or turn handoff off for the Mac.
- **The person deletes a session that is in the cloud.** Call `POST /v1/handoff/discard` for it.
- **The person signs out or the Mac is disconnected.** Handoffs stay; they come back when the Mac signs in again, or expire after 7 days.
- **A session idle in the cloud.** It stays until the Mac returns; the phone can send it new work in the meantime.
