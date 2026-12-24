# Agent journal

Seyali Agent keeps a journal of why it did what it did. The diff shows what changed; the journal keeps the reasons
around it, so the next session, the person and a teammate can pick up the thread without rereading the chat.

| Entry | What it records |
| --- | --- |
| Decision | A choice between approaches, and the reason |
| Dead end | An approach that failed, and why |
| Assumption | Something the agent acted on without confirming |
| Open question | Something the person must decide or answer; it can be marked answered |
| Verification | A check the agent ran: the command, its exit code and a short excerpt of its output |

The agent writes entries itself, without being asked, through the `journal` tool. It never copies the chat, never
restates the diff, and secret values are hidden before an entry is saved.

## Where it lives

`.seyali/journal/YYYY-MM.md` in the project folder, one Markdown file a month. Each entry is a `<!-- journal {...} -->`
line, which holds its id, time, type, session, refs and proof, then a `###` heading and the body:

```markdown
<!-- journal {"id":"j20663d17b3","time":"2026-12-24T20:06:08.732Z","type":"decision","session":"ses_123","refs":["src/cache.ts"]} -->
### Decision, 2026-12-24 20:06 UTC: Store the cache in SQLite

Redis was more than we need.

Refs: src/cache.ts
```

People can edit any heading or body by hand or in the app. The comment line keeps the entry's identity, so edits,
cloud merges and the apps find it again. There is no separate index: the files are small and the engine reads them
when they change.

The journal stays out of git by default: the engine adds `/.seyali/journal/` to `.git/info/exclude` (the shared one
for a linked worktree) and never touches `.gitignore`. "Include in git" removes that line.

## Settings

| Setting | Where | Default |
| --- | --- | --- |
| Keep a journal | Settings, Journal in the Mac and Windows apps (per folder), or `journal.enabled` in config | On |
| Include in git | Settings, Journal (per folder), or `journal.git` in config | Off |

The app's choice for a folder wins over config. It is kept in the engine's state folder, not in the project. Turning
the journal off also leaves `.seyali/journal/.off` in the folder, so a cloud copy of the folder keeps it off.

An organization turns the journal off with a `tool.use` deny on `journal:*` in its console policy. The tools are then
not offered, new sessions get no digest, and Settings shows the switch locked.

## How the agent writes

- One short entry at a meaningful moment: after a decision, after a failed attempt, after a check, and when it ends a
  turn or hands off with questions open.
- At most 4 new entries a turn. An entry that says nearly the same as a recent one of the same type is merged into it
  instead: a new reason or ref is appended once.
- A verification names the shell command it ran. The engine attaches the real exit code and output from the shell
  tool's own result, linked to that tool call, and refuses a command that did not run in the session.

### The `journal` tool

| Field | Required | Meaning |
| --- | --- | --- |
| `type` | Yes | `decision`, `dead-end`, `assumption`, `question` or `verification` |
| `title` | Yes | One line that makes sense on its own |
| `body` | No | The why, in one to three sentences |
| `refs` | No | Files, symbols, commits, URLs or issue IDs |
| `command` | Verification | The shell command whose result to attach |
| `resolves` | No | The id of an open question this entry answers |

`journal_search` (`query`, `type`, `limit`) answers "why did we..." questions with each entry's date and session.

## Memory across sessions

Every new session gets a digest of the journal in its instructions: open questions first, then dead ends, decisions,
assumptions and checks, newer before older. Its size follows the model's context window: 2% of it, from 120 to 3,000
tokens. A 16k model gets about 320 tokens, one line an entry; a 200k model gets 3,000 tokens with the reasons.

The digest stays the same for the whole session, so the prompt cache holds while the agent writes. Compaction renders
the instructions again, so after it the digest is back, now with the entries the session wrote before compacting.

## While you were away

When a person opens a session the agent worked on without them (from the iPhone, in an Automation, or in the cloud
while the computer was away), a card at the top says what it did, decided and needs, from the entries written since
they last looked at it on that device. The Mac and Windows apps read the entries from the engine; the iPhone builds
the card from the `journal` calls in the conversation it already reads.

A cloud handoff always carries `.seyali/journal/`, even though git ignores it, and does not send its ignore line, so
entries written in the cloud come back. When the computer and the cloud both wrote to the same month, the entries of
both are merged in time order instead of saving `2026-12.cloud.md`.

## Privacy

The journal is a project file. It leaves the computer only as part of the folder in a cloud handoff, which is
temporary and deleted when the session comes back. It is never sent in telemetry. The iPhone's card uses the
conversation the remote session already carries; no journal file goes to the console for it.

## Engine API

Experimental routes, scoped by `location[directory]`:

| Route | Does |
| --- | --- |
| `GET /api/experimental/journal` | Entries newest first, with settings. `since`, `type`, `session`, `limit` filter |
| `GET /api/experimental/journal/search?query=` | Entries matching every word, best first |
| `PATCH /api/experimental/journal/entry/:id` | Edits `title`, `body`, `type` or `resolved` |
| `GET /api/experimental/journal/settings` | `enabled`, `git`, `blocked` |
| `PUT /api/experimental/journal/settings` | Changes `enabled` or `git` |
