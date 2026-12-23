# Seyali Agent for Windows (WinUI 3)

A native Windows app for Seyali Agent, ParaFrames' coding and work agent, written in C# with WinUI 3 and the Windows
App SDK. It signs in to the Seyali Admin Console, runs the bundled `seyali` engine on the PC, and offers chat with the
agent on a folder, artifacts, cloud Automations and usage. It replaces the Electron Windows build (`apps/desktop`), the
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
      Engine/                  Engine client, events, transcript, chat turns, Markdown, images, workspaces,
                               the engine's environment and the controller that starts, watches and restarts it
      Console/                 Console client, sign-in, models and the model picker, Automations, usage
      Artifacts/               MCP client and the artifact host (MCP Apps)
      Platform/                Interfaces for secrets, processes, paths, notifications and settings, with portable versions
    SeyaliCore.ViewModels/     View models (CommunityToolkit.Mvvm): app, chat, sidebar rows, artifacts, Automations, usage
    SeyaliCore.Tests/          xUnit v3 tests; the Mac app's recorded fixtures are linked, not copied
    SeyaliAgent/               The WinUI 3 app: unpackaged, self-contained, x64 and ARM64
      Themes/Theme.xaml        Design tokens (light and dark), type, radii and button styles
      Views/                   Sign-in, the shell and sidebar, chat, composer, approval card, Artifacts, Automations, Settings
      Services/                Credential Manager, paths, pickers, image codec, notifications, policy, seyali-agent:// links
    Scripts/
      Get-Engine.ps1           Builds or copies seyali.exe into SeyaliAgent\Engine\win-<cpu>\
      live-world.mts           A real console with a scripted model, for the live tests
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

On Linux or macOS, `python3 apps/windows/Scripts/check-app-csharp.py` compiles every C# file of the WinUI app against
the real Windows App SDK and Windows SDK reference assemblies, with stubs for what the XAML compiler generates. It does
not check XAML markup or `x:Bind` expressions, which only the XAML compiler on Windows does.

## How it works on Windows

| Mac app | Windows app |
|---|---|
| Keychain item per console | Windows Credential Manager (`PasswordVault`), resource "Seyali Agent sign-in", one entry per console |
| `~/Library/Application Support/Seyali Agent` | `%LOCALAPPDATA%\Seyali Agent`: `settings.json`, `engine\` (the engine's config, data, cache and state) |
| `~/Library/Logs/Seyali Agent/engine.log` | `%LOCALAPPDATA%\Seyali Agent\Logs\engine.log` (and `app.log` for crashes) |
| `ConsoleURL` from a configuration profile | `ConsoleURL` string under `HKLM\Software\Policies\ParaFrames\Seyali Agent` (or `HKCU`). A managed address shows with a lock and cannot be changed |
| `ASWebAuthenticationSession` | The default browser, and `seyali-agent://` registered for the signed-in user by the Windows App SDK; a second launch hands the link to the running window |
| ImageIO | Windows Imaging Component: images are drawn upright, scaled with the Fant filter, written as PNG or JPEG. HEIC needs the HEIF Image Extensions |
| WKWebView for artifacts | WebView2, with the same sandboxed frame and relay as the Mac app |
| Dock bounce | Taskbar flash and a Windows notification when another session waits for approval |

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
Automations and usage. New for Windows: the engine's Windows environment, the engine controller behind a process
interface, the settings and policy store, and the view models.

Not ported yet, and listed in the order to do them:

1. **Remote sessions (phone control).** The Mac's `Remote/Runner*.swift`: registering this PC as a computer, the runner
   token, the command and request journal, polling, the engine adapter that runs the phone's commands, the transcript
   pages the phone reads, and iPhone access in Settings. Contract: `apps/seyali-admin/docs/remote-sessions.md`.
2. **Cloud handoff**, including leaving on quit (`POST /v1/handoff/leave`). The Mac's `Handoff/Handoff*.swift` and
   `HandoffController.swift`; contract `apps/seyali-admin/docs/cloud-handoff.md`. It needs the runner token from step 1.
   `AppViewModel.QuitAsync` already runs registered work, with a deadline, before the window closes and the engine stops.
3. **Imported setup** from Claude Code, Codex, Cursor and GitHub Copilot (the Mac's `ImportedSetup.swift`), which is
   changing on the Mac side now.
