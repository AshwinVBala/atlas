# Setup imported from other coding agents

Seyali Agent reads the setup a team already keeps for Claude Code, Codex, Cursor and GitHub Copilot, so a folder
works the same way on the first day. Nothing is copied: the engine (`seyali`) reads the other agents' files where they
are, every time it needs them, and the Mac app shows what it found under Settings, Imported setup.

| What | Automatic | Needs the person's yes |
| --- | --- | --- |
| Instructions (CLAUDE.md, AGENTS.md, Cursor rules, Copilot instructions) | Yes | No |
| Claude Code skills | Yes | No |
| Slash commands and prompt files | Yes | No |
| Deny rules and ignore files | Yes, and they only ever take access away | No |
| MCP servers (tools) | Found automatically, off until turned on | Yes, per server and per project |

The organization's console policy applies on top of all of it. An imported item never gets more than the same item
configured for Seyali directly.

## Instructions

The engine already read `AGENTS.md` in the folder and each parent folder up to the project, `CLAUDE.md` in a folder
that has no `AGENTS.md`, and `~/.claude/CLAUDE.md` when the user has no Seyali-wide `AGENTS.md`. The import adds the
rest.

| File | Agent | How Seyali uses it |
| --- | --- | --- |
| `CLAUDE.md` beside an `AGENTS.md` | Claude Code | Always loaded, unless its text is the same as a file already loaded |
| `.claude/CLAUDE.md`, `CLAUDE.local.md` | Claude Code | Always loaded, in each folder from the project root down to the session's folder |
| `@path` imports inside any Claude Code memory file | Claude Code | Each imported file loads after the file that names it, up to 5 hops, as Claude Code does |
| `~/.codex/AGENTS.md` (or `$CODEX_HOME/AGENTS.md`) | Codex | Always loaded |
| `.cursor/rules/**/*.mdc` and `.md` | Cursor | `alwaysApply: true`: always. `globs`: attached when the agent reads a matching file. `description` only, or neither: listed for the agent to read when it fits |
| `.cursorrules` | Cursor (legacy) | Always loaded |
| `.github/copilot-instructions.md` | GitHub Copilot | Always loaded |
| `.github/instructions/**/*.instructions.md` | GitHub Copilot | `applyTo: "**"`: always. Other `applyTo` globs: attached on a matching read. No `applyTo`: listed |
| `.windsurfrules`, `.windsurf/rules/*.md` | Windsurf | `trigger: always_on`: always. `glob`: attached on a matching read. `model_decision` and `manual`: listed |

Formats follow each product's documentation: Claude Code memory and imports
(https://docs.claude.com/en/docs/claude-code/memory), Codex `AGENTS.md` (https://agents.md and
https://github.com/openai/codex/blob/main/docs/getting-started.md), Cursor rules (https://docs.cursor.com/context/rules),
Copilot custom instructions
(https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions) and Windsurf
rules (https://docs.windsurf.com/windsurf/cascade/memories).

**Glob rules.** The engine already attaches a folder's `AGENTS.md` when the agent reads a file inside it. Cursor,
Copilot and Windsurf rules scoped to file patterns use the same mechanism: when the agent reads a file whose path,
relative to the folder holding `.cursor/` or `.github/`, matches a rule's globs, the rule is added to the
conversation once. Every glob rule is also named in the request with its description, so the agent can read one
before it opens a file.

**Precedence and duplicates.** User files come first, then project files from the farthest folder to the nearest,
so the nearest file has the last word. A file reached twice loads once: by real path (symlinks included) and by
identical text, so a `CLAUDE.md` that is a copy of `AGENTS.md`, or that only says `@AGENTS.md`, adds nothing.

**Size budget.** Imported always-on files may take a tenth of the model's context window (the smaller of its input
limit and window, as the console reports it), at least 500 and at most 16,000 tokens, counted after the engine's own
`AGENTS.md` files. Project files are fitted first, then user files. A file that does not fit is not dropped: it moves
to the list of rules the agent reads when needed, marked as one that applies everywhere. The list itself is capped to
the same budget. A model with an 8,000-token window gets about 800 tokens of imported text and a list; a large model
gets every file.

**Imports outside the project.** A `@path` in a project's Claude Code file is followed only inside the project and
`~/.claude`. A cloned repository cannot pull `~/.ssh` or another folder into the model's context. Imports in
`~/.claude/CLAUDE.md` may reach anywhere in the home folder, as in Claude Code.

## Skills

Claude Code skills in `.claude/skills/*/SKILL.md` (each project folder) and `~/.claude/skills` load as Seyali skills.
The engine already supported the format; the import only reports them. `name`, `description`,
`disable-model-invocation` and Seyali's `models:` restriction keep working. The organization's `skill.use` policy still
removes a skill, and the Imported setup page shows it as turned off by the organization.

## Commands

| Source | Agent | Name in Seyali | Arguments |
| --- | --- | --- | --- |
| `.claude/commands/**/*.md`, `~/.claude/commands/**/*.md` | Claude Code | File name, without folders | `$ARGUMENTS`, `$1` to `$9` |
| `~/.codex/prompts/*.md` | Codex | File name | `$1` to `$9`, `$ARGUMENTS`, `$NAME` filled from `NAME=value`, `$$` |
| `.cursor/commands/*.md`, `~/.cursor/commands/*.md` | Cursor | File name | Text typed after the command is added at the end |
| `.github/prompts/*.prompt.md` | GitHub Copilot | File name without `.prompt.md` | Every `${input:...}` takes the text typed after the command |

Formats: Claude Code slash commands (https://docs.claude.com/en/docs/claude-code/slash-commands), Codex custom
prompts (https://github.com/openai/codex/blob/main/docs/prompts.md), Cursor commands
(https://docs.cursor.com/agent/chat/commands) and Copilot prompt files
(https://code.visualstudio.com/docs/copilot/customization/prompt-files).

When two share a name, the project's wins over the user's, and Claude Code's over the others in the same scope. A
command configured for Seyali wins over an imported one. In the Mac app, a message that starts with `/name` of a known
command runs it.

Claude Code's `` !`command` `` lines ran a shell command before the prompt, and only when the command's `allowed-tools`
allowed it. Seyali turns each into a request to run the command, so it goes through the agent's normal approvals.
`model:` and `allowed-tools:` are not imported: a model name from another vendor does not name one of the
organization's models, and an allow list could only loosen approvals.

## MCP servers

| Source | Agent | Scope |
| --- | --- | --- |
| `~/.claude.json` under `projects["<folder>"].mcpServers` | Claude Code (`claude mcp add`, local scope) | Project |
| `.mcp.json` | Claude Code (project scope) | Project |
| `.cursor/mcp.json` | Cursor | Project |
| `.vscode/mcp.json` (`servers`) | VS Code and GitHub Copilot | Project |
| `.codex/config.toml` `[mcp_servers.*]` | Codex | Project |
| `~/.claude.json` `mcpServers` | Claude Code (user scope) | User |
| `~/.cursor/mcp.json` | Cursor | User |
| `~/.codex/config.toml` (or `$CODEX_HOME`) `[mcp_servers.*]` | Codex | User |

Formats: Claude Code MCP (https://docs.claude.com/en/docs/claude-code/mcp), Cursor MCP
(https://docs.cursor.com/context/model-context-protocol), VS Code MCP
(https://code.visualstudio.com/docs/copilot/customization/mcp-servers) and Codex MCP
(https://github.com/openai/codex/blob/main/docs/config.md#mcp_servers).

Each server becomes a local (stdio) server with a command, arguments, environment and working folder, or a remote
server with an address and headers. Variables are expanded the way each agent does: Claude Code `${VAR}` and
`${VAR:-default}`; Cursor and VS Code `${env:VAR}`, `${userHome}`, `${workspaceFolder}` and
`${workspaceFolderBasename}`; VS Code `envFile`; Codex `env`, `env_vars`, `bearer_token_env_var`, `http_headers` and
`env_http_headers`. The same server found in two agents' files is one entry.

**Off until the person says yes.** These servers run programs on the Mac or reach the network, so every one starts
off. The Mac app asks once per project, for example "Found 3 tools from Claude Code and Cursor: GitHub, Postgres,
Linear. Turn them on?", with a switch per tool and a line saying what each does ("Runs a program on this Mac with
your access" or "Connects to mcp.example.com"). The answer is remembered for the project, and each tool has a switch
under Settings, Imported setup. When a server's command, arguments, address or settings change, the earlier yes no
longer applies and it is off until the person turns it on again.

**Secrets.** Seyali never copies a secret value into its own files or logs. It reads the other agent's file each time
it starts the server and passes the values to the server's process in memory. The answers file
(`<engine state>/imported-setup/<project hash>.json`) holds only server IDs, on or off, and a fingerprint: a hash of
the command and address with credentials removed, the environment settings with secret-looking ones blanked, and the
names of headers. A changed `NODE_OPTIONS` turns the server off; a rotated token does not. The engine's
API returns the command or address with passwords, tokens and key-shaped values replaced by `[hidden]`, and only the
names of variables. Keeping secrets in the Keychain was the other option; it would mean copying them out of the
original file, so a rotated token in `.mcp.json` would leave a stale copy behind. Reading the original keeps one
place to change it.

**Policy.** The organization's console decides last, over the person's yes:

- An `mcp.use` deny for the server's name, or for `*`, blocks it.
- A remote server must be on a host compiled into `seyali` or on this Mac, and inside the organization's connector
  domains when it sets them.
- A server Seyali's own config already defines under the same name wins.

A blocked server stays on the list with a lock and the reason, for example "Your organization does not allow this
tool."

## Deny rules and ignore files

| Source | Agent | Becomes |
| --- | --- | --- |
| `permissions.deny` in `.claude/settings.json`, `.claude/settings.local.json` and `~/.claude/settings.json` | Claude Code | `Read(...)`: read deny. `Edit`, `Write`, `MultiEdit`, `NotebookEdit`: edit deny. `Bash(cmd:*)`: shell deny for `cmd *`. `WebFetch`, `WebSearch`: deny. `mcp__server__tool`: deny that tool |
| `.cursorignore` | Cursor | Read and edit deny for each pattern |
| `.codeiumignore` | Windsurf | Read and edit deny for each pattern |

Formats: Claude Code permissions (https://docs.claude.com/en/docs/claude-code/iam) and Cursor ignore files
(https://docs.cursor.com/context/ignore-files).

The deny rules are added after every other agent permission, so a broader allow in Seyali's own config cannot undo
them. `allow` and `ask` rules and `!pattern` lines are never imported: each could loosen what the organization or the
engine's approvals require. The Imported setup page lists them as not imported, with the reason.

## Engine API

- `GET /api/experimental/config/imported?location[directory]=<folder>`: everything found, with `status` and `reason` per
  item (`ImportedSetup.Summary` in `@opencode/schema/imported-setup`).
- `PUT /api/experimental/config/imported/mcp/<id>?location[directory]=<folder>` with `{"enabled": true}`: turns an imported
  server on or off for the project and returns it as it now stands.

The engine code is in `vendor/opencode/packages/core/src/imported/`. The Mac app's model is
`ImportedSetupSummary` in SeyaliCore, and the views are in `apps/macos/SeyaliAgent/Features/Imports/`.

## What cannot be imported faithfully

- Cursor's user rules live in Cursor's settings database, and Copilot's personal instructions in VS Code settings.
  Neither is a file, so neither is read.
- Nested `.cursor/rules` folders below the session's folder are not read; rules in the session's folder and its
  parents are.
- Claude Code hooks, output styles and subagents (`.claude/agents`) are not imported.
- A server that asks for a value when it starts (VS Code `${input:...}`) cannot run yet; it is listed with the reason.
- The Mac app starts the engine with a minimal environment, so `${GITHUB_TOKEN}` that a terminal would supply is
  missing. Such servers are listed with the variable's name; putting the value in the server's own settings file works.
- Servers that only speak the older SSE transport are listed but cannot connect.
- Deny rules anchored to a path, such as `Read(./secrets/**)`, match when the session's folder is the project root,
  which is how the Mac app opens a folder. Patterns without a folder, such as `.env`, match at any depth. Like Cursor,
  the rules cover the read and edit tools, not a shell command that prints a file.
- Codex settings need the engine's Bun runtime to read TOML; the released `seyali` has it.
