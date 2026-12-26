import SeyaliCore
import SwiftUI

/// The sessions drawer: the person's computers with their folders (a folder starts a new session there),
/// Automations, the open session's Journal, then Recents with a status dot each, and Settings at the foot.
struct SessionsDrawer: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ConnectionRow()
                    DrawerHeading("Computers")
                    if model.state.loaded && model.state.computers.isEmpty {
                        Text("No computers yet. Sign in to Seyali Agent on your Mac with the same account and turn on phone access.")
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, Theme.Space.lg)
                            .padding(.vertical, Theme.Space.sm)
                    } else if !model.state.loaded {
                        DrawerSkeleton()
                    }
                    ForEach(model.state.computers) { computer in
                        DrawerComputer(computer: computer)
                    }
                    DrawerDivider()
                    DrawerRow(icon: "clock.badge.checkmark", title: "Automations") {
                        model.drawerOpen = false
                        model.showingAutomations = true
                    }
                    DrawerRow(icon: "book", title: "Journal", detail: model.openSessionKey == nil ? "Open a session to see its journal" : nil) {
                        model.drawerOpen = false
                        model.showingJournal = true
                    }
                    .disabled(model.openSessionKey == nil)
                    DrawerDivider()
                    DrawerHeading("Recents")
                    if model.state.loaded && model.state.sessions.isEmpty {
                        Text("No sessions yet")
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                            .padding(.horizontal, Theme.Space.lg)
                            .padding(.vertical, Theme.Space.sm)
                    }
                    ForEach(model.state.recents) { session in
                        RecentRow(session: session, dot: model.state.dot(for: session), selected: model.openSessionKey == session.key) {
                            model.open(key: session.key)
                        }
                    }
                }
                .padding(.vertical, Theme.Space.sm)
            }
            .refreshable { await model.refresh() }
            DrawerDivider()
            SettingsFoot()
        }
        .background(Theme.canvas)
    }
}

/// Shown while the live connection is down, with why and when it tries again.
struct ConnectionRow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let line = line {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Image(systemName: "wifi.exclamationmark")
                    .foregroundStyle(Theme.warning)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: line)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                    if model.usesTailscale {
                        Text("The phone reaches the console through the company Tailscale network.")
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, Theme.Space.md)
            .accessibilityElement(children: .combine)
        }
    }

    private var line: String? {
        if model.reconnecting { return "Reconnecting…" }
        if let error = model.refreshError { return error }
        switch model.feed {
        case .retrying(let seconds, _):
            return "Not connected. Trying again in \(Int(seconds))s."
        case .connecting, .live, .signedOut:
            return nil
        }
    }
}

struct DrawerHeading: View {
    let title: String

    init(_ title: String) {
        self.title = title
    }

    var body: some View {
        Text(title)
            .font(Typography.smallMedium)
            .foregroundStyle(Theme.mutedForeground)
            .padding(.horizontal, Theme.Space.lg)
            .padding(.top, Theme.Space.md)
            .padding(.bottom, Theme.Space.xs)
            .accessibilityAddTraits(.isHeader)
    }
}

struct DrawerDivider: View {
    var body: some View {
        Rectangle()
            .fill(Theme.border)
            .frame(height: 1)
            .padding(.vertical, Theme.Space.xs)
            .accessibilityHidden(true)
    }
}

/// A computer and its folders. A folder starts a new session there while the computer takes tasks; otherwise the
/// computer says why it can't, with a lock (DESIGN P4).
struct DrawerComputer: View {
    let computer: ControllerComputer
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Theme.Space.sm) {
                PlatformIcon(platform: computer.platformKind)
                Text(verbatim: computer.label)
                    .font(Typography.bodySemibold)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                Spacer(minLength: Theme.Space.sm)
                if computer.online {
                    StatusDot(color: Theme.success, label: "Online")
                } else {
                    StatusDot(color: Theme.mutedForeground, label: "Offline")
                }
            }
            .padding(.horizontal, Theme.Space.lg)
            .frame(minHeight: Theme.touchTarget)
            .accessibilityElement(children: .combine)
            if let blocked = blocked {
                NoteLine(icon: "lock", text: blocked)
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.leading, 30)
                    .padding(.bottom, Theme.Space.sm)
            }
            ForEach(computer.workspaces) { folder in
                DrawerRow(icon: "folder", title: folder.name, indent: 30) {
                    model.startNewSession(computerId: computer.computerId, workspaceId: folder.workspaceId)
                }
                .disabled(!computer.takesTasks)
                .accessibilityHint(computer.takesTasks ? "Starts a new session in this folder" : "")
            }
        }
    }

    private var blocked: String? {
        if computer.isCloud { return "Continues your Mac's sessions while it's away" }
        switch computer.effectiveAccess {
        case "off": return "Phone access is off. Turn it on in Seyali Agent on the computer."
        case "created": return "Shows only the sessions you start from this iPhone"
        default: return nil
        }
    }
}

/// A drawer row: icon, title, and an optional state under it.
struct DrawerRow: View {
    let icon: String
    let title: String
    var detail: String?
    var indent: CGFloat = 0
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.md) {
                Image(systemName: icon)
                    .font(.system(size: 15))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 22)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: title)
                        .font(Typography.body)
                        .foregroundStyle(isEnabled ? Theme.foreground : Theme.mutedForeground)
                        .lineLimit(1)
                    if let detail = detail {
                        Text(verbatim: detail)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, Theme.Space.lg + indent)
            .padding(.trailing, Theme.Space.lg)
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// A recent session: its status dot (running, waiting for the person, done, failed, or in the cloud), title, where it
/// runs and when it last changed.
struct RecentRow: View {
    let session: ControllerSession
    let dot: ControllerSessionDot
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.md) {
                SessionDotView(dot: dot)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: session.displayTitle)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(2)
                    if let line = detailLine {
                        Text(verbatim: line)
                            .font(Typography.small)
                            .foregroundStyle(session.status == .failed ? Theme.destructiveText : Theme.mutedForeground)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: Theme.Space.sm)
                AgoText(date: session.updated)
            }
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, Theme.Space.sm)
            .frame(minHeight: Theme.touchTarget)
            .background(selected ? Theme.muted : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityValue(dot.label)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// What it waits on, its error, its step, or where it runs.
    private var detailLine: String? {
        if let pending = session.pending { return pending.line }
        if let error = session.error { return error.message }
        if let step = session.latestStep, session.status == .running { return step }
        if session.reach == "attachable" { return "On \(session.computerLabel ?? "the computer")" }
        return [session.computerLabel, session.workspaceName].compactMap { $0 }.joined(separator: ", ")
    }
}

/// A session's state as a dot, or a cloud for a session that continues in the cloud.
struct SessionDotView: View {
    let dot: ControllerSessionDot

    var body: some View {
        Group {
            if dot == .inCloud {
                Image(systemName: "cloud.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.runningDot)
            } else {
                Circle()
                    .fill(color)
                    .frame(width: 8, height: 8)
            }
        }
        .accessibilityHidden(true)
    }

    private var color: Color {
        switch dot {
        case .running: return Theme.runningDot
        case .waiting: return Theme.warningDot
        case .done: return Theme.success
        case .failed: return Theme.destructive
        case .inCloud, .unknown: return Theme.mutedForeground
        }
    }
}

/// The signed-in person and Settings, at the drawer's foot.
struct SettingsFoot: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.drawerOpen = false
            model.showingSettings = true
        } label: {
            HStack(spacing: Theme.Space.md) {
                if let account = model.account {
                    Avatar(name: account.user.name.isEmpty ? account.user.email : account.user.name, size: 30)
                    Text(verbatim: account.user.name.isEmpty ? account.user.email : account.user.name)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(1)
                } else {
                    Text("Settings")
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                }
                Spacer(minLength: 0)
                Image(systemName: "gearshape")
                    .foregroundStyle(Theme.mutedForeground)
            }
            .padding(.horizontal, Theme.Space.lg)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Settings")
    }
}

/// Computer rows while the first list loads.
struct DrawerSkeleton: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            ForEach(0..<2, id: \.self) { _ in
                RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted).frame(width: 170, height: 14)
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.sm)
        .accessibilityHidden(true)
    }
}
