# Seyali Agent: build, distribute, and operate

Seyali Agent is ParaFrames' replacement for Claude Code and Codex. It ships as two programs built from this repository:

| Program | Who uses it | Built from |
|---|---|---|
| **`seyali`**, a terminal agent (`seyali`, `seyali run "…"`, `seyali models`) | developers | `vendor/opencode` (OpenCode v2.4.6, MIT, vendored) |
| **Seyali Agent** for Windows, a native WinUI 3 desktop app | developers and interns | `apps/windows` (C#, MIT) |

The Windows app runs the same `seyali` binary as its engine, bundled next to `SeyaliAgent.exe`. It is a native WinUI 3 app in `apps/windows`, the counterpart of the native SwiftUI Mac app in `apps/macos`; [`apps/windows/README.md`](apps/windows/README.md) covers building and shipping it. The Electron app (`apps/desktop`, `apps/app`, `apps/server`) is the previous Windows build. It stays in the repository while the native app replaces it, and its installer steps below still work.

```
 laptop                                           ParaFrames network
┌───────────────────────────────┐               ┌───────────────────────────────────────────┐
│ Seyali Agent (desktop)         │  per-user     │ Den (sign-in, org, members, usage)        │
│   └─ seyali engine (sidecar)   │──token───────▶│ AI Gateway  ── vendor keys live here ──┐  │
│ seyali (terminal)              │               │   ├─ self-hosted model (A100 40GB)     │  │
└───────────────────────────────┘               │   ├─ OpenAI API                        │  │
  only hosts in SEYALI_MODEL_HOSTS               │   ├─ Gemini (Vertex AI)                │  │
                                                │   └─ open-weight hosts (Together, …) ◀─┘  │
                                                └───────────────────────────────────────────┘
```

Laptops never hold a vendor API key. They hold a personal company token, and the gateway decides which models that token may use.

---

## 1. What the build locks down, and where

| Requirement | How it is enforced | Where |
|---|---|---|
| Models only through ParaFrames | Model providers are denied except `paraframes` and the Den gateway's `ipr_*` providers. A model whose request URL is not on `SEYALI_MODEL_HOSTS`, or that has no URL and would fall back to a vendor's public API, is removed before anyone can select it. | `vendor/opencode/packages/core/src/paraframes.ts`, `…/config/plugin/policy.ts` |
| Users cannot undo it | The baseline policy is compiled into the binary and ranks above `~/.config/seyali/opencode.json` and project `.opencode/` files. Only the administrator-only system directory (`/etc/seyali`, `/Library/Application Support/seyali`, `%ProgramData%\seyali`) or the MDM profile `org.paraframes.seyali.managed` can relax it. | `…/core/src/config.ts` |
| No vendor sign-ins | `integration.connect` / `integration.use` are denied except the ParaFrames gateway (`SEYALI_GATEWAY_ORIGIN`): no Anthropic, OpenAI or ChatGPT, GitHub Copilot, OpenCode Zen, Go or Console, OpenWork Cloud. | `paraframes.ts` |
| No public model catalog | `models.dev` / `models.opencode.ai` are never fetched; the catalog snapshot compiled into the binary is used. | `…/cli/src/server-process.ts` |
| No self-updates | `seyali upgrade` and background update checks never contact opencode.ai, npm or Homebrew. The desktop app runs in "managed updates" mode. | `…/cli/src/services/updater.ts`, `apps/desktop/electron/main.mjs` |
| No telemetry | The engine has no analytics. OTLP export (opt-in through `OTEL_EXPORTER_OTLP_ENDPOINT`) is honoured only for a ParaFrames host. The desktop app is an enterprise build, so it sends no product analytics and no error reports. | `…/cli/src/index.ts`, `apps/desktop/electron/desktop-distribution.mjs` |
| No external MCP | Remote MCP servers are removed unless they are on `SEYALI_MODEL_HOSTS` or this machine. None are configured by default. Add your internal MCP gateway's host when it exists. The Seyali Admin Console can narrow this further to its connector domains (section 7). | `policy.ts` |
| No web leakage | Hosted web search and the `webfetch` tool are denied. | `paraframes.ts` |
| No remote access | Device pairing and the remote access tunnel are denied. That also stops a browser from signing in to `seyali`'s local web UI with a pairing code (password sign-in still works). The terminal UI and the desktop app are unaffected. | `paraframes.ts` |

**Verified end to end** with a mock model server and a logging proxy on every other host:
- With only `PARAFRAMES_MODEL_BASE_URL` and a personal key set, `seyali models` listed exactly the models the endpoint offered that key.
- `seyali run -m paraframes/<model>` answered through the private endpoint with the user's token.
- `openai/*` was unavailable despite `OPENAI_API_KEY`, a key in the user config, and a user policy that tried to allow every provider.
- A user-configured provider pointed at an allowed host under another name was refused.
- A model whose own `baseURL` pointed elsewhere was removed.
- **Zero** requests left for any other host.

### What a binary cannot enforce on its own

Read this before telling anyone "nothing can leave".

1. **The agent can run shell commands.** Approving `curl`, `git push` or `scp` sends data wherever that command points. Treat the engine lockdown as one layer, and enforce egress at the network too: an MDM-managed firewall or proxy allowlist on laptops (`*.internal.paraframes.org`, your Git host, package registries).
2. **The desktop app still bundles the upstream OpenCode v1 engine.** It is pinned and hash-verified, and the app uses it only to start up and migrate older chats before moving to the hardened v2 engine (`seyali`). In Den, turn on *Run every chat on OpenCode v2*. Removing v1 from the desktop is the top follow-up (`apps/server/src/engine-v2-preview.ts`).
3. **Local plugins and local (stdio) MCP servers are code the user installs.** They run with the user's rights, like any program.
4. **The app names come from the build's brand.** `openworkBrand` in `apps/desktop/electron-builder.seyali.yml` sets the app name, the control plane name (*Seyali Admin Console*, in place of Den and OpenWork Cloud) and the sidebar logo. Every screen, the window and tab title, and the agent's prompt read them. OpenWork's hosted services (OpenWork Models and Free, feedback, docs and Den web links) are hidden while the organization server is not OpenWork's hosted cloud. To see the brand without an installer, start the web app or Electron in development with `OPENWORK_DESKTOP_BRAND_CONFIG=apps/desktop/electron-builder.seyali.yml`, and the local server with `OPENWORK_PRODUCT_NAME="Seyali Agent"` (the desktop app sets it for you).

---

## 2. Prerequisites (build machines)

| Tool | Version | Why |
|---|---|---|
| Bun | 1.4.4 (`vendor/opencode/package.json` → `packageManager`) | builds `seyali` |
| Node.js | 24.x (`.nvmrc`) | builds the desktop app |
| pnpm | 11.x | desktop app dependencies |
| Windows 10/11 x64, Git for Windows (Git Bash) and GNU make | for the Windows `.exe` | builds the NSIS installers; `make cli` and `make cli-all` also run on macOS and Linux |
| PowerShell 7 (`pwsh`) and Azure Artifact Signing | for a signed `.exe` | see **Signing** below |

The build downloads packages from npm and GitHub (release assets for Bun, ripgrep and the pinned OpenCode v1 archive, plus one dependency, `ghostty-web`, fetched straight from GitHub). Run it on a CI runner with that access, not on developer laptops.

### One-time values

Set these for every build (defaults are in the `Makefile`):

```bash
export SEYALI_VERSION=0.1.0                                  # bump for every release
export SEYALI_MODEL_HOSTS='*.internal.paraframes.org'  # every host seyali may send prompts or code to
export SEYALI_GATEWAY_ORIGIN=https://ai.internal.paraframes.org       # your Den AI Gateway
```

Put the logo at `branding/paraframes-logo.png`: a 1024×1024 square PNG with a transparent background, no larger than 512 KB.

---

## 3. Build

### The `seyali` CLI

```bash
make cli          # this machine only  → dist/seyali/cli/<os>-<arch>/seyali
```

```bash
make cli-all      # macOS, Linux, Windows (x64 and arm64), cross-compiled  → dist/seyali/cli/*/seyali[.exe] + SHA256SUMS
```

Check a build:

```bash
dist/seyali/cli/linux-x64/seyali --version    # seyali v0.1.0
```

`x64` builds need AVX2, which almost every machine from 2015 on has. For older CPUs, build the `-baseline` variant (`TARGET=linux-x64-baseline`).

### Seyali Agent for Windows (native)

The Windows build of Seyali Agent is the native WinUI 3 app in `apps/windows`, built with Visual Studio 2022 on a Windows PC.
[`apps/windows/README.md`](apps/windows/README.md) lists the workloads, how to put `seyali.exe` next to the app
(`make cli TARGET=windows-x64`, or `apps/windows/Scripts/Get-Engine.ps1`), and how to build, test, publish and sign it.
The Mac app is the native app in `apps/macos`, built with Xcode.

### The Electron installer for Windows (being replaced)

The Electron app in `apps/desktop` is the previous Windows build of Seyali Agent. The native app in `apps/windows`
replaces it; until then these steps still build its installer.

Run on a Windows 10/11 x64 machine, in Git Bash:

```bash
make desktop                  # → apps/desktop/dist-electron/seyali-agent-win-x64-<version>.exe and seyali-agent-win-arm64-<version>.exe
make desktop WIN_ARCHS=x64    # the x64 installer only
```

`make desktop` does the following:
1. Stops unless it runs on Windows (see **Why Windows** below), then runs `pnpm install`.
2. Checks the logo (a square PNG of at least 256×256 and at most 512 KB) and copies it to `apps/desktop/branding/seyali/icon.png`. electron-builder converts it to the `.ico` of the app and the installer. The window and taskbar icons, notifications and every logo in the app use it too.
3. For each CPU in `WIN_ARCHS` (default `x64 arm64`):
   - builds `seyali.exe` for that CPU (`make cli TARGET=windows-x64` or `windows-arm64`) and installs it as the app's engine (`apps/desktop/scripts/prepare-sidecar.mjs` with `SEYALI_ENGINE_BINARY`) instead of downloading upstream OpenCode v2
   - runs `pnpm run package:electron:seyali --x64` (or `--arm64`), which packages with `apps/desktop/electron-builder.seyali.yml` and `--win`
   - refuses the installer if its engine is not this build's `seyali`: the checksum and version in the packaged `versions.json` must match, and on a matching CPU `seyali.exe --version` must report `SEYALI_VERSION`
4. The installer it produces:
   - app name **Seyali Agent**, app ID `org.paraframes.seyali-agent`
   - NSIS, installed per user in `%LOCALAPPDATA%\Programs\Seyali Agent`, no administrator rights needed
   - URL schemes `seyali-agent://` and `openwork://` (Den's sign-in hands off on it), which the app registers for the user when it starts; the NSIS installer does not register URL schemes
   - no public update feed: the app runs in managed updates mode

**Why Windows.** pnpm installs the app's native modules (SQLite, the terminal, the sandbox) for the operating system that runs `pnpm install` (`supportedArchitectures` in `pnpm-workspace.yaml`), and electron-builder runs the NSIS installer it has built to write the uninstaller, which needs Wine on macOS and Linux. A Windows installer packaged on a Mac or a Linux machine would carry that system's native modules and fail on Windows, so `make desktop` stops there. In CI, use a Windows runner, as upstream OpenWork does. One x64 machine packages both CPUs.

**Signing.** Unsigned installers trigger SmartScreen warnings. The build signs the app's `.exe`, `.dll` and `.node` files, the uninstaller and the installer through `apps/desktop/scripts/windows-sign.cjs`, which calls `scripts/release/windows-signatures.ps1` with Azure Artifact Signing (formerly Trusted Signing). electron-builder's `CSC_LINK` and `WIN_CSC_LINK` are not read. On the build machine:
1. Install the signing module in PowerShell 7: `Install-Module ArtifactSigning -RequiredVersion 0.1.8`.
2. Sign in to Azure (`az login`, or `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and a secret or federated token) as an identity with the certificate profile signer role on your Artifact Signing account.
3. Set these, then run `make desktop`:

```bash
export SIGN_WINDOWS=true
export AZURE_ARTIFACT_SIGNING_ENDPOINT=https://<region>.codesigning.azure.net
export AZURE_ARTIFACT_SIGNING_ACCOUNT=<account>
export AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE=<certificate profile>
export WINDOWS_PRESERVED_SIGNATURES="$TEMP/seyali-preserved-signatures.jsonl"   # lists files that keep their vendor's signature
```

Check the result in PowerShell:

```powershell
Get-AuthenticodeSignature apps\desktop\dist-electron\seyali-agent-win-x64-0.1.0.exe
pwsh -File scripts/release/windows-signatures.ps1 -Mode Verify -Path apps/desktop/dist-electron/win-unpacked -Installer apps/desktop/dist-electron/seyali-agent-win-x64-0.1.0.exe
```

To sign with a certificate of your own (a `.pfx` or a hardware token) instead, change `windows-sign.cjs`; without `SIGN_WINDOWS=true` the installers are unsigned.

### Tests

```bash
make test
```

This runs the engine's config and policy tests (including `core/test/config/paraframes.test.ts`), the engine typechecks, and the desktop brand and CLI-install tests. Run `pnpm check` before opening a pull request.

---

## 4. Distribute

1. Put the signed installers and `dist/seyali/cli/*` (with `SHA256SUMS`) on an internal share or MDM.
2. **Windows desktop users:**
   - Install Seyali Agent. The installer needs no administrator rights and installs for the signed-in user. With Intune or another MDM, deploy it as a Win32 app that installs in the user's context, silently: `seyali-agent-win-x64-<version>.exe /S`.
   - Point the first launch at your Den: write `%LOCALAPPDATA%\openwork\desktop-bootstrap.json` for each user (the folder is `openwork` in every build; `%XDG_CONFIG_HOME%\openwork\` wins when that variable is set, and `OPENWORK_DESKTOP_BOOTSTRAP_PATH` selects another file). The file belongs to the user and only fills in the server address; it is not a policy.

     ```json
     {
       "baseUrl": "https://den.internal.paraframes.org",
       "requireSignin": true,
       "writtenAt": "2027-01-01T00:00:00.000Z"
     }
     ```

   - People sign in with their company account (`@paraframes.org`, `@intern.paraframes.org` or `@guest.paraframes.org`).
   - Developers: **File → Install "seyali" Command in PATH** links the app's engine as `%LOCALAPPDATA%\Programs\Seyali Agent\bin\seyali.cmd` and adds it to the user's PATH.
   - With the native app (`apps/windows`), the console address comes from the sign-in screen, or IT sets it for everyone
     with the `ConsoleURL` string value under `HKLM\Software\Policies\ParaFrames\Seyali Agent` (see
     [`apps/windows/README.md`](apps/windows/README.md)). The bootstrap file above is for the Electron build.
   - Mac users install the native app from `apps/macos`.
3. **Terminal-only developers:** copy `seyali` onto their PATH, or install it with your MDM.
4. **Push a system policy with MDM** (recommended). It ranks above the baseline, so this is also where IT relaxes or tightens rules:

```jsonc
// /etc/seyali/opencode.json   (macOS: /Library/Application Support/seyali/opencode.json, Windows: %ProgramData%\seyali\opencode.json)
{
  "policies": [
    // Example: allow web fetches only to internal docs
    { "action": "tool.use", "resource": "webfetch:https://docs.internal.paraframes.org/*", "effect": "allow" }
  ]
}
```

5. **Updates:** ship a new installer through the same channel. Neither program updates itself.

---

## 5. Models

### Recommended setup: everything through the Den AI Gateway

Choices this follows:
- Vendor APIs are reached directly from the gateway: OpenAI, Gemini, and hosted open-weight models.
- The team also self-hosts on one A100 40GB.

In Den → **AI Gateway**, add each provider with ParaFrames' key. The keys stay on the server:

| Provider in the gateway | Use it for |
|---|---|
| **Self-hosted (custom OpenAI-compatible)**, pointing at the A100 server | Default, cheapest, most private. Day-to-day coding for everyone. |
| **OpenAI** (API key, with zero-data-retention requested from OpenAI) | Hard reasoning and large refactors |
| **Google Gemini** (Vertex AI; see below) | Long-context work, second opinion |
| **Together, Fireworks or Groq** (open-weight: Qwen3-Coder, DeepSeek, Llama) | Bigger open models than one A100 can hold |

Use the gateway's per-person model grants and usage-limit policies to keep interns on the self-hosted and open-weight tiers if you want.

### The self-hosted model on one A100 40GB

One 40 GB A100 limits model size and how many people one card can serve at once. Starting points (test them on your own repos):

| Model | Weights on the card | Notes |
|---|---|---|
| **Qwen3-Coder-30B-A3B-Instruct** (AWQ 4-bit) | ≈ 17 GB | Mixture-of-experts with only ≈3B active parameters, so it is fast. Strong at agentic coding and tool calls. Leaves ≈ 18 GB for context. **Recommended default.** |
| **gpt-oss-20b** (MXFP4) | ≈ 13 GB | Good tool use and reasoning, very fast. Leaves the most room for long contexts. Check vLLM's gpt-oss guide for Ampere (A100) kernel support in your vLLM version. |
| Devstral Small (24B, AWQ) | ≈ 14 GB | Built for coding agents |

The A100 has no FP8 tensor cores. Use BF16 or 4-bit (AWQ/GPTQ/MXFP4) checkpoints, not FP8 ones.

Serve with vLLM's OpenAI-compatible server, on the private network only:

```bash
# MODEL: a 4-bit AWQ build of Qwen/Qwen3-Coder-30B-A3B-Instruct from Hugging Face (pick one and pin its revision)
vllm serve "$MODEL" \
  --host 10.0.0.20 --port 8000 \
  --max-model-len 65536 --gpu-memory-utilization 0.92 \
  --enable-auto-tool-choice --tool-call-parser qwen3_coder \
  --enable-prefix-caching
```

Agent prompts are long: system prompt and tool definitions alone are 10–20k tokens. Expect roughly **4–8 people working at once** before responses slow noticeably. That is why the frontier tier above matters for a whole team. Give the server the internal name `gpu.internal.paraframes.org` and register it in the gateway as a custom OpenAI-compatible provider (`http://gpu.internal.paraframes.org:8000/v1`). Den refuses private addresses unless you approve the exact origin with `GATEWAY_EGRESS_ALLOWED_ORIGINS` (see `SELF_HOST_SEYALI.md`). Never expose it to laptops directly.

### Gemini Enterprise and Google Workspace sign-in

Short answer: **yes, people can sign in with their Google Workspace accounts, but not by sending their own Google credentials to Gemini from the laptop.** The setup that fits this lockdown:

1. **Sign-in:** people sign in to Den (and so to Seyali Agent and `seyali`) with Google Workspace, limited to the company domains (section 6). Their identity is their Google account; their Seyali token is issued and revoked by Den.
2. **Model access:** the gateway calls Gemini through **Vertex AI** (renamed *Gemini Enterprise Agent Platform* in April 2026) with a Google Cloud **service account** in your project. No Google key or token reaches a laptop.

Why not per-user Google OAuth straight to Vertex:
- **It bypasses the gateway.** You lose per-person usage tracking, model limits and one-click revocation in Den.
- **It needs a broader allowlist.** Google API hosts would have to go on `SEYALI_MODEL_HOSTS`, and every laptop could then reach them.
- **A Gemini Enterprise seat doesn't grant API calls.** Programmatic calls need IAM roles (`roles/aiplatform.user`) and are billed pay-as-you-go to the Cloud project. Ask your Google account team whether your Gemini Enterprise agreement includes Vertex AI usage or credits before counting on it.

Sources:
- [Vertex AI (Wikipedia)](https://en.wikipedia.org/wiki/Vertex_AI)
- [Gemini Enterprise Agent Platform (Wikipedia)](https://en.wikipedia.org/wiki/Gemini_Enterprise_Agent_Platform)
- [Gemini CLI authentication](https://geminicli.com/docs/get-started/authentication/)
- [Integrate Gemini Enterprise agents with Workspace (Google Codelabs)](https://codelabs.developers.google.com/ge-gws-agents)
- [Google Agent Platform in OpenWork's AI Gateway](https://openworklabs.com/docs/ai-gateway/google-agent-platform)

---

## 6. People and tokens

People sign in with an address in one of three domains:

| Domain | For |
|---|---|
| `@paraframes.org` | employees |
| `@intern.paraframes.org` | interns |
| `@guest.paraframes.org` | guests |

Den and the Seyali Admin Console both match domains exactly: listing `paraframes.org` does not admit its subdomains, so list all three wherever this guide says "company domains". In Google Workspace, add `intern.paraframes.org` and `guest.paraframes.org` as secondary domains of the main Workspace (or run them as Workspaces of their own) so those people have Google accounts to sign in with.

Den already does per-person identity, tokens, usage and revocation. Seyali uses it as is; nothing in `ee/` is modified.

### One-time setup in Den (admin)

1. **Google Workspace sign-in.** Set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` on den-api (Google sign-in), and set the organization's **allowed email domains** to `paraframes.org`, `intern.paraframes.org` and `guest.paraframes.org`, so only company accounts can join. For a hard lock, configure Google Workspace as the org's SSO identity provider (OIDC or SAML), with *require SSO* and *restrict domain to SSO*.
2. **AI Gateway → Providers:** add the self-hosted model, OpenAI, Gemini (Vertex AI) and open-weight hosts (section 5). Grant models to people or groups.
3. **AI Gateway → Settings:** turn on **member API keys**. They are off by default and are what `seyali` in a terminal uses.
4. **Engine:** turn on *Run every chat on OpenCode v2* for the organization.

### Desktop users (devs and interns)

They install Seyali Agent and sign in with Google. Den gives the app a per-member gateway credential automatically. Nobody handles a key.

### Terminal users (`seyali`)

1. In Den Web, open **Library → Models** (`/dashboard/library?show=models`) and create a personal Gateway API key. It looks like `ow_gw_…`, is shown once, and expires after 7, 30, 90 (default) or 365 days, or never. A person can hold up to 20 keys.
2. Put it in the shell profile, or a password manager's shell integration:

```bash
export PARAFRAMES_MODEL_BASE_URL=https://ai.internal.paraframes.org/api/v1   # your gateway's public URL + /api/v1
export PARAFRAMES_MODEL_API_KEY=ow_gw_...                           # personal key
```

3. Run `seyali models`. `seyali` asks the gateway which models this person may use (`GET /api/v1/models` with their own key) and lists exactly those. Then `seyali` or `seyali run "…"` works.

The same two values can go in `~/.config/seyali/opencode.json` instead of the environment:

```jsonc
{ "providers": { "paraframes": { "settings": { "baseURL": "https://ai.internal.paraframes.org/api/v1", "apiKey": "{env:PARAFRAMES_MODEL_API_KEY}" } } } }
```

### Revoking and tracking

| To… | Do this in Den |
|---|---|
| Cut off one key | **AI Gateway → API Keys** → revoke. Effective on the next request. |
| Cut off a person entirely | Remove them from the organization. All their keys and desktop credentials stop working. Suspending their Google account also stops new sign-ins. |
| Cut off every terminal key at once | **AI Gateway → Settings** → turn member API keys off |
| See usage | **AI Gateway → People → *person*** (per member and per key). Each person sees their own under **My usage**. |
| Cap spend | Gateway usage-limit policies, per member or group |

A revoked key lists no models in `seyali`, and the gateway refuses its requests.

### Not built yet: one-command terminal sign-in

`seyali auth login https://ai.internal.paraframes.org` will work once a small ParaFrames service (MIT, outside `ee/`) serves `/.well-known/opencode` with a browser sign-in flow that hands back the person's key. The engine already supports this flow and allows only `SEYALI_GATEWAY_ORIGIN` for it. Until then, use the personal key above.

---

## 7. Seyali Admin Console (terminal users)

The Seyali Admin Console (`apps/seyali-admin`, MIT, outside `ee/`) is ParaFrames' own management service for `seyali` in a terminal. It runs on your network and puts **Seyali Guard**, an inference proxy, in front of the model endpoint:

```
seyali (terminal) ──personal console key──▶ Seyali Guard (/v1) ──org key──▶ Den AI Gateway (/api/v1) or the vLLM server
       └──────── policy and coding counts ──▶ console (/seyali/v1)
```

The console's own design notes are in `apps/seyali-admin/README.md`.

### What it controls

| Area | What admins set | Applies to |
|---|---|---|
| Identity | Google Workspace sign-in (OIDC), domain capture, SCIM from Okta or Entra ID, owners, admins, custom roles, groups | console and `seyali` keys |
| Sessions | Sign out everywhere (revokes the person's keys at once), session length, key lifetime, IP allowlist, block personal accounts | console and Guard |
| Agent rules | Shell allow/ask/deny rules, file deny lists, work outside the workspace, the `webfetch` tool, allowed MCP servers, connector domains | `seyali`, through `/seyali/v1/policy` |
| Models | Allowed and denied models, Premium-only models, default model, default and maximum effort | Guard and `seyali` |
| Spend | Day, week or month caps per organization, group, person, or seat tier (Standard, Premium); hard caps refuse, soft caps warn | Guard |
| Inference hooks | A DLP service of your own that allows, blocks or redacts prompts, files and tool calls before they reach a model | Guard |
| Data | Transcript retention (30 days or more), zero data retention, legal holds, audit log (180 days or more), compliance export, SIEM streaming | console |
| Analytics | Usage by person, group, model and day; adoption; coding metrics (lines added and accepted, commits, cost per commit) | console, CSV export |

Coding metrics are counts only. `seyali` never sends file paths, code or commands for them.

### Deploy

To run the console, Den and the model server together on one server, follow `SELF_HOST_SEYALI.md` instead of the steps below.

1. On a server on the private network, with Node 24:

```bash
pnpm --filter @openwork/seyali-admin exec node bin/seyali-admin.ts bootstrap --owner you@paraframes.org
```

```bash
SEYALI_ADMIN_DB=/var/lib/seyali/seyali-admin.db HOST=0.0.0.0 PORT=8787 pnpm --filter @openwork/seyali-admin start
```

2. Put it behind HTTPS, for example `https://seyali-admin.internal.paraframes.org`. Sign in with the admin key `bootstrap` printed (it expires in 7 days).
3. **Model endpoint:** the upstream Guard forwards to, with an organization key. For the Den gateway that is `https://ai.internal.paraframes.org/api/v1` and a gateway API key; for the self-hosted model it is `http://gpu.internal.paraframes.org:8000/v1`. Only owners can change it, and the key never leaves the server.
4. **Security › Single sign-on:** issuer `https://accounts.google.com`, a Google Cloud OAuth client (Web application) with redirect URI `https://seyali-admin.internal.paraframes.org/auth/callback`, and the console's address as **Console URL**. Under **Security › Domains and accounts**, list the three company domains and keep **Only Google Workspace accounts** on, so a personal Google account registered with a company address is refused. Until domains are listed, nobody new can join. Then sign in with Google and stop using the admin key.
5. **Security › SCIM provisioning (optional):** create a SCIM token and give your identity provider the base URL `https://seyali-admin.internal.paraframes.org/scim/v2`. Deactivating a person there suspends them and revokes their keys.
6. **Build `seyali` for it:** the console's host must be on `SEYALI_MODEL_HOSTS` (the default `*.internal.paraframes.org` covers `seyali-admin.internal.paraframes.org`).

### Terminal users

Each person signs in to the console with Google, opens **My CLI keys**, creates a key (`sey_…`), and sets:

```bash
export PARAFRAMES_MODEL_BASE_URL=https://seyali-admin.internal.paraframes.org/v1
export PARAFRAMES_MODEL_API_KEY=sey_...
```

`seyali models` then lists only the models that person may use. `seyali` fetches their agent rules at start, keeps the last copy for offline starts, and reports coding counts every 30 seconds and at exit.

### Desktop users

The desktop app still talks to the Den gateway directly, so Guard's model limits, spend caps, DLP hook and transcripts do not apply to it yet. Use Den's gateway controls (section 6) for desktop users until the app routes through Guard.

---

## 8. Licensing

| Part | License | Cost |
|---|---|---|
| `vendor/opencode` (the `seyali` engine) | MIT | free; keep `vendor/opencode/LICENSE` in what you ship |
| `apps/*`, `packages/*` (desktop app) | MIT | free; keep `LICENSE` |
| `ee/*` (Den, AI Gateway) | OpenWork EE License | free only for development and testing, evaluation (30 days), or production by an organization of **≤ 5 total users** without the Enterprise Features. Changes you make inside `ee/` belong to Different AI under that license. |

ParaFrames is treating this deployment as research and testing. If Seyali Agent becomes the everyday tool for more than five people, that is production use and needs an OpenWork subscription, or Den and the gateway need replacing with your own MIT service. Build ParaFrames-specific enterprise features as a separate service outside `ee/`, so you own them. "OpenWork" and "OpenCode" are trademarks; the Seyali branding above avoids presenting the product as either.

---

## 9. Updating from upstream

```bash
git subtree pull --prefix vendor/opencode https://github.com/anomalyco/opencode.git v2.x.y --squash
```

Then run `make test` and the end-to-end check in section 1. ParaFrames changes in the engine are marked `ParaFrames:` and kept small:
- `core/src/paraframes.ts`, `util/src/paraframes-hosts.ts`
- `core/src/config.ts`, `core/src/config/plugin/policy.ts`, `core/src/config/discovery.ts`
- `util/src/global.ts`
- `cli/script/build.ts`, `cli/src/server-process.ts`, `cli/src/services/updater.ts`, `cli/src/index.ts`
- user-visible strings in `cli/src` and `tui/src`

Bump `constants.json` → `opencodeV2Version` to match the vendored version.
