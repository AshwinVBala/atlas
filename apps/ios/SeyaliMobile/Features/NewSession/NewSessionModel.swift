import Foundation
import Observation
import SeyaliCore

/// A session the person is about to start: the computer, folder and model from the header's picker, and the first
/// message in the composer. Sending it starts the session on the computer and opens it.
@MainActor
@Observable
final class NewSessionModel {
    private(set) var computerId: String?
    private(set) var detail: ControllerComputerDetail?
    private(set) var folderId: String?
    private(set) var modelId: String?
    var draft = ""
    private(set) var loadingDetail = false
    private(set) var starting = false
    /// Why the session didn't start, or why the computer's folders didn't load. The draft stays.
    private(set) var error: String?
    /// Counts sends, for the send haptic.
    private(set) var sent = 0

    /// The folder the person picked in the drawer, applied once its computer's folders load.
    @ObservationIgnored private var wantedFolder: String?

    func reset() {
        computerId = nil
        detail = nil
        folderId = nil
        modelId = nil
        draft = ""
        error = nil
        wantedFolder = nil
    }

    /// Picks a computer and, from the drawer, one of its folders.
    func choose(computerId: String, workspaceId: String? = nil) {
        wantedFolder = workspaceId
        guard computerId != self.computerId else {
            if let workspaceId = workspaceId, detail?.workspaces.contains(where: { $0.workspaceId == workspaceId }) == true {
                choose(folderId: workspaceId, organization: nil)
            }
            return
        }
        self.computerId = computerId
        detail = nil
        folderId = nil
        modelId = nil
    }

    func choose(folderId: String, organization: ControllerModelRef?) {
        self.folderId = folderId
        guard let folder = selectedFolder, !folder.models.contains(where: { $0.id == modelId }) else { return }
        modelId = NewSessionModel.defaultModel(in: folder, organization: organization)?.id
    }

    func choose(modelId: String) {
        self.modelId = modelId
    }

    /// Keeps the chosen computer while it can take tasks, else picks the first that can.
    func settle(computers: [ControllerComputer]) {
        if let id = computerId, computers.contains(where: { $0.computerId == id }) { return }
        computerId = computers.first?.computerId
        detail = nil
    }

    func loadDetail(app: AppModel) async {
        guard let computerId = computerId, let client = app.client else { return }
        loadingDetail = true
        defer { loadingDetail = false }
        do {
            let loaded = try await client.computer(computerId)
            guard computerId == self.computerId else { return }
            detail = loaded
            let wanted = wantedFolder.flatMap { id in loaded.workspaces.first(where: { $0.workspaceId == id }) }
            let folder = wanted ?? loaded.defaultFolder
            wantedFolder = nil
            folderId = folder?.workspaceId
            modelId = folder.flatMap { NewSessionModel.defaultModel(in: $0, organization: app.defaultModel) }?.id
            error = nil
        } catch {
            self.error = app.handle(error)
        }
    }

    var selectedFolder: ControllerInventoryFolder? {
        guard let detail = detail else { return nil }
        return detail.workspaces.first(where: { $0.workspaceId == folderId }) ?? detail.defaultFolder
    }

    var selectedModel: ControllerInventoryModel? {
        selectedFolder?.models.first(where: { $0.id == modelId })
    }

    var canStart: Bool {
        computerId != nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !starting
    }

    /// Starts the session and opens it. On failure the draft stays and the error shows above the composer.
    func start(app: AppModel) async {
        guard let computerId = computerId, let client = app.client else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !starting else { return }
        starting = true
        error = nil
        sent += 1
        defer { starting = false }
        let task = ControllerNewTask(computerId: computerId, workspaceId: detail == nil ? nil : (folderId ?? selectedFolder?.workspaceId),
                                     prompt: text, model: selectedModel?.ref)
        do {
            let command = try await client.create(task, waitMs: 8_000)
            if let failure = command.error, command.isFailed {
                error = failure.message
                return
            }
            draft = ""
            let key = command.sessionRef ?? "command:" + command.commandId
            await app.refresh()
            app.open(key: key)
        } catch {
            self.error = app.handle(error)
        }
    }

    func dismissError() {
        error = nil
    }

    /// The organization's default model when this folder offers it, else the computer's default for the folder.
    static func defaultModel(in folder: ControllerInventoryFolder, organization: ControllerModelRef?) -> ControllerInventoryModel? {
        func find(_ ref: ControllerModelRef?) -> ControllerInventoryModel? {
            guard let ref = ref else { return nil }
            return folder.models.first(where: { $0.providerId == ref.providerId && $0.modelId == ref.modelId })
        }
        return find(organization) ?? find(folder.defaultModel) ?? folder.models.first
    }
}
