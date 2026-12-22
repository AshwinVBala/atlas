import AppKit
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Observation
import SeyaliCore

/// Sessions in the chosen folder, the open transcript, the composer and pending permission requests.
@Observable
@MainActor
final class ChatModel {
    private(set) var folder: String?
    private(set) var sessions: [EngineSession] = []
    private(set) var selectedSessionID: String?
    private(set) var transcript: Transcript?
    private(set) var loadingTranscript = false
    /// Every pending request the engine is waiting on, across sessions.
    private(set) var permissions: [PermissionRequest] = []
    private(set) var engineModels: [EngineModel] = []
    var selectedModelID: String?
    var draft: String = ""
    private(set) var sending = false
    var notice: String?

    @ObservationIgnored private let engine: EngineController
    @ObservationIgnored private var modelSource: () -> [ModelOption] = { [] }
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var connectedGeneration = -1
    @ObservationIgnored private var sessionRefresh: Task<Void, Never>?

    init(engine: EngineController) {
        self.engine = engine
    }

    var modelOptions: [ModelOption] { modelSource() }

    var selectedSession: EngineSession? {
        sessions.first(where: { $0.id == selectedSessionID })
    }

    /// The request to show for the open session, oldest first.
    var activePermission: PermissionRequest? {
        guard let id = selectedSessionID else { return nil }
        return permissions.first(where: { $0.sessionID == id })
    }

    var isRunning: Bool { transcript?.running ?? false }

    func attach(models: @escaping () -> [ModelOption]) {
        modelSource = models
        refreshModelChoice()
    }

    func reset() {
        eventTask?.cancel()
        eventTask = nil
        connectedGeneration = -1
        folder = nil
        sessions = []
        selectedSessionID = nil
        transcript = nil
        permissions = []
        engineModels = []
        draft = ""
        notice = nil
    }

    // MARK: Engine connection

    /// Called when the engine (re)starts: reconnect the event stream and reload what is on screen.
    func engineChanged() {
        guard let client = engine.client, engine.generation != connectedGeneration else { return }
        connectedGeneration = engine.generation
        eventTask?.cancel()
        eventTask = Task { [weak self] in await self?.listen(client: client) }
        Task {
            await refreshSessions()
            await refreshModels()
            loadSelected()
        }
    }

    private func listen(client: EngineClient) async {
        while !Task.isCancelled {
            let connection = SSEConnection()
            let configuration = URLSessionConfiguration.ephemeral
            configuration.connectionProxyDictionary = [:]
            do {
                for try await message in connection.messages(for: client.eventsRequest(), configuration: configuration) {
                    if Task.isCancelled { break }
                    guard let event = EngineEvent.decode(message.data) else { continue }
                    handle(event)
                }
            } catch {
                if Task.isCancelled { break }
            }
            connection.cancel()
            if Task.isCancelled { break }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard engine.client?.baseURL == client.baseURL else { break }
            if let id = selectedSessionID { await reloadTranscript(id) }
        }
    }

    private func handle(_ event: EngineEvent) {
        if event.type == "server.connected" { return }
        if var current = transcript {
            if current.apply(event) { transcript = current }
        }
        switch event.type {
        case "permission.asked":
            if let request = event.permission, !permissions.contains(where: { $0.id == request.id }) {
                permissions.append(request)
                if request.sessionID != selectedSessionID { NSApplication.shared.requestUserAttention(.informationalRequest) }
            }
        case "permission.replied":
            if let id = event.data["requestID"]?.stringValue { permissions.removeAll(where: { $0.id == id }) }
        case "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted":
            if let id = event.sessionID { permissions.removeAll(where: { $0.sessionID == id }) }
        default:
            break
        }
        if event.changesSessionList { scheduleSessionRefresh() }
        if event.changesModels { Task { await refreshModels() } }
    }

    private func scheduleSessionRefresh() {
        sessionRefresh?.cancel()
        sessionRefresh = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
            await self?.refreshSessions()
        }
    }

    // MARK: Folder and sessions

    func open(folder: String) {
        AppSettings.remember(folder: folder)
        self.folder = folder
        selectedSessionID = nil
        transcript = nil
        sessions = []
        Task {
            await refreshSessions()
            await refreshModels()
        }
    }

    func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "Work Here"
        panel.message = "Choose the folder Seyali Agent works in. The agent can read and change files in it."
        if panel.runModal() == .OK, let url = panel.url {
            open(folder: url.path)
        }
    }

    func refreshSessions() async {
        guard let client = engine.client, let folder = folder else { return }
        do {
            let listed = try await client.sessions(directory: folder)
            sessions = listed
            if let id = selectedSessionID, !listed.contains(where: { $0.id == id }) {
                if transcript?.sessionID == id && transcript?.messages.isEmpty == false { return }
                selectedSessionID = nil
                transcript = nil
            }
        } catch {
            notice = "Sessions could not be loaded: \(error.localizedDescription)"
        }
    }

    func refreshModels() async {
        guard let client = engine.client else { return }
        let directory = folder ?? FileManager.default.homeDirectoryForCurrentUser.path
        if let models = try? await client.models(directory: directory) {
            engineModels = models
            refreshModelChoice()
        }
    }

    /// Keeps the picker on a model the member may still use.
    func refreshModelChoice() {
        let options = modelOptions
        if let current = selectedModelID, options.contains(where: { $0.id == current }) { return }
        if let last = AppSettings.lastModel, options.contains(where: { $0.id == last }) {
            selectedModelID = last
        } else {
            selectedModelID = ModelCatalog.preferred(options, session: selectedSession?.model)?.id
        }
    }

    func select(_ id: String?) {
        guard id != selectedSessionID else { return }
        selectedSessionID = id
        loadSelected()
    }

    func newSession() {
        selectedSessionID = nil
        transcript = nil
        draft = ""
    }

    func rename(_ session: EngineSession, to title: String) async {
        guard let client = engine.client else { return }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await client.rename(sessionID: session.id, title: trimmed)
            await refreshSessions()
        } catch {
            notice = "The session could not be renamed: \(error.localizedDescription)"
        }
    }

    func delete(_ session: EngineSession) async {
        guard let client = engine.client else { return }
        do {
            try await client.delete(sessionID: session.id)
            if selectedSessionID == session.id { newSession() }
            await refreshSessions()
        } catch {
            notice = "The session could not be deleted: \(error.localizedDescription)"
        }
    }

    private func loadSelected() {
        guard let id = selectedSessionID else {
            transcript = nil
            return
        }
        if let session = selectedSession?.model, let match = ModelCatalog.preferred(modelOptions, session: session), match.engineRef.sameModel(as: session) {
            selectedModelID = match.id
        }
        Task { await reloadTranscript(id) }
    }

    private func reloadTranscript(_ id: String) async {
        guard let client = engine.client else { return }
        loadingTranscript = transcript?.sessionID != id
        defer { loadingTranscript = false }
        do {
            let messages = try await client.messages(sessionID: id)
            let session = try? await client.session(id: id)
            guard selectedSessionID == id else { return }
            transcript = Transcript(sessionID: id, messages: messages, running: session?.isBusy ?? false)
            let pending = (try? await client.permissions(sessionID: id)) ?? []
            permissions.removeAll(where: { $0.sessionID == id })
            permissions.append(contentsOf: pending)
        } catch {
            notice = "The conversation could not be loaded: \(error.localizedDescription)"
        }
    }

    // MARK: Composer

    var canSend: Bool {
        !sending && folder != nil && engine.client != nil && selectedModelID != nil
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func send() async {
        guard canSend, let client = engine.client, let folder = folder,
              let option = modelOptions.first(where: { $0.id == selectedModelID }) else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        sending = true
        defer { sending = false }
        AppSettings.lastModel = option.id
        do {
            var sessionID = selectedSessionID
            if sessionID == nil {
                let title = String(text.split(separator: "\n").first ?? "").prefix(80)
                let created = try await client.createSession(directory: folder, title: String(title), model: option.engineRef)
                sessions.insert(created, at: 0)
                transcript = Transcript(sessionID: created.id)
                sessionID = created.id
                selectedSessionID = created.id
            } else if let current = selectedSession?.model, !current.sameModel(as: option.engineRef), let id = sessionID {
                try await client.switchModel(sessionID: id, model: option.engineRef)
            }
            guard let id = sessionID else { return }
            draft = ""
            try await client.prompt(sessionID: id, text: text)
        } catch {
            notice = "The message was not sent: \(error.localizedDescription)"
        }
    }

    func stop() async {
        guard let client = engine.client, let id = selectedSessionID else { return }
        do {
            try await client.interrupt(sessionID: id)
        } catch {
            notice = "The agent could not be stopped: \(error.localizedDescription)"
        }
    }

    func answer(_ request: PermissionRequest, decision: PermissionDecision) async {
        guard let client = engine.client else { return }
        permissions.removeAll(where: { $0.id == request.id })
        do {
            try await client.reply(sessionID: request.sessionID, requestID: request.id, decision: decision)
        } catch {
            notice = "Your answer was not delivered: \(error.localizedDescription)"
            await reloadTranscript(request.sessionID)
        }
    }
}
