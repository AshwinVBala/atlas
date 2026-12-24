# Seyali Agent for Mac (SwiftUI)

A native macOS app for Seyali Agent, ParaFrames' coding and work agent. It signs in to the Seyali Admin Console,
runs the bundled `seyali` engine on the Mac, and offers chat with the agent on a folder, artifacts, cloud
Automations and usage. The Windows build stays on Electron (`apps/desktop`).

MIT licensed, like the rest of `apps/`.

## Requirements

- Xcode 16 or later. The project uses Xcode 16 synchronized folders (`objectVersion = 77`), so new Swift files in
  `SeyaliAgent/` are picked up without editing the project.
- macOS 14 or later, to build and to run.
- The `seyali` engine built for macOS (see below). Bun builds it, so a Mac with Bun installed is enough.

## Layout

```
apps/macos/
  SeyaliAgent.xcodeproj/     Xcode project (hand-written) and the shared SeyaliAgent scheme
  project.yml                The same project for XcodeGen, if the project file ever needs regenerating
  SeyaliAgent/               App sources (synchronized folder): SwiftUI views and the models behind them
    App/                     App entry, window layout, sidebar, AppModel and the routes of the window
    Design/                  Theme (color, type, radius and spacing tokens) and shared components
    Services/                Engine process, keychain, sign-in window, preferences
    Features/                Sign-in, Chat, Artifacts, Automations, Settings, Usage, Account, Imports (setup from
                             other coding agents, see docs/seyali-agent-imported-setup.md), Journal (the agent's
                             journal and the "While you were away" card, see docs/seyali-agent-journal.md)
    Assets.xcassets/         App icon (filled at build time) and the neutral accent color
  SeyaliCore/                Swift package, Foundation only: everything testable without a Mac UI
    Sources/SeyaliCore/      Console client, sign-in, engine client, event stream, transcript, MCP, artifact host,
                             remote-session runner (Remote/Runner*), cloud handoff (Handoff/Handoff*)
    Tests/SeyaliCoreTests/   XCTest suite and JSON fixtures recorded from the real console and engine
  Support/                   Info.plist, app and engine entitlements, placeholder icon
  Scripts/                   Build phases (app-icon.sh, embed-engine.sh); record-handoff-fixtures.mts records the
                             handoff-* test fixtures from the real console; handoff-live.mts runs HandoffLiveTests' world;
                             restart-live.mts runs ConsoleRestartLiveTests' world
```

## Build and run

1. Build the engine on the Mac, from the repository root:

   ```bash
   make cli
   ```

   On Apple silicon this writes `dist/seyali/cli/darwin-arm64/seyali`. The Xcode build phase "Embed seyali
   Engine" copies it into `Seyali Agent.app/Contents/MacOS/seyali` and signs it. Without it the build stops with
   "The seyali engine for darwin-arm64 is missing. Run `make cli`...".

   A Release build has both Apple silicon and Intel slices. Build both engines with `make cli-all`, or set
   Architectures to `arm64` for the Release configuration if you only ship to Apple silicon.

2. Open `apps/Seyali.xcworkspace`, which holds this app, the iPhone app and `SeyaliCore`, and choose the SeyaliAgent
   scheme. Xcode opens a local package in one window at a time, so opening `SeyaliAgent.xcodeproj` and
   `SeyaliMobile.xcodeproj` side by side fails with "already opened from another project or workspace".

3. In the SeyaliAgent target, Signing & Capabilities, pick your Team. The app needs one: it keeps the sign-in in
   the data protection keychain through the `keychain-access-groups` entitlement, which is what stops macOS from
   asking for the login keychain password after every rebuild. Xcode registers the bundle identifier and makes the
   provisioning profile for you.

4. Run the SeyaliAgent scheme. On first launch, check the console address and click Sign in. The browser sign-in
   page opens in a sheet; after single sign-on the console hands the app a one-time code, which the app exchanges
   for the member's personal key.

5. Tests: Product > Test runs `SeyaliCoreTests`, or from a terminal:

   ```bash
   cd apps/macos/SeyaliCore && swift test
   ```

   `LiveEngineTests` runs against a real `seyali serve` when `SEYALI_TEST_ENGINE_URL`,
   `SEYALI_TEST_ENGINE_PASSWORD` and `SEYALI_TEST_DIRECTORY` are set, and is skipped otherwise.
   `LiveComposerTests` drives the `/` and `@` menus against the same engine when `SEYALI_TEST_COMPOSER_DIRECTORY` (a
   folder with the command, skill, subagent and reference its comment lists) and `SEYALI_TEST_MODEL_REQUESTS` (the
   model stand-in's request log, as for `LiveEngineImageTests`) are set too.
   `RunnerLiveConsoleTests` runs the remote-session runner against a real console when `SEYALI_TEST_CONSOLE_URL`
   (for example `http://127.0.0.1:8799`) and `SEYALI_TEST_CONSOLE_KEY` (a member's personal key) are set: it acts as
   the phone, starts a session on a fake engine, approves a request, sends, stops, reads and attaches. To get a
   console, from `apps/seyali-admin` run `SEYALI_ADMIN_DB=/tmp/console.db node bin/seyali-admin.ts bootstrap --owner
   you@paraframes.org`, then `serve` with `PORT=8799`, and issue a personal key with
   `POST /api/v1/members/<id>/keys` and the admin key. `RunnerAttachLiveTests` needs both the console and the engine
   variables: it types sessions on the real engine, then opens them from the phone's client through the console and
   the runner, including a Mac that answers late and one that refuses.

   `HandoffLiveTests` runs cloud handoff end to end. Start its world with
   `SEYALI_HANDOFF_ENGINE=<seyali binary> node apps/macos/Scripts/handoff-live.mts` (Node 24, from the repository
   root; the Linux build in `vendor/opencode/packages/cli/dist/cli-linux-x64/bin/seyali` allows loopback model hosts).
   It starts a console with cloud handoff, a "Mac" engine and a scripted model, and prints the variables to set:
   `env $(node apps/macos/Scripts/handoff-live.mts | head -6 | xargs) swift test --filter HandoffLiveTests` in a
   second terminal, or save the output to a file first. The test starts a task, saves a checkpoint after its first
   step, quits (moving it at once), lets the cloud change files, and brings it back with one conflict.

   `ConsoleRestartLiveTests` restarts the console under a phone that follows sessions on a Mac. Start its world with
   `SEYALI_RESTART_ENGINE=<seyali binary> node apps/macos/Scripts/restart-live.mts`: a real console on a SQLite file
   behind a proxy that answers 502 while it is down, a "Mac" engine and a model, and a restart address. Set the six
   variables it prints and run `swift test --filter ConsoleRestartLiveTests`. The test opens a session typed on the
   Mac and one started from the phone, restarts the console, reads both and sends a follow-up, restarts the runner as
   the Mac app would, then restarts the console with its holders forgotten and opens both again from the phone.

For development, a Debug build reads `SEYALI_ENGINE_PATH` (set it in the scheme's Run environment) to start an
engine from another path.

### Release: Developer ID and notarization

1. Set the Team, and for the Release configuration set Signing Certificate to "Developer ID Application".
2. Product > Archive, then Distribute App > Direct Distribution. Xcode signs, uploads for notarization and staples
   the ticket.
3. Check the engine kept its entitlements (Bun's runtime needs JIT):

   ```bash
   codesign -d --entitlements - "Seyali Agent.app/Contents/MacOS/seyali"
   codesign --verify --deep --strict --verbose=2 "Seyali Agent.app"
   spctl --assess --type execute --verbose "Seyali Agent.app"
   ```

   The first command must list `com.apple.security.cs.allow-jit`, `allow-unsigned-executable-memory` and
   `disable-library-validation` (from `Support/Engine.entitlements`, the same set the Electron app gives the
   engine). If an export re-signed the engine without them, sign it again and notarize by hand:

   ```bash
   codesign --force --options runtime --timestamp --entitlements Support/Engine.entitlements \
     --sign "Developer ID Application: <name> (<team>)" "Seyali Agent.app/Contents/MacOS/seyali"
   codesign --force --options runtime --timestamp --entitlements Support/SeyaliAgent.entitlements \
     --sign "Developer ID Application: <name> (<team>)" "Seyali Agent.app"
   ditto -c -k --keepParent "Seyali Agent.app" SeyaliAgent.zip
   xcrun notarytool submit SeyaliAgent.zip --keychain-profile <profile> --wait
   xcrun stapler staple "Seyali Agent.app"
   ```

### If the project file does not open

The project file is written by hand. If Xcode refuses it, regenerate it from `project.yml`:

```bash
brew install xcodegen
cd apps/macos && xcodegen generate
```

## Look and layout

The app is drawn to match the Windows app (the React UI in `apps/app`), in SwiftUI only. WebKit is used for artifact
pages and nothing else.

- **Window.** The title bar is hidden (`.windowStyle(.hiddenTitleBar)`) and the content runs under it. The traffic
  lights sit at the top of a 280pt sidebar; the page beside it has its own top bar with the session title and the
  folder. The sidebar hides with the button next to the traffic lights or Control-Command-S.
- **Sidebar.** Brand row, New session (Command-N), Artifacts, Automations, the workspaces, and the account card
  with Settings, Usage, Account and Sign out. A dot appears next to the account when the agent is starting or
  stopped.
- **Workspaces.** "Workspaces" with `+` (Add Folder..., also Command-O) lists every folder the person added, in the
  order they were added, each with a colored dot, its name and a chevron. The dot color comes from a hash of the
  path with the React app's avatar palette (`WorkspacePath` in SeyaliCore). Clicking a folder makes it the active
  workspace: the one the composer sends to and Command-N starts a session in. The chevron shows or hides its
  sessions, with how long ago each changed. Opening a session of another folder makes that folder active. The
  right-click menu has New Session, Show in Finder and Remove from Sidebar; removing never touches files or
  sessions, and adding the folder again brings its sessions back. A folder that was moved or deleted stays listed,
  dimmed, with "Folder not found" on hover and Locate... to point it at its new place.
- **Home.** "What do you need done?", the composer and four suggestions that fill it. Without a workspace the
  composer still works: the first send asks for a folder.
- **Chat.** The person's messages sit in a bubble on the right; replies are full width. A finished turn folds its
  steps into "Worked for 3.2s · 2 steps"; each step is one sentence ("Ran echo hi", "Read plan.md") with the raw
  input and output behind a code button. Reasoning is collapsed under "Thought". Under each reply: copy, the time
  and the model. The approval card sits above the composer while the agent waits (Allow once is Command-Return,
  Deny is Escape).
- **Composer.** A rounded card: attached images, the text, `+` to attach images, add a folder or switch workspace, the
  model pill and one round send or stop button. Return sends, Shift-Return or Option-Return starts a new line,
  Command-period stops.
- **`/` and `@` menus.** `/` typed as the first character lists the engine's commands (with where an imported one came
  from, such as "from Claude Code"), the skills the chosen model is offered, and the app's own `/new` and `/model`
  (left out when an engine command has the name). `@` typed at the start of a word lists subagents, references and the
  files and folders the engine finds in the session's folder. Typing filters; Up and Down move, Return or Tab chooses,
  Escape closes, and the pointer works too. Return sends only while no menu is open. A command becomes `/name ` with
  its description under the text until Return runs it; a skill, file, folder, agent or reference becomes a token such
  as `@src/auth.ts` that Backspace removes whole. Pasted text never opens a menu. The menu sits above the composer,
  or below it on the home screen.
- **Model picker.** A popover with a search field and the models grouped by maker: the organization's own models
  under its name first, then each vendor named before the `/` of a model id (`openai/gpt-6-luna` is under OpenAI).
- **Settings.** Command-comma opens Settings inside the window, with "Back to app", Preferences (console address,
  agent restart, folder, logs, iPhone access, cloud handoff), Account and Usage.
- **Quitting and closing the window.** The app has one window, and closing it quits the app, as before. Both go
  through the same quit: with a session working and cloud handoff on, the app holds the quit for at most eight seconds
  ("Moving N sessions to the cloud...") while it saves a last checkpoint and asks the console to continue the session.

Tokens live in `SeyaliAgent/Design/Theme.swift` and mirror `apps/app/src/app/index.css` and
`apps/app/src/styles/colors.css`: the Radix slate scale for surfaces, lines and ink in light and dark, `--radius`
(8pt) for controls, 16pt for the content panel, 18pt for the composer, 24pt for the sign-in card. Every color is an
`NSColor` with a dynamic provider, so it follows the system appearance. The primary action is ink on background
(black on white, white on black) like the React `Button`, and the accent color is the same neutral, so no control
turns system blue.

**Font.** The React app's body font stack starts with `-apple-system`, so on a Mac the web build already shows SF Pro.
The app uses the system font at the React sizes (13pt body, 12pt captions, 20pt titles) and bundles no font.

### Differences from the Windows app

- No Library page, search, notifications, Feed tab, microphone or effort (reasoning variants). The app leaves these
  out rather than showing controls that do nothing. Images are the only attachments; files and folders are not.
- Workspaces are local folders only. They cannot be renamed, reordered by dragging or given a picture, and sessions
  are not grouped, pinned or archived.
- Settings has Preferences, Account and Usage only.
- Artifacts cannot be created from the Artifacts page; ask the agent in a session.
- Menus (folder, account, session context menu) are native macOS menus, and the model picker is a popover with an
  arrow, so they look like the Mac rather than the web dropdowns.
- Markdown in replies covers headings, lists, inline styles, links and code blocks; tables show as plain text.

## App icon

The "Fill App Icon" build phase makes every icon size from `branding/paraframes-logo.png` (1024 by 1024, kept out
of git) with `sips`, or from `Support/placeholder-icon.png` when the logo is missing. The generated PNGs are
ignored by git, so the logo never ends up in a commit.

## Which console the app signs in to

A new install signs in at `https://seyali.canoe-ai.com` (`ConsoleHosts.publicAddress` in SeyaliCore, the one line to
change for another public host). The sign-in link names the console that issued the key (`denBaseUrl`), and the app
keeps that console, after sign-out too. ParaFrames staff sign in at the public console with their work address and are
sent on to `https://seyali-admin.internal.paraframes.org`, so their app keeps the internal console from the first
sign-in on. The app trusts a link from another console only when it is one of the two this build knows
(`ConsoleHosts.known`), so a link from elsewhere cannot point it at another server.

"Sign in to a different server" on the sign-in screen offers Seyali (customers), another server (HTTPS, and it must
answer `GET /healthz` like a console), and ParaFrames internal once this Mac has been signed in there.

`ConsoleURL` in the domain `org.paraframes.seyali-agent` pins the console, for testers or a configuration profile:
`defaults write org.paraframes.seyali-agent ConsoleURL https://console.example.org`, `defaults delete` to undo. A
pinned console shows with a lock, and a sign-in link from another console is refused.

Versions before 2026-12 saved the typed address under `ConsoleURL`. The first launch after the update moves it, or the
console the app was signed in to, to `RememberedConsole`, so an install that used the internal console keeps it; only a
fresh install starts on the public console.

## How it works

### Sign-in

1. The app opens `<console>/desktop/sign-in?desktopScheme=seyali-agent` in an `ASWebAuthenticationSession`
   that shares the browser's sign-in state.
2. After single sign-on the console redirects to
   `seyali-agent://den-auth?grant=sgr_...&denBaseUrl=<console>`. The app refuses a link whose `denBaseUrl` is not
   the console it opened.
3. `POST <console>/api/den/v1/auth/desktop-handoff/exchange` with `{"grant": "..."}` returns
   `{token, user, organization}`. The token is the member's personal key, named "Seyali Agent desktop" in the
   console. It goes in the data protection keychain (generic password, service
   `org.paraframes.seyali-agent.console-key`, account = console address), readable only by apps from your team with
   this bundle identifier, so updates and rebuilds keep it without a password prompt. A build signed without a team
   falls back to the login keychain, which asks for the password whenever the app's signature changes. A sign-in that
   an older build saved in the login keychain is not read, so after updating you sign in once more.
4. Signing out calls `POST <console>/api/den/api/auth/sign-out`, which revokes the key, then deletes it from the
   keychain.

A console without the `desktopScheme` change answers with `openwork://` links, which only the Electron app
receives. The sign-in screen's "Have a sign-in code?" accepts the code the console page shows instead.

### Engine

`EngineController` starts `Contents/MacOS/seyali serve --stdio --hostname 127.0.0.1 --port 0` with only this
environment:

| Variable | Value |
|---|---|
| `PATH` | `/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` |
| `HOME`, `TMPDIR`, `USER`, `LOGNAME`, `SHELL`, `LANG` | The person's own |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | `~/Library/Application Support/Seyali Agent/engine/{config,data,cache,state}` |
| `PARAFRAMES_MODEL_BASE_URL` | `<console>/v1` (Seyali Guard) |
| `PARAFRAMES_MODEL_API_KEY` | The member's personal key |
| `OPENCODE_SERVER_PASSWORD` | A random password for the engine's HTTP Basic auth (user `opencode`) |

In stdio mode the engine prints `{"url":"http://127.0.0.1:<port>"}` when it listens, hides the password from
the commands it runs, and exits when its standard input closes, so it stops with the app even after a force quit.
The app checks `GET /api/info` (its `pid` must be the child's), restarts the engine after a crash (with a growing
delay, at most 5 times in 5 minutes) and logs its output to `~/Library/Logs/Seyali Agent/engine.log`.

The engine fetches the member's agent rules from `<console>/seyali/v1/policy` with the same key, as the CLI does,
so rules that say "ask" reach the app as permission requests. `Info.plist` sets `NSAllowsLocalNetworking` so the
app may talk plain HTTP to the engine on `127.0.0.1`. The app is not sandboxed (the agent edits files and runs
commands in the chosen folder); hardened runtime is on.

### Chat

All calls go to the engine's v2 API with `Authorization: Basic opencode:<password>`:

| What | Call |
|---|---|
| Sessions in a workspace | `GET /api/session?directory=<folder>&order=desc&limit=100&archived=false&parentID=null`, for each expanded workspace |
| New session | `POST /api/session` with `{title, model: {providerID, id}, location: {directory}}` |
| Rename, delete | `PATCH /api/session/:id` with `{title}`, `DELETE /api/session/:id` |
| Messages | `GET /api/session/:id/message?order=desc&limit=200` (shown oldest first) |
| Send | `POST /api/session/:id/prompt` with `{text, files?, agents?, skills?}`; an image is `{uri: "data:<mime>;base64,...", name}`, a mentioned file or folder `{uri: "file:///<folder>/src/auth.ts", name: "src/auth.ts", mention: {start, end, text: "@src/auth.ts"}}`, an agent `{name, mention}`, a skill `{id, mention}`. Offsets count UTF-16 code units of `text` |
| Run a command | `POST /api/session/:id/command` with `{name, text, files?, agents?, skills?}`; `text` is the arguments and mentions are measured in it |
| Menus | `GET /api/command`, `/api/skill`, `/api/agent`, `/api/reference` and `/api/experimental/config/imported` with `location[directory]=<folder>`, and `GET /api/fs/find?location[directory]=<folder>&query=<typed>&limit=50` 100 ms after the last keystroke, a newer search cancelling an older one |
| Change model | `POST /api/session/:id/model` with `{model}` |
| Stop | `POST /api/session/:id/interrupt` |
| Permission requests | `GET /api/session/:id/permission`, then `POST /api/session/:id/permission/:requestID/reply` with `{decision: "once" \| "always" \| "reject"}` |
| Models | `GET /api/model?location[directory]=<folder>` |
| Live events | `GET /api/event` (server-sent events) |

The transcript applies these events as they arrive: `session.execution.started`, `.succeeded`, `.failed`,
`.interrupted`; `session.inbox.enqueued` and `.cancelled` (the person's messages); `session.step.started`,
`.ended`, `.failed`; `session.text.started`, `.delta`, `.ended`; `session.reasoning.started`, `.delta`, `.ended`;
`session.tool.input.started`, `.delta`, `.ended`, `session.tool.called`, `.success`, `.failed`. `permission.asked`
and `permission.replied` drive the approval card above the composer. Session list events (`session.created`,
`.renamed`, `.deleted` and the execution events) refresh the workspace whose folder holds the event's directory; `model.updated` refreshes the models. When the
stream drops, the app reconnects and reloads the open session.

The approval card offers Allow once and Deny, and Always allow only when the request carries patterns the engine
can remember. Rules the console sets to "ask" never offer Always.

### Images

People attach images with **Attach Images...** in the composer's `+` menu (PNG, JPEG, GIF, WebP and HEIC), by dropping
image files or pictures on the composer, or with Command-V when an image or an image file is on the clipboard (copied
text still pastes as text). Thumbnails sit above the text, each with an × to remove it.

Before sending, the app (`ImagePreparation`, with ImageIO) keeps an image as it is when it is PNG, JPEG, GIF or WebP,
upright, at most 2000 pixels on its longest side and at most 3.75 MB (5 MiB once base64 encoded). Anything else is
drawn upright at most 2000 pixels on a side and written as PNG when it has transparency, else JPEG, stepping down in
quality and size until it fits; HEIC always becomes JPEG. These are the engine's own image limits, so it never has
to shrink an image again or refuse one. A message holds at most 10 images and 15 MB of them. The rules are
`ImageAttachments` in SeyaliCore, covered by `ImageAttachmentsTests`.

Images go to the engine inline as `data:` URLs in the prompt's `files`. The engine stores them on the user message
(`GET /api/session/:id/message` returns `files: [{data, mime, name}]`) and sends them to the model as `image_url`
parts through Seyali Guard. The person's bubble shows them as thumbnails; a click opens a larger view with **Open in
Preview**.

Whether a model reads images comes from the console: each model's **Accepts images** setting in Model providers,
sent in `GET /api/den/v1/llm-providers` as the model's `modalities.input` (and in Guard's `/v1/models` as
`input_modalities`, which the engine reads too). A model the console does not mark is treated as text only. When the
selected model cannot read images the composer says so, names models that can ("qwen3-coder can't see images. Pick a
model that can, such as gpt-5."), and Send stays off until the person removes the images or picks another model. The
images are never dropped without telling them. The engine applies the same setting: for a model that cannot read
images it replaces each image with a note asking the model to tell the person, so a text-only model never receives
one (this needs an engine built with the `input_modalities` support in `paraframes.ts`).

On the iPhone, a message with images shows a chip with each image's name: transcript pages relayed through the
console carry `{type: "image", mime, name, bytes}` parts and never the pictures. Messages sent from the phone are text
only.

### Workspaces

The list lives in the app's defaults: `Workspaces` (folder paths in sidebar order), `ExpandedWorkspaces` and
`CurrentFolder` (the active one). Paths are kept absolute, without a trailing slash, with `~` expanded and symbolic
links resolved, so one folder is listed once however it was chosen. The first launch after this change copies the
old `RecentFolders` (up to 8) and `CurrentFolder` into the list, current folder first, so no folder the person
added is lost. The rules (adding, activating, removing, locating, and which workspace an engine event belongs to)
are `WorkspaceList` in SeyaliCore, covered by `WorkspacesTests`.

### Models

The console offers one provider, `lpr_seyali`, whose models are the ones the member may use
(`GET /api/den/v1/llm-providers`), and the organization's default (`GET /api/den/v1/me/desktop-config`, else the
provider's first pinned model). The engine
reaches the same models through its compiled-in `paraframes` provider, pointed at Seyali Guard by
`PARAFRAMES_MODEL_BASE_URL`. So a console model `qwen-coder` runs as `paraframes/qwen-coder` in the engine and is
stored as `{providerId: "lpr_seyali", modelId: "qwen-coder"}` in an Automation. No engine config file is written.

The composer picks, in order: a model the person chose in the picker for this session, the open session's model,
the model this person last chose (kept per person under `LastModel.<user id>`), the organization's default, and the
first model only when there is no default. The choice is worked out again whenever the list changes
(`ModelChoice` in SeyaliCore), so a list that arrives from the engine before the console answers no longer leaves the
first model selected. Only a pick in the picker is remembered; sending does not save the model.

### Artifacts

The list comes from `GET /api/den/v1/mcp-apps`. Opening one talks MCP (JSON-RPC over HTTP) to
`<console>/mcp/agent/connections/<id>` with the personal key: `initialize`, `tools/list`, `tools/call open_app`,
then `resources/read` for the `text/html;profile=mcp-app` page. The page runs in a `WKWebView` inside a frame
sandboxed to scripts only, with every `http`, `https`, `ws` and `file` load blocked and navigation refused. The
host side of MCP Apps follows the console's browser page (`apps/seyali-admin/src/ui/artifact-host.js`): it answers
`ui/initialize` and `ping`, sends the launch input and result after `ui/notifications/initialized`, and passes
`tools/call` to the console, asking first for any tool not marked read-only.

### Remote sessions (iPhone)

This Mac is a computer the person's iPhone can reach through the console, as the contract in
`apps/seyali-admin/docs/remote-sessions.md` describes. The phone never talks to the Mac: the Mac connects out to the
console and the console relays. The code is `SeyaliCore/Sources/SeyaliCore/Remote/Runner*.swift`, a port of the
OpenWork runner core the Electron app uses (`packages/remote-sessions`), and `SeyaliAgent/Services/RemoteAccess.swift`.

**Connection.** Once the person is signed in and the engine runs, the app mints a runner token with the personal key
(`POST /api/den/v1/session-runners/token`) for a runner id made once per Mac (`RemoteRunnerID` in the defaults), with
platform `darwin` and the capabilities the contract lists, `remote_session_only_v1` included, so the Mac never runs
scheduled Automations. The token is minted again every 30 minutes and after any `401`. The app keeps the work
announcement stream open (`GET /v1/automation-runners/events`), polls `GET /v1/automation-runner/work` when announced
and every minute, and every two seconds while a phone follows a session. It closes the stream before the Mac sleeps
and reconnects on wake and when the network changes. An admin's "disconnect" stops it until the person signs in again.

**What it reports.** The Mac's name (System Settings, General, Sharing) and its sidebar folders, each by name with a
workspace id that is a hash of its path, and the models the composer offers. While the person allows all sessions, the
sessions of every folder (title, when it changed, whether it runs), newest first, at most 100. Nothing else leaves
the Mac apart from what the phone asks for: transcript pages, and the newest page with each progress report.

**Commands and requests.** A phone's new session runs in the folder it names. A folder that left the sidebar but is
still on disk is added back without becoming the active one; one that is gone fails the command with "The folder X is
no longer on this Mac." The session starts with the phone's title and model, and its id is made from the command id
(`ses_` and the command id's letters and digits), so a retry finds the same session. It appears in the sidebar at
once, and messages the phone sends show in the open chat as they arrive. Requests read a transcript page, send a
message under the phone's message id (the engine never adds the same id twice), stop the turn this Mac sent last, and
answer a permission (once or reject, never always) or a question.

**The journal.** Every claimed command and request is written to `~/Library/Application Support/Seyali Agent/remote/<account>/journal.json`
(folder `0700`, file `0600`, one per console, organization, member and runner id) before anything happens to a session,
and every result before it is acknowledged. After a crash the app resends what was not acknowledged and never runs a
command twice. An unreadable journal stops remote sessions rather than being replaced. Failures go to
`~/Library/Logs/Seyali Agent/remote.log`, never prompts or transcripts.

**Settings.** Preferences has an iPhone card: iPhone access (Off, Sessions started on iPhone, All sessions; choices the
organization does not allow are disabled and its limit shows with a lock), and the connection with when the console
last answered. Until the person chooses, what the organization sets applies.

### Cloud handoff

A session keeps going in the cloud (the console's host) when the Mac goes away: lid closed, sleep, shutdown, network
lost, or the person quitting Seyali Agent. It comes back when the Mac does. The contract is
`apps/seyali-admin/docs/cloud-handoff.md`. The code is `SeyaliCore/Sources/SeyaliCore/Handoff/Handoff*.swift`
(Foundation only, tested on Linux) and `SeyaliAgent/Services/HandoffController.swift`. Every call uses the remote
access runner token.

**Turning it on.** Preferences, Cloud: "Continue in the cloud when this Mac is away or Seyali Agent quits", stored per
Mac on the console (`PUT /v1/handoff/settings`). The card shows the organization's limits and its lock when the
organization turned the feature off, and for each working session when its newest checkpoint was saved and its
size, or why it could not be saved (a file over the limit, a folder too large).

**While a session works.** The app follows the engine's events: `session.execution.started` and
`permission.asked` or `.replied` send a status report (`running` or `waiting`), and the execution events that end a
run send `idle`. Every 20 seconds it repeats the status of each working session: the console counts a Mac silent
for a minute as away even when its event stream still looks open. One second after each `session.step.ended` it
saves a checkpoint:

1. The engine's export of the session (`GET /api/experimental/session/:id/export`), serialized once, hashed and
   uploaded as those bytes.
2. The folder's files: in a git folder, what `git ls-files --cached --others --exclude-standard -z` lists (git from
   Homebrew, the Command Line Tools or Xcode, never the `/usr/bin/git` stub that offers an install), with the
   patterns of `.git/info/exclude` and the global excludes file; elsewhere every file except `node_modules/`,
   `.build/`, `DerivedData/`, `dist/`, `build/`, `.venv/`, `__pycache__/` and `.DS_Store`. Never `.git`; symbolic
   links are sent as links, never followed; permission bits travel. A file over the organization's limit, a folder
   over its limit or a name the console would refuse stops the checkpoint with a sentence, before anything is sent.
3. Hashes (sha256, CryptoKit) only for files whose size, modification time, inode or mode changed since the last
   look; the rest come from a cache in `~/Library/Application Support/Seyali Agent/handoff/<account>`.
4. A delta against the session's newest committed checkpoint (new or changed paths, deleted paths), or a full
   manifest the first time and after `base_mismatch`. Only the blobs the console lists as missing are uploaded,
   files over 16 MB streamed from disk, then the checkpoint is committed. Nothing changed (same export, same files)
   sends nothing.

A checkpoint costs one export and a directory walk (or one `git ls-files`) per step, plus reading the files that
changed. While one is uploading the next step's checkpoint waits and runs after it. Before the Mac sleeps or shuts
down, the app saves a last checkpoint of each working session, for at most two seconds.

**Quitting.** `applicationShouldTerminate` answers `.terminateLater` when a session is running or waiting and
handoff is on. The app stops remote access's polling, saves a last checkpoint of each working session and calls
`POST /v1/handoff/leave`, which tells the console the Mac is leaving so the sessions move at once rather than after
two minutes. The whole quit takes at most eight seconds; offline or on failure it quits anyway, and the console's
two-minute rule still moves a session whose checkpoint is fresh. A force quit or a crash sends nothing and falls back
to that rule with the newest checkpoint.

**In the cloud.** The sidebar shows a cloud instead of the state dot ("Running in the cloud. Follow it on your
iPhone."), and the composer is replaced by a card that says where the session is, with **Bring back now**. The Mac
never prompts, runs or saves a session while the console holds it.

**Coming back.** When remote access starts and whenever it reconnects (wake, network back), and every 30 seconds
while a session is away, the app calls `GET /v1/handoff/returns`, which also tells the console the Mac is back. For
each package that is ready (`HandoffReturner`):

1. It downloads the package and every blob, checking each sha256.
2. It applies the files three ways against the checkpoint the cloud started from. A path the Mac left as it was takes
   the cloud's write or delete; a path that already has the cloud's version is left alone; a path both changed keeps
   the Mac's version and gets the cloud's next to it as `name.cloud.ext` (`Makefile.cloud`, `.env.cloud`; when that
   name is taken by something else, `name.cloud-2.ext` and so on). A delete happens only when the Mac's file still
   matches the checkpoint. Each write goes to a temporary file in the same folder and is renamed over the path.
   Paths with `..`, absolute paths, links pointing outside the folder and anything under a symbolic link are refused:
   nothing is written outside the folder.
3. It replaces the session: stops the Mac's copy if it runs, keeps its export in
   `~/Library/Application Support/Seyali Agent/handoff/<account>/exports` for 7 days (0600), deletes it from the
   engine and imports the cloud's (`POST /api/experimental/session/import`) under the same id. If the import fails,
   the Mac's copy is imported back.
4. When the cloud was mid-task it sends the continue prompt, with "Files both changed: ..." when there were
   conflicts, so the task goes on here.
5. It acknowledges (`POST /v1/handoff/sessions/:id/ack` with the conflict count); the console deletes the cloud copy.

Each step is recorded, so a failure part way acknowledges nothing, shows the error on the session with **Try
again** and **Discard the cloud's work**, and a retry goes on from the step that failed. After a return the chat shows
"Continued in the cloud while this Mac was away. N files changed. M conflicts: ..." with **Show in Finder** for the
`.cloud` files. Deleting a session on the Mac discards its cloud copy and checkpoints too.

### Automations and usage

Automations use the console's Automation API: list, create in the cloud (`POST /api/den/v1/cloud-automations`),
run now, turn on or off, archive, run history and run details, and cancel a run. Usage shows
`GET /api/den/v1/gateway/usage-limits/me` and 30 days of `GET /api/den/v1/gateway/usage/me`.

## What this app does not do yet

Compared with the Electron app, these are not implemented:

- Running Automations on this Mac (the desktop Automation runner). Automations made here run in the cloud only.
- The built-in browser panel and computer use.
- Library management: sharing skills, agents and commands, and publishing from chat.
- Connector setup and per-person connector keys.
- Skills authoring.
- Sharing artifacts with people or groups, copying their organization link, and deleting them.
- Dictation in the composer.
- Questions the agent asks with forms, shell mode, compaction controls, session forking and reverting changes.
- Reasoning effort (model variants) in the model picker.
- Settings beyond Preferences, Account and Usage.
- More than one window, and notifications when a session finishes.
- Automatic updates.

## Reporting build errors

Send these with the report:

1. `xcodebuild -version` and `sw_vers`.
2. The failing step from Xcode's Report navigator (right-click the build, Copy Transcript), or the end of
   `xcodebuild -project apps/macos/SeyaliAgent.xcodeproj -scheme SeyaliAgent -configuration Debug build 2>&1 | tail -200`.
3. For package errors, `cd apps/macos/SeyaliCore && swift build 2>&1 | tail -100`.
4. For problems at run time, `~/Library/Logs/Seyali Agent/engine.log`.
