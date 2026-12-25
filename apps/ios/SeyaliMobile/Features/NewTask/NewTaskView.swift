import SeyaliCore
import SwiftUI

/// Starts a session on one of the member's computers: computer, folder, model and what to do.
struct NewTaskView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var computerId: String?
    @State private var detail: ControllerComputerDetail?
    @State private var folderId: String?
    @State private var modelId: String?
    @State private var prompt = ""
    @State private var loadingDetail = false
    @State private var starting = false
    @State private var error: String?
    @FocusState private var promptFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                computerSection
                if computerId != nil {
                    folderSection
                    modelSection
                }
                promptSection
                if let error = error {
                    Section {
                        ErrorLine(text: error)
                    }
                }
            }
            .navigationTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if starting {
                        ProgressView()
                    } else {
                        Button("Start") { Task { await start() } }
                            .disabled(!canStart)
                    }
                }
            }
            .task {
                if computerId == nil, let first = model.state.computersTakingTasks.first {
                    computerId = first.computerId
                }
                promptFocused = true
            }
            .task(id: computerId) {
                await loadDetail()
            }
            .onChange(of: folderId) { _, _ in
                guard let folder = selectedFolder, !folder.models.contains(where: { $0.id == modelId }) else { return }
                modelId = NewTaskView.defaultModel(in: folder, organization: model.defaultModel)?.id
            }
        }
    }

    // MARK: Sections

    private var computerSection: some View {
        Section {
            if model.state.computersTakingTasks.isEmpty {
                Text("No computer can take a task now. Open Seyali Agent on your Mac and turn on phone access.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            } else {
                Picker("Computer", selection: $computerId) {
                    ForEach(model.state.computersTakingTasks) { computer in
                        Label(computer.label, systemImage: PlatformIcon.symbol(computer.platformKind))
                            .tag(Optional(computer.computerId))
                    }
                }
            }
        } footer: {
            Text("Only computers that are online and allow phone access are listed.")
        }
    }

    @ViewBuilder
    private var folderSection: some View {
        Section {
            if loadingDetail && detail == nil {
                HStack {
                    Text("Folder")
                    Spacer()
                    ProgressView()
                }
            } else if let detail = detail, !detail.workspaces.isEmpty {
                Picker("Folder", selection: $folderId) {
                    ForEach(detail.workspaces) { folder in
                        Text(folder.name).tag(Optional(folder.workspaceId))
                    }
                }
            } else {
                Text("The computer's active folder")
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }

    @ViewBuilder
    private var modelSection: some View {
        if let folder = selectedFolder, !folder.models.isEmpty {
            Section {
                Picker("Model", selection: $modelId) {
                    ForEach(folder.models) { option in
                        if let retention = retention(of: option) {
                            VStack(alignment: .leading) {
                                Text(option.name)
                                Text(retention.label).font(Typography.small).foregroundStyle(Theme.mutedForeground)
                            }
                            .tag(Optional(option.id))
                        } else {
                            Text(option.name).tag(Optional(option.id))
                        }
                    }
                }
            } footer: {
                if let chosen = folder.models.first(where: { $0.id == modelId }), let retention = retention(of: chosen) {
                    Text(retention.label)
                }
            }
        }
    }

    private func retention(of option: ControllerInventoryModel) -> ModelRetention? {
        ModelCatalog.retention(console: model.consoleModels, providerID: option.providerId, modelID: option.modelId)
    }

    private var promptSection: some View {
        Section {
            TextField("Describe your task...", text: $prompt, axis: .vertical)
                .font(Typography.reading)
                .lineLimit(4...12)
                .focused($promptFocused)
        } header: {
            Text("Task")
        } footer: {
            Text("The agent works in the folder on your computer, with the tools and permissions set there. You approve what it asks for from this iPhone.")
        }
    }

    // MARK: State

    private var selectedFolder: ControllerInventoryFolder? {
        guard let detail = detail else { return nil }
        return detail.workspaces.first(where: { $0.workspaceId == folderId }) ?? detail.defaultFolder
    }

    private var canStart: Bool {
        computerId != nil && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !starting
    }

    private func loadDetail() async {
        guard let computerId = computerId, let client = model.client else { return }
        loadingDetail = true
        defer { loadingDetail = false }
        detail = nil
        do {
            let loaded = try await client.computer(computerId)
            detail = loaded
            let folder = loaded.defaultFolder
            folderId = folder?.workspaceId
            modelId = folder.flatMap { NewTaskView.defaultModel(in: $0, organization: model.defaultModel) }?.id
            error = nil
        } catch {
            self.error = model.handle(error)
        }
    }

    /// The organization's default model when this folder offers it, else the computer's default for the folder.
    static func defaultModel(in folder: ControllerInventoryFolder, organization: ControllerModelRef?) -> ControllerInventoryModel? {
        func find(_ ref: ControllerModelRef?) -> ControllerInventoryModel? {
            guard let ref = ref else { return nil }
            return folder.models.first(where: { $0.providerId == ref.providerId && $0.modelId == ref.modelId })
        }
        return find(organization) ?? find(folder.defaultModel) ?? folder.models.first
    }

    private func start() async {
        guard let computerId = computerId, let client = model.client else { return }
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        starting = true
        defer { starting = false }
        let chosenModel = selectedFolder?.models.first(where: { $0.id == modelId })?.ref
        let task = ControllerNewTask(computerId: computerId, workspaceId: detail == nil ? nil : (folderId ?? selectedFolder?.workspaceId),
                                     prompt: text, model: chosenModel)
        do {
            let command = try await client.create(task, waitMs: 8_000)
            if let failure = command.error, command.isFailed {
                error = failure.message
                return
            }
            let key = command.sessionRef ?? "command:" + command.commandId
            await model.refresh()
            dismiss()
            model.path = [.session(key)]
        } catch {
            self.error = model.handle(error)
        }
    }
}
