import SeyaliCore
import SwiftUI

/// What the person's iPhone may reach on this Mac and whether the Mac is connected: two compact rows (S2), the
/// organization's limit shown as a lock in neutral ink (C5).
struct RemoteAccessCard: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("iPhone")
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                SettingsRow(title: "iPhone access", detail: RemoteAccessText.explanation(model.remote.shownChoice)) {
                    RemoteAccessPicker()
                }
                if let limit = RemoteAccessText.limit(model.remote.status.ceiling) {
                    Hairline(color: Theme.hairline)
                    SettingsRow(title: "Set by your organization", detail: limit) {
                        Image(systemName: "lock")
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                Hairline(color: Theme.hairline)
                RemoteConnectionRow()
            }
        }
    }
}

/// Off, sessions started on the iPhone, or all sessions. Choices the organization does not allow are disabled.
struct RemoteAccessPicker: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Picker("iPhone access", selection: selection) {
            ForEach(RunnerAccess.allCases, id: \.self) { access in
                Text(RemoteAccessText.name(access))
                    .tag(access)
                    .disabled(!allowed(access))
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .fixedSize()
    }

    private var selection: Binding<RunnerAccess> {
        Binding(get: { model.remote.shownChoice }, set: { model.remote.choose($0) })
    }

    private func allowed(_ access: RunnerAccess) -> Bool {
        guard let ceiling = model.remote.status.ceiling else { return true }
        return access.narrowed(to: ceiling) == access
    }
}

/// Whether the Mac is connected to the console, and when it last was.
struct RemoteConnectionRow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        SettingsRow(title: "Connection", detail: RemoteAccessText.connection(model.remote.status, lastConnected: model.remote.lastConnectedAt)) {
            if case .offline = model.remote.status.connection {
                Button("Try again") { model.remote.reconnect() }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
            }
        }
    }
}

/// The words Settings uses for remote access.
enum RemoteAccessText {
    static func name(_ access: RunnerAccess) -> String {
        switch access {
        case .off: return "Off"
        case .created: return "Sessions started on iPhone"
        case .all: return "All sessions"
        }
    }

    static func explanation(_ access: RunnerAccess) -> String {
        switch access {
        case .off: return "Your iPhone can't start or open sessions on this Mac."
        case .created: return "Your iPhone can start sessions here and follow the ones it started."
        case .all: return "Your iPhone can start sessions here and open the ones you started on this Mac."
        }
    }

    static func limit(_ ceiling: RunnerAccess?) -> String? {
        guard let ceiling = ceiling, ceiling != .all else { return nil }
        return ceiling == .off ? "Your organization has turned iPhone access off." : "Your organization allows only sessions started on iPhone."
    }

    static func connection(_ status: RunnerServiceStatus, lastConnected: Date?) -> String {
        let last = lastConnected.map { "Last connected \(relative($0))." } ?? ""
        switch status.connection {
        case .stopped: return "Connects once the agent is running."
        case .connecting: return "Connecting to the console."
        case .connected: return lastConnected.map { "Connected, checked \(relative($0))." } ?? "Connected."
        case .offline: return ["Can't reach the console. Seyali Agent keeps trying.", last].filter { !$0.isEmpty }.joined(separator: " ")
        case .disconnected: return "Your organization disconnected this Mac. Sign out and sign in again to reconnect it."
        case .signedOut: return "Your sign-in has ended. Sign in again."
        }
    }

    private static func relative(_ date: Date) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
