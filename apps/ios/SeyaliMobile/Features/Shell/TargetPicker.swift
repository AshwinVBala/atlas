import SeyaliCore
import SwiftUI

/// The header's picker for a new session: the computer (Mac, PC or the Cloud), its folder, and the model with whether
/// its provider keeps requests. Computers that can't take a task stay listed, marked with why (DESIGN P4).
struct NewSessionPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let draft = model.newSession
        NavigationStack {
            List {
                Section("Computer") {
                    ForEach(model.state.computers) { computer in
                        ComputerChoiceRow(computer: computer, selected: computer.computerId == draft.computerId) {
                            draft.choose(computerId: computer.computerId)
                        }
                    }
                    if model.state.computers.isEmpty {
                        Text("No computers yet")
                            .font(Typography.body)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                if draft.computerId != nil {
                    Section("Folder") {
                        if draft.loadingDetail && draft.detail == nil {
                            ProgressView()
                        } else if let detail = draft.detail, !detail.workspaces.isEmpty {
                            ForEach(detail.workspaces) { folder in
                                ChoiceRow(title: folder.name, icon: "folder", selected: folder.workspaceId == draft.selectedFolder?.workspaceId) {
                                    draft.choose(folderId: folder.workspaceId, organization: model.defaultModel)
                                }
                            }
                        } else {
                            Text("The computer's active folder")
                                .font(Typography.body)
                                .foregroundStyle(Theme.mutedForeground)
                        }
                    }
                }
                if let folder = draft.selectedFolder, !folder.models.isEmpty {
                    Section("Model") {
                        ForEach(folder.models) { option in
                            ModelChoiceRow(name: option.name, retention: retention(option), selected: option.id == draft.selectedModel?.id) {
                                draft.choose(modelId: option.id)
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func retention(_ option: ControllerInventoryModel) -> ModelRetention? {
        ModelCatalog.retention(console: model.consoleModels, providerID: option.providerId, modelID: option.modelId)
    }
}

/// The header's picker for an open session: the computer it runs on, which a session keeps, and the model for the
/// person's next message.
struct SessionPicker: View {
    let current: ControllerSession
    let session: SessionModel
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Computer") {
                    if let computer = model.state.computer(current.computerId) {
                        ComputerChoiceRow(computer: computer, selected: true, locked: true) {}
                    }
                    if let folder = current.workspaceName {
                        ChoiceRow(title: folder, icon: "folder", selected: true, locked: true) {}
                    }
                }
                Section {
                    if session.folderModels.isEmpty {
                        if session.loadingModels {
                            ProgressView()
                        } else {
                            Text("The session's model")
                                .font(Typography.body)
                                .foregroundStyle(Theme.mutedForeground)
                        }
                    } else {
                        ChoiceRow(title: "Keep the session's model", icon: nil, selected: session.nextModel == nil) {
                            session.choose(nextModel: nil)
                        }
                        ForEach(session.folderModels) { option in
                            ModelChoiceRow(name: option.name, retention: retention(option), selected: option.id == session.nextModel?.id) {
                                session.choose(nextModel: option)
                            }
                        }
                    }
                } header: {
                    Text("Model for your next message")
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(current.displayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await session.loadModels(computerId: current.computerId, workspaceId: current.workspaceId)
            }
        }
    }

    private func retention(_ option: ControllerInventoryModel) -> ModelRetention? {
        ModelCatalog.retention(console: model.consoleModels, providerID: option.providerId, modelID: option.modelId)
    }
}

/// A computer: its platform, name and whether it can take a task now. One that can't says why, with a lock.
struct ComputerChoiceRow: View {
    let computer: ControllerComputer
    let selected: Bool
    var locked = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.md) {
                PlatformIcon(platform: computer.platformKind)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: computer.label)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(1)
                    if let state = ComputerChoiceRow.state(computer, locked: locked) {
                        Text(state)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                Spacer(minLength: Theme.Space.sm)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Theme.foreground)
                } else if !computer.takesTasks {
                    Image(systemName: "lock")
                        .foregroundStyle(Theme.mutedForeground)
                }
            }
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(locked || (!computer.takesTasks && !selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// What the row says under the name.
    static func state(_ computer: ControllerComputer, locked: Bool) -> String? {
        if computer.isCloud { return locked ? "Continues while your Mac is away" : "Only continues sessions from your Mac" }
        if !computer.online { return "Offline" }
        if computer.effectiveAccess == "off" { return "Phone access is off on this computer" }
        if locked { return "A session stays on its computer" }
        return computer.effectiveAccess == "created" ? "Sessions you start from this iPhone" : "Online"
    }
}

/// A row with a checkmark when chosen.
struct ChoiceRow: View {
    let title: String
    let icon: String?
    let selected: Bool
    var locked = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.md) {
                if let icon = icon {
                    Image(systemName: icon)
                        .foregroundStyle(Theme.mutedForeground)
                        .frame(width: 22)
                }
                Text(verbatim: title)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(2)
                Spacer(minLength: Theme.Space.sm)
                if selected && !locked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Theme.foreground)
                }
            }
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(locked)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A model with its retention label under the name ("Not kept", "Kept by the provider for up to 30 days").
struct ModelChoiceRow: View {
    let name: String
    let retention: ModelRetention?
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.md) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name)
                        .font(Typography.body)
                        .foregroundStyle(Theme.foreground)
                    if let retention = retention {
                        Text(verbatim: retention.label)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                Spacer(minLength: Theme.Space.sm)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Theme.foreground)
                }
            }
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
