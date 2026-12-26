# Seyali for iPhone

A native SwiftUI companion app for Seyali Agent. It shows the agent sessions running on your computers and lets you
steer them from your phone: follow a transcript live, send a follow-up, stop a turn, allow or deny what the agent
asks for, answer its questions, and start a new session on a computer. Everything goes through the Seyali Admin Console;
the phone never talks to a computer directly.

The wire contract is [`apps/seyali-admin/docs/remote-sessions.md`](../seyali-admin/docs/remote-sessions.md) ("Phone
API"). The networking, models and update rules live in SeyaliCore (`apps/macos/SeyaliCore/Sources/SeyaliCore/Remote/Controller*.swift`),
shared with the Mac app and tested on Linux.

| Item | Value |
|---|---|
| Bundle ID | `org.paraframes.seyali-agent.ios` |
| Display name | Seyali |
| Minimum iOS | 17.0, iPhone only |
| Language | Swift 5 mode, no third-party dependencies |
| Sign-in callback scheme | `seyali-mobile` |

## Requirements

- Xcode 16 on an Apple silicon Mac.
- An Apple Developer team that can sign apps with the Push Notifications capability.
- The company Tailscale network on the iPhone. The console is only reachable inside it; without Tailscale the app
  shows "The console can't be reached".
- A computer running Seyali Agent (the Mac app or the desktop app) signed in with the same account, with phone access
  turned on in its settings. The organization's ceiling for phone access is in the console under Security › Mobile app.

## Build and run on a device

1. Open `apps/Seyali.xcworkspace` and choose the SeyaliMobile scheme. The workspace holds both apps and the shared
   `SeyaliCore` package, which Xcode can open in only one window at a time.
2. Select the `SeyaliMobile` target, then Signing & Capabilities. Pick your team. Signing is automatic; the project
   ships with `DEVELOPMENT_TEAM` empty on purpose.
3. Make sure the Push Notifications capability is listed. The entitlements file (`Support/SeyaliMobile.entitlements`)
   already has `aps-environment` set to `development`; Xcode registers the capability for the App ID.
4. Choose your iPhone as the run destination and run the `SeyaliMobile` scheme.
5. On the phone, connect Tailscale, open Seyali, check the console address and tap Sign in. Sign-in finishes in a
   browser sheet and comes back through `seyali-mobile://den-auth`. If the browser cannot hand the code back, tap
   "Have a sign-in code?" and paste the code the console's page shows.

The Simulator runs the app but cannot receive push notifications from APNs, and only reaches the console when the Mac
is on Tailscale.

The app icon is filled at build time by the "Fill App Icon" build phase (`Scripts/app-icon.sh`) from
`branding/paraframes-logo.png` at the repository root, a 1024x1024 PNG that is kept out of git. Without it the build
uses `Support/placeholder-icon.png` and prints a warning. The script removes transparency from the app icon, because
the App Store refuses icons with an alpha channel, so give it a logo with an opaque background. The generated PNGs are
ignored by git.

If the project needs regenerating, `project.yml` describes the same project for XcodeGen:
`brew install xcodegen && cd apps/ios && xcodegen generate`.

## Signing in and the console address

The phone signs in as the member, through the console's desktop sign-in:
`/desktop/sign-in?desktopScheme=seyali-mobile` opens in `ASWebAuthenticationSession`, the console redirects to
`seyali-mobile://den-auth?grant=...&denBaseUrl=...`, and the app exchanges the grant for its own personal key with
`POST /api/den/v1/auth/desktop-handoff/exchange`. A link whose `denBaseUrl` is another console is refused. The key is
kept in the iOS Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, so it never leaves the phone.

Sign out in Settings removes this iPhone's push registration and revokes the key (`POST /api/den/api/auth/sign-out`).
Sessions keep running on the computers.

A new install signs in at `https://seyali.canoe-ai.com`, like the Mac and Windows apps, and keeps the console that
issued its key: ParaFrames staff are sent on to the internal console by their work address, so the phone ends on the
same console as their computers. "Sign in to a different server" offers the same choices as on the Mac. An install
from before 2026-12 keeps the console it was signed in to, or the address it saved. Managed app configuration can pin
the console with the key `ConsoleURL` (a string) under `com.apple.configuration.managed`; a pinned console cannot be
changed in the app. The app mentions Tailscale only when it uses the internal console.

## Live updates

- The sessions drawer loads `GET /v1/sessions`, then keeps one event stream open (`GET /v1/remote-sessions/stream`).
  `snapshot` replaces the list, `computer` and `session` replace one row, and a failed `command` marks a starting task
  as failed. Pull to refresh loads the list again.
- An open session reads the console's cached tail (`GET /v1/remote-sessions/tail/{sessionRef}`) to draw at once, asks
  the computer for the newest page (`POST /v1/remote-sessions/read`), then follows a stream filtered to that session,
  whose `session` events carry the transcript tail as the computer reports it.
- A stream that ends or fails reconnects after 1, 2, 4, 8, 16, then 30 seconds; the wait starts over once a
  connection delivered an event. A stream with no byte for 60 seconds counts as dead (the console sends a keepalive
  every 25 seconds). A `401` stops for good and returns to the sign-in screen.
- Streams run only while the app is in the foreground. Going to the background closes them; coming back reconnects
  and reloads the list.

## Sessions in the cloud

When a Mac goes away (or Seyali Agent quits) while a session works, the console continues the session in the cloud
([cloud handoff](../seyali-admin/docs/cloud-handoff.md)) and lists it under a computer named "Cloud", with
`kind: "cloud"` and a cloud icon. The phone follows it, sends to it, stops it and answers its approvals as on a Mac.
The new-session picker lists the Cloud locked, since the console only continues sessions there
(`cloud_continues_only`), and the drawer says it continues the Mac's sessions while the Mac is away.

## Push notifications

The console sends a notification when a session the phone started or attached needs an approval, asks a question,
finishes or fails. The payload has no task content: a fixed alert ("A session needs your approval"), `thread-id` set
to the session's `sessionRef`, and `{sessionRef, computerId, kind}`. Tapping one opens that session and loads it from
the console. The app badge is the number of sessions waiting on you (approvals and questions).

### Console setup

In the console, Security › Mobile app, an admin enters the Apple Team ID, the Key ID and the `.p8` APNs
authentication key (Apple Developer, Certificates, Identifiers & Profiles, Keys, with Apple Push Notifications
service enabled; one key works for both environments), the bundle ID `org.paraframes.seyali-agent.ios`, and the
default environment. Send test checks the setup.

### Which APNs environment the phone registers with

A device token belongs to one APNs environment, and the console must send to the matching one. The app registers
its token with `POST /v1/push/devices` and an explicit `environment`:

- The build setting `SEYALI_APNS_ENVIRONMENT` is `sandbox` for Debug and `production` for Release. It reaches the app
  as the `SeyaliAPNsEnvironment` Info.plist key.
- A build signed with a development provisioning profile always gets sandbox tokens, even a Release build run from
  Xcode. So when the app has an `embedded.mobileprovision`, its `aps-environment` entitlement decides: `development`
  means sandbox, `production` means production.
- App Store and TestFlight builds have no embedded profile and use the build setting: production.

The entitlements file says `development`; exporting for App Store Connect or TestFlight signs the app with
`production`. The token is registered again on every launch and every return to the foreground, so the console
always has the current one.

### Muting this iPhone

Settings › Notifications on this iPhone mutes the device on the console (`PATCH /v1/push/devices/{id}` with
`enabled: false`) without removing it. If iOS has notifications turned off for the app, Settings says so and links
to iOS Settings.

## TestFlight

1. Set the team, then raise `CURRENT_PROJECT_VERSION` (and `MARKETING_VERSION` for a new version).
2. Product › Archive with the `SeyaliMobile` scheme (Release).
3. In the Organizer, Distribute App, App Store Connect. Xcode signs with a distribution profile and
   `aps-environment` set to `production`.
4. In App Store Connect, add testers. `ITSAppUsesNonExemptEncryption` is `false` (the app only uses HTTPS), so no
   export compliance question is asked.
5. Make sure the console's Security › Mobile app has the bundle ID above. TestFlight builds register production
   tokens.

## The chat

The app is one chat screen with a sessions drawer, in the style of a modern AI chat app. What the phone can do is
what the phone API allows: text, a model, answers and stop.

- **Navigation bar.** The history button opens the drawer, the title is the session's name with a chevron that opens
  the computer and model picker, and the trailing button starts a new session. In a session the computer is shown
  locked (a session stays on its computer) and the model applies to the next message: the follow-up carries it as
  `model` and the computer switches the session to it. Models show whether their provider keeps requests.
- **Drawer.** Computers with their folders (a folder starts a new session there), Automations from the console,
  the open session's Journal (the entries its agent wrote with the `journal` tool), Recents with a status dot each,
  and Settings at the foot. It slides in from the leading edge and pushes the thread aside.
- **Thread.** The person's messages are trailing bubbles; the agent's replies are full-width Markdown with tables and
  code. Tool steps name what they do in plain words and fold into "Worked for 7m 45s · 2 steps". Approvals and
  questions sit inline at the end of the thread, right above the composer. Errors are inline rows with "Try again".
  The thread follows new content only while it is at the bottom; otherwise a button jumps there.
- **Composer.** Pinned under the thread in every state, with one round button: send, or stop while the agent works.
- **New session.** A greeting with the person's first name and four suggestions; "Write a security report" only
  with cyber access (`capabilities.cyber` of `GET /v1/me`).
- **Accessibility.** VoiceOver hears "Working" once, the finished reply once, and errors as alerts. Haptics mark a
  send, a finished session and a request for approval.

The rules behind the thread are in SeyaliCore and tested on Linux (`Sources/SeyaliCore/Chat`): Markdown blocks and
tables, tool steps in plain words, the scroll anchor, what is announced, and the new-session suggestions. The
canvas previews in `Features/Shell/ChatPreviews.swift` show each state without a console.

## Code

| Path | What it is |
|---|---|
| `SeyaliMobile/App` | App entry, app delegate (APNs token, notification taps), `AppModel` (sign-in, list, live stream, what the thread shows) |
| `SeyaliMobile/Features/SignIn` | The sign-in screen |
| `SeyaliMobile/Features/Shell` | The chat shell with the drawer, the navigation bar, the computer and model picker, and the canvas previews |
| `SeyaliMobile/Features/Drawer` | The sessions drawer, Automations and the session's Journal |
| `SeyaliMobile/Features/NewSession` | The new-session screen and the session it starts |
| `SeyaliMobile/Features/Session` | A session's thread, approval and question cards, errors, attach |
| `SeyaliMobile/Features/Chat` | Transcript rendering: bubbles, steps folded into "Worked for", Markdown, the scroll anchor |
| `SeyaliMobile/Features/Composer` | The composer card and its send or stop button |
| `SeyaliMobile/Features/Settings` | Account, console, notifications, sign-out |
| `SeyaliMobile/Design` | The Mac app's design tokens and components for iPhone, light and dark |
| `SeyaliMobile/Services` | Keychain, preferences and managed configuration, push, VoiceOver announcements |
| `Scripts/record-fixtures.mts` | Records the SeyaliCore test fixtures (`controller-*`) from the real console |
| `Scripts/live-console.mts` | Serves a real console on `127.0.0.1` with a simulated computer, for the live test |

To check the shared code: `cd apps/macos/SeyaliCore && swift test`. To record the fixtures again after the console
changes: `node apps/ios/Scripts/record-fixtures.mts` with Node 24, from the repository root.

The live test drives the phone's client against a real console over HTTP: listing, the event streams, starting a
task, approving, reading, sending, stopping, attaching, push devices and sign-out. Start
`node apps/ios/Scripts/live-console.mts`, export the two variables it prints, then run
`swift test --filter ControllerLiveConsoleTests` in `apps/macos/SeyaliCore`. Without the variables the test is
skipped.

## Not implemented

- Moving a session to the cloud when the computer sleeps, and back. Sessions run only on the member's computers.
- Renaming or archiving sessions. The console has no route for them.
- Allowing a permission "always". The protocol refuses it from a phone.
- Photos, commands (`/`) and file mentions (`@`) in the composer, and retrying a reply. The phone API's `send` and
  `create` carry text and a model only, and there is no route to list commands, search files or re-run a turn, so
  the composer has no attach menu and a reply has copy without retry.
- iPad and Mac Catalyst layouts. The app is iPhone only.
- Notification actions (Allow from the notification). A content-free notification has nothing to show, so the app
  opens the session instead.
- Widgets, Live Activities and background refresh.
