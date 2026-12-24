# Seyali Agent for Windows (WinUI 3)

A native Windows app for Seyali Agent, ParaFrames' coding and work agent, written in C# with WinUI 3 and the Windows
App SDK. It signs in to the Seyali Admin Console, runs the bundled `seyali` engine on the PC, and offers chat with the
agent on a folder, artifacts, cloud Automations and usage. The person's iPhone can start and follow sessions on the PC,
working sessions continue in the cloud while the PC is away, and a folder's setup from other coding agents is picked up. It replaces the Electron Windows build (`apps/desktop`), the
way the native SwiftUI app in `apps/macos` replaced it on the Mac. The Electron app stays in the repository until this
app ships.

MIT licensed, like the rest of `apps/`. Nothing here uses `@openwork-ee/*` packages or code under `ee/`.

## Layout

```
apps/
  Seyali.Windows.sln           The four projects below, with x64 and ARM64 configurations
  global.json                  .NET 10 SDK, and the Microsoft Testing Platform for `dotnet test`
  windows/
    SeyaliCore/                Class library (net10.0), no Windows-only APIs: builds and tests on Linux and macOS too
      Http/                    Transport, JSON, server-sent events, errors, retries while the console restarts
      Engine/                  Engine client, events, transcript, chat turns, Markdown, images, workspaces, imported setup,
                               the agent journal,
                               the engine's environment and the controller that starts, watches and restarts it
      Console/                 Console client, sign-in, models and the model picker, Automations, usage
      Artifacts/               MCP client and the artifact host (MCP Apps)
      Remote/                  Remote sessions: the runner (wire, console, journal, core, engine adapter, transcript pages,
                               service) that makes this PC a computer the iPhone reaches, and the phone's client and state
      Handoff/                 Cloud handoff: settings, file set, hashes, checkpoints, the three-way return, leaving on quit
      Platform/                Interfaces for secrets, processes, paths, notifications and settings, with portable versions
    SeyaliCore.ViewModels/     View models (CommunityToolkit.Mvvm): app, chat, sidebar rows, artifacts, Automations, usage,
                               remote access, cloud handoff, imported setup and the journal
    SeyaliCore.Tests/          xUnit v3 tests; the Mac app's recorded fixtures are linked, not copied
    SeyaliAgent/               The WinUI 3 app: unpackaged, self-contained, x64 and ARM64
      Themes/Theme.xaml        Design tokens (light and dark), type, radii and button styles
      Views/                   Sign-in, the shell and sidebar, chat, composer, approval card, Artifacts, Automations, Settings
      Services/                Credential Manager, paths, pickers, image codec, notifications, policy, seyali-agent:// links
    Scripts/
      Get-Engine.ps1           Builds or copies seyali.exe into SeyaliAgent\Engine\win-<cpu>\
      live-world.mts           A real console with a scripted model, for the live tests
      handoff-live.mts         A real console with its cloud engine, a real "PC" engine and a scripted model, for the handoff test
      check-app-csharp.py      Compiles the app's C# on any OS without the XAML compiler
```

The app's XAML and code-behind are thin: what the app does lives in `SeyaliCore` and `SeyaliCore.ViewModels`, which are
the C# port of the Mac app's `SeyaliCore` package and its `AppModel` and `ChatModel`.

## Build on a Windows PC

### 1. Install

- Windows 10 version 1809 or later, or Windows 11, on x64 or ARM64.
- Visual Studio 2022 version 17.14 or later, or Visual Studio 2026, with these workloads:
  - **Windows application development**, with the **Windows App SDK C# Templates** component (WinUI 3).
  - **.NET desktop development**.
- The .NET 10 SDK. Visual Studio 2026 includes it; with Visual Studio 2022, install it from
  https://dotnet.microsoft.com/download/dotnet/10.0 if `dotnet --list-sdks` shows no 10.0 SDK.
- To build the engine: Bun 1.4.4 (https://bun.sh), and for `make cli` also Git for Windows (Git Bash) and GNU make.
- The WebView2 runtime, for artifacts. Windows 11 has it; on Windows 10 install the Evergreen runtime if it is missing.

### 2. Get the engine

The app starts `seyali.exe` from its own folder. Build it for each CPU you ship, from the repository root:

```powershell
pwsh -File apps\windows\Scripts\Get-Engine.ps1            # x64 and arm64
pwsh -File apps\windows\Scripts\Get-Engine.ps1 -Cpu x64   # one CPU
```

The script uses `dist\seyali\cli\windows-<cpu>\seyali.exe` when it exists, else builds it with Bun from
`vendor\opencode\packages\cli` with the Makefile's settings (`-Version`, `-ModelHosts`, `-GatewayOrigin` and `-Rebuild`
change them), and copies it to `apps\windows\SeyaliAgent\Engine\win-x64\seyali.exe` and `win-arm64\seyali.exe`. The
same engine comes from the Makefile in Git Bash:

```bash
make cli TARGET=windows-x64      # dist/seyali/cli/windows-x64/seyali.exe
make cli TARGET=windows-arm64    # dist/seyali/cli/windows-arm64/seyali.exe
make cli-all                     # every platform, with SHA256SUMS
```

then run `Get-Engine.ps1` to copy them next to the app. The engine embeds ripgrep and its terminal helper, so
`seyali.exe` is the only file the app needs. The build copies `Engine\<rid>\seyali.exe` next to `SeyaliAgent.exe`, and
warns when it is missing; without it the app signs in but shows "Seyali Agent is missing its engine".

### 3. Build and run

1. Open `apps\Seyali.Windows.sln` in Visual Studio.
2. Pick the platform, **x64** or **ARM64**, matching the PC, and set **SeyaliAgent** as the startup project.
3. Press F5. On first launch, check the console address and choose **Sign in with your browser**. The console's sign-in
   page opens in the default browser; after single sign-on it opens `seyali-agent://den-auth?...`, which Windows hands to
   the running app. If the browser cannot open the app, copy the code from the sign-in page into **Use code**.

From a terminal:

```powershell
dotnet build apps\windows\SeyaliAgent -p:Platform=x64
apps\windows\SeyaliAgent\bin\x64\Debug\net10.0-windows10.0.19041.0\win-x64\SeyaliAgent.exe
```

A Debug build reads `SEYALI_ENGINE_PATH` to start an engine from another path.

### 4. Test

```powershell
cd apps\windows
dotnet test SeyaliCore.Tests
```

The unit tests need nothing else. The live tests (`LiveTests`) run the view models against a real console and a real
engine, and are skipped until these are set:

1. From the repository root, with Node 24: `node apps/windows/Scripts/live-world.mts`. It starts a console on port 8797
   (`PORT` changes it) whose Seyali Guard answers from a scripted model, and prints `SEYALI_TEST_CONSOLE_URL`,
   `SEYALI_TEST_CONSOLE_COOKIE` (a browser session, to get the sign-in link), `SEYALI_TEST_CONSOLE_KEY` and
   `SEYALI_TEST_ROOT`. Set them in the shell that runs the tests.
2. `SEYALI_TEST_ENGINE_BIN`: a `seyali` binary (`seyali.exe` on Windows). On Linux the tests find
   `vendor/opencode/packages/cli/dist/cli-linux-x64/bin/seyali` by themselves.
3. An engine only sends prompts to the model hosts compiled into it (`SEYALI_MODEL_HOSTS`). When those do not include
   `127.0.0.1`, map a name they do include to it (for example `127.0.0.1 seyali-console.internal.paraframes.org` in the
   hosts file) and set `SEYALI_TEST_MODEL_BASE_URL=http://seyali-console.internal.paraframes.org:8797/v1`, the same
   console under that name.

The live test signs in through the console's browser link, starts the engine through the app's own process launcher,
sends a message on a new folder and reads the streamed reply, approves a shell command from the approval card, checks
that a text-only model keeps an image from being sent, sends the image to a model that sees images, reopens the
conversation, and signs out (the console then refuses the old key).

`LiveRemoteTests` uses the same world and also needs `SEYALI_TEST_CONSOLE_KEY` (the member's key it prints), which a
simulated iPhone signs in with. The app opens a folder set up for Claude Code and Cursor (`CLAUDE.md`, a Cursor rule, a
Claude Code command and a `.mcp.json` tool, which `live-world.mts` allows by policy), reads what the engine imported,
answers the tool question with "Not now", then turns the tool on with its switch. Then the iPhone, through the console's phone API, sees the PC online
with its folder and models, starts a task on it, sees it wait for approval and allows the command once, waits for the
answer, reads the transcript a page at a time, sends a follow-up twice under one message id (it arrives once), opens a
session started on the PC, and is refused once the PC narrows access. The runner's journal on disk holds no key.

`HandoffLiveTests` needs the console's cloud engine. From the repository root, with Node 24:

```bash
SEYALI_HANDOFF_ENGINE=$PWD/dist/seyali/cli/linux-x64/seyali SEYALI_TEST_MODEL_HOST=seyali-console.internal.paraframes.org \
  node apps/windows/Scripts/handoff-live.mts
```

and set the variables it prints. `SEYALI_TEST_MODEL_HOST` names the scripted model to both engines; it must be a host
the engine build allows and must point at `127.0.0.1` (the hosts file mapping above), or be left out for a build that
allows loopback. A task starts on the "PC" engine, is checkpointed after its first step, moves to the cloud on quit,
changes three files there while the iPhone reads it under Cloud, and comes back: the files are applied with one
conflict kept as `README.cloud.md`, the conversation is replaced with the cloud's and continues on the PC, and the
console deletes the cloud copy.

On Linux or macOS, `python3 apps/windows/Scripts/check-app-csharp.py` compiles every C# file of the WinUI app against
the real Windows App SDK and Windows SDK reference assemblies, with stubs for what the XAML compiler generates. It does
not check XAML markup or `x:Bind` expressions, which only the XAML compiler on Windows does.

## How it works on Windows

| Mac app | Windows app |
|---|---|
| Keychain item per console | Windows Credential Manager (`PasswordVault`), resource "Seyali Agent sign-in", one entry per console |
| `~/Library/Application Support/Seyali Agent` | `%LOCALAPPDATA%\Seyali Agent`: `settings.json`, `engine\` (the engine's config, data, cache and state) |
| `~/Library/Logs/Seyali Agent/engine.log` | `%LOCALAPPDATA%\Seyali Agent\Logs\engine.log` (and `app.log` for crashes) |
| `ConsoleURL` in the app's defaults pins the console | `ConsoleURL` string under `HKLM\Software\Policies\ParaFrames\Seyali Agent` (or `HKCU`) pins it. A pinned console shows with a lock, cannot be changed, and a sign-in link from another console is refused. Without it the app starts at `https://seyali.canoe-ai.com` and keeps the console that issued its key, as on the Mac (`ConsoleHosts.PublicAddress`) |
| `ASWebAuthenticationSession` | The default browser, and `seyali-agent://` registered for the signed-in user by the Windows App SDK; a second launch hands the link to the running window |
| ImageIO | Windows Imaging Component: images are drawn upright, scaled with the Fant filter, written as PNG or JPEG. HEIC needs the HEIF Image Extensions |
| WKWebView for artifacts | WebView2, with the same sandboxed frame and relay as the Mac app |
| Dock bounce | Taskbar flash and a Windows notification when another session waits for approval |

### Remote sessions (iPhone)

The runner is the Mac app's, ported: the same capabilities, the same journal format and the same rules. On Windows:

- The PC registers as `win-<uuid>` (kept in `settings.json`), with platform `win32` and the PC's name as Windows shows it.
  The runner token is minted from the sign-in key, which stays in Credential Manager; the token lives in memory only.
- The journal is `%LOCALAPPDATA%\Seyali Agent\remote\<hash of console, organization, member and runner id>\journal.json`,
  written to a temporary file, flushed to disk and renamed over the old one. A journal that cannot be read stops the
  runner instead of being replaced. It never holds a key. `folders.json` beside it remembers folders the iPhone used.
- A folder's workspace id hashes its path in one form (backslashes, upper case), so `C:\Users\Dev\Docs` and
  `c:/users/dev/docs` are one folder to the iPhone, and sessions match their folder whatever the letter case.
- The runner closes its event stream before the PC sleeps and reconnects on resume and when the network changes
  (`PowerManager.SystemSuspendStatusChanged`, `NetworkChange`). While the console restarts (a 502, 503 or 504, or a
  refused connection) the runner tries again within 5 seconds and shows "Connecting" for up to 30 seconds before it
  says it can't reach the console, never a raw status; calls that repeat safely (cloud handoff's, the phone client's)
  are retried for up to 30 seconds.
- Every two seconds while a phone follows a session the runner reports progress and picks up requests. It decides again
  after reconciling, so a command the console retired leaves no extra request poll behind (the desktop runner's
  `inActiveRemoteUse` fix).
- Settings, iPhone: Off, Sessions started on iPhone, or All sessions, with the organization's limit shown with a lock, and
  the connection with Try again. Connection failures go to `Logs\remote.log`, never prompts or transcripts.

### Cloud handoff

- Working sessions report their status every 20 seconds and are checkpointed a second after each finished step. Closing
  the window saves a last checkpoint of each working session and asks the console to move them (`POST
  /v1/handoff/leave`), within 15 seconds of the window's 20 second limit, with the closing overlay shown meanwhile.
- The file set: in a git work tree, what `git ls-files --cached --others --exclude-standard -z` lists, with `git.exe` from
  the `PATH` or Git for Windows' usual folders. Without git, or outside a work tree, the folder is walked and the default
  ignore list (`node_modules/`, `build/` and so on) left out. Paths go to the console with `/`.
- Bytes are hashed exactly as they are on disk: no line-ending conversion anywhere, so a file git checked out with CRLF
  stays CRLF in the cloud, compares equal when it comes back unchanged, and a file the cloud wrote comes back byte for
  byte. The session export is serialized once (sorted keys, as the Mac does) and those bytes are hashed and uploaded.
- Windows has no permission bits: a file is sent as 0644, 0755 when git records it as executable, without write bits when
  it is read-only. A mode change from the cloud only sets or clears read-only. .NET has no portable inode, so a file is
  hashed again when its size, time or mode changed.
- Coming back, the three-way apply keeps the PC's version and saves the cloud's as `name.cloud.ext`. Names compare
  without regard to letter case, so two cloud paths that differ only in case meet the same file and the second is kept
  as a cloud copy. A name Windows does not allow (`CON`, `aux.txt`, a trailing dot or space, `:`) and a link Windows
  refuses to create (links need Developer Mode) are reported in the return and not written. Long paths work: the app
  manifest is `longPathAware`.
- Settings, Cloud: the switch, the organization's limits, and when each working session was last saved.

### Imported setup

What the engine picks up from Claude Code, Codex, Cursor and GitHub Copilot (`GET /api/experimental/config/imported`,
`docs/seyali-agent-imported-setup.md`) shows under Settings, Imported setup, per agent, with a switch per tool. Tools
found in a folder wait above the conversation with "Found N tools from ... Turn them on?" and a switch each; nothing
runs until the person says yes, and the answer is kept by the engine (`PUT /api/experimental/config/imported/mcp/:id`).

### Journal

The agent's journal of the open folder (`docs/seyali-agent-journal.md`, `GET /api/experimental/journal`) opens from
the sidebar: entries by day, a type filter, search, a link to each entry's session, and editing in place. Settings,
Journal turns it on or off for the folder and includes it in git. A session the agent worked on while the person was
away opens with a "While you were away" card above the conversation.

### The engine

The engine gets the Mac app's environment (`PARAFRAMES_MODEL_BASE_URL=<console>/v1`, `PARAFRAMES_MODEL_API_KEY`,
`OPENCODE_SERVER_PASSWORD`, `HOME`, the `XDG_*` folders and `LANG`) plus what Windows programs need to work:
`SystemRoot`, `ComSpec`, `PATHEXT`, the program and profile folders, `PATH`, `TEMP`, `TMP`, `USERPROFILE`, `USERNAME`,
proxy variables when set, `BUN_CONFIG_DNS_RESULT_ORDER=verbatim`, and `NODE_EXTRA_CA_CERTS` pointing at the PC's trusted
root certificates. Nothing else from the app's environment is passed on. The engine runs `seyali serve --stdio` and
exits when the app closes its standard input, so it never outlives the app.

## Design

The look follows the Mac app, which follows the React app (`apps/app`): the same slate tokens in light and dark, a 280
pixel sidebar on the canvas, the page on a rounded panel, the round send button and quiet model pill. `DESIGN.md` rules
the app follows: P1, P3 (technical details behind a button), P4 (a managed console address and a folder that is gone
stay visible), P9 and T4 (the approval card names the action and what it applies to, above the composer, with Esc and
Ctrl+Enter), P11 (notices above the conversation), S1, S2, S6 (Ctrl+N, Ctrl+O, Ctrl+Shift+S, Ctrl+. and the approval
chords), C1, C3, C4 (tool steps as sentences), C5, C6 (empty and error states say what to do), C7, C8, V1 to V4, T1
(steps fold into "Worked for 3.2s · 2 steps"), T2 (a failed step keeps its ink; red only for the error that ends a
turn) and T5.

The composer's `/` and `@` menus follow the Mac app's (`apps/macos/README.md`): `/` typed first lists the engine's
commands (with where an imported one came from), the skills the chosen model is offered and the app's `/new` and
`/model`; `@` at the start of a word lists subagents, references and the files and folders `GET /api/fs/find` returns
for the session's folder, searched 100 ms after the last keystroke with a newer search cancelling an older one. Up and
Down move, Enter or Tab chooses, Esc closes, and Enter sends only while no menu is open; Shift+Enter is always a new
line. A choice becomes `/name ` or a token such as `@src/auth.ts` that Backspace removes whole, and goes to the engine
as `files`, `agents` or `skills` with a `mention` measured in UTF-16 code units of the sent text. The menu is a popup
anchored to the composer that keeps the keyboard in the text box (S7), with Narrator names on its rows. The logic is
`SeyaliCore/Engine/Composer.cs` and `ChatViewModel`, tested by `ComposerTests` and the view model tests against
answers recorded from the engine.

The remote-session, cloud and imported-setup screens follow the Mac app's: Settings, iPhone, Cloud and Imported setup
are S2 rows with the organization's limits in neutral ink behind a lock (P4, C5); the tool question waits above the
conversation with a switch per tool and runs nothing until the person says yes (P9, P11, T4); a session the cloud holds
shows a card in place of the composer with one action (T5, P1); and what came back from the cloud is a notice above the
conversation (P11).

## Publish and sign

```powershell
dotnet publish apps\windows\SeyaliAgent -c Release -r win-x64 -p:Platform=x64
dotnet publish apps\windows\SeyaliAgent -c Release -r win-arm64 -p:Platform=ARM64
```

Each writes a self-contained folder (the .NET runtime and the Windows App SDK included, `seyali.exe` next to
`SeyaliAgent.exe`) under `bin\<platform>\Release\net10.0-windows10.0.19041.0\<rid>\publish\`. It runs from any folder
the user can write to, with no installer and no administrator rights.

Still to do before a release:

- Sign `SeyaliAgent.exe`, its DLLs and `seyali.exe` with the organization's certificate. `scripts/release/windows-signatures.ps1`
  (Azure Artifact Signing), which signs the Electron build, can sign the publish folder the same way.
- Wrap the folder in an installer (an MSIX package, or a per-user installer such as WiX or Inno Setup that installs to
  `%LOCALAPPDATA%\Programs\Seyali Agent` and adds a Start menu entry). An MSIX package would also register
  `seyali-agent://` in its manifest instead of at first launch.
- Replace the placeholder icons in `SeyaliAgent\Assets` with the ParaFrames logo.

## Status

Ported from the Mac app and tested here: the engine client and its event stream, the transcript and chat turns,
Markdown, the model catalog and picker (with which models see images), image rules and preparation, workspaces (with
Windows paths), sign-in, the console client, retries while the console restarts, the MCP client and artifact host,
Automations and usage; remote sessions (the runner's wire, console, journal, core, engine adapter, transcript pages and
service, the iPhone access setting, and the phone's client, event stream and state); cloud handoff (settings, file set,
hashing, checkpoints and deltas, uploads, leaving on quit, the three-way return, the return of a session and its
continuation); and imported setup. New for Windows: the engine's Windows environment, the engine controller behind a
process interface, the settings and policy store, the view models, Windows path rules for remote sessions and handoff,
and sleep and network handling.

Not ported, as they only make sense on an iPhone: the phone's push-notification helpers (`ControllerPush`) and its
`seyali-mobile://` sign-in (`ControllerSignIn`).

Tests: `dotnet test` runs 256 tests: 252 pass with nothing else running, three live tests need the worlds above, and one
needs NTFS. The remote-session and handoff tests are the Mac app's, ported, against the same recorded console answers,
plus Windows path cases. The live tests above ran against a real console and the Linux `seyali` build.

Not verified without a Windows PC (the XAML compiler and WinUI run only on Windows; `check-app-csharp.py` compiles the
app's C#):

- The `/` and `@` menu popup: its placement above the composer (and flipping below near the top of the window), focus
  staying in the text box when a row is clicked, the keys reaching `PreviewKeyDown` before the text box, and Narrator
  reading the rows.
- The new Settings pages (iPhone, Cloud, Imported setup), the tool question above the conversation, the cloud card in
  place of the composer, the return banner and "Show in File Explorer", and the closing overlay only while sessions move.
- Sleep and resume through `PowerManager`, and network changes.
- `git.exe` discovery and `git ls-files` on Windows, executable bits from the git index, read-only files, and the case
  rules of the three-way apply on NTFS (`TwoCloudPathsThatDifferOnlyInCaseMeetTheSameFileOnWindows` runs only there).
- Creating links from the cloud without Developer Mode, and Windows names the cloud wrote.
- Remote access and handoff against a console from a real PC, behind a proxy.
