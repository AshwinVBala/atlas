import SeyaliCore
import SwiftUI

/// Cloud handoff for this Mac: the switch, what the organization allows, and the newest checkpoint of each working
/// session. Compact rows (S2); a limit set by the organization shows with a lock in neutral ink (P4, C5).
struct HandoffSettingsCard: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Cloud")
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                HandoffSwitchRow()
                if let lock = lockText {
                    Hairline(color: Theme.hairline)
                    SettingsRow(title: "Set by your organization", detail: lock) {
                        Image(systemName: "lock")
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                if let settings = model.handoff.settings, settings.organization.enabled {
                    Hairline(color: Theme.hairline)
                    SettingsRow(title: "Limits", detail: HandoffText.limits(settings.limits)) { EmptyView() }
                }
                HandoffSessionRows()
            }
        }
        .task { await model.handoff.refreshSettings() }
    }

    private var lockText: String? {
        guard let settings = model.handoff.settings else { return nil }
        if !settings.organization.enabled { return "Your organization turned cloud handoff off." }
        if let reason = settings.cloud.reason, !settings.cloud.available { return reason.message }
        return nil
    }
}

/// "Continue in the cloud when this Mac is away or Seyali Agent quits", stored per Mac on the console.
struct HandoffSwitchRow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        SettingsRow(title: "Continue in the cloud when this Mac is away or Seyali Agent quits", detail: detail) {
            Toggle("Continue in the cloud", isOn: binding)
                .labelsHidden()
                .toggleStyle(.switch)
                .disabled(!allowed || model.handoff.changingSetting)
        }
    }

    private var allowed: Bool {
        model.handoff.settings?.organization.enabled ?? false
    }

    private var binding: Binding<Bool> {
        Binding(get: { model.handoff.settings?.computer.enabled ?? false }, set: { model.handoff.setEnabled($0) })
    }

    private var detail: String {
        if let problem = model.handoff.settingsProblem { return problem }
        if model.handoff.settings == nil { return "Connects once the agent is running." }
        return "After each step, a working session and its folder are copied to your company's console. Copies are deleted when the session comes back, when you turn this off, or after 7 days."
    }
}

/// The newest checkpoint of each working session, or why it could not be saved.
struct HandoffSessionRows: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let ids = model.handoff.working.keys.sorted()
        ForEach(ids, id: \.self) { id in
            Hairline(color: Theme.hairline)
            SettingsRow(title: title(id), detail: detail(id)) { EmptyView() }
        }
    }

    private func title(_ id: String) -> String {
        let folder = model.handoff.working[id].map { WorkspacePath.displayName($0.workspace) } ?? ""
        let session = model.chat.sessionsByWorkspace.values.lazy.compactMap { $0.first(where: { $0.id == id }) }.first
        guard let title = session?.displayTitle else { return folder }
        return "\(title) in \(folder)"
    }

    private func detail(_ id: String) -> String {
        if let problem = model.handoff.problems[id] { return problem }
        guard let saved = model.handoff.saved[id] else { return "Saved after its next step." }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return "Saved \(formatter.localizedString(for: saved.at, relativeTo: Date())), \(HandoffFileSet.formatBytes(saved.bytes))"
    }
}
