import AppKit
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Observation
import SeyaliCore
import UniformTypeIdentifiers

/// The workspaces (folders) in the sidebar with their sessions, the open transcript, the composer and pending
/// permission requests.
@Observable
@MainActor
final class ChatModel {
    /// Every folder the person added, which ones are expanded, and the active one.
    private(set) var workspaceList = WorkspaceList()
    /// The sessions of each workspace loaded so far, newest first. A workspace that was never expanded has none.
    private(set) var sessionsByWorkspace: [String: [EngineSession]] = [:]
    /// Listed folders that are no longer on disk.
    private(set) var missingWorkspaces: Set<String> = []
    private(set) var selectedSessionID: String?
    private(set) var transcript: Transcript?
    private(set) var loadingTranscript = false
    /// Every pending request the engine is waiting on, across sessions.
    private(set) var permissions: [PermissionRequest] = []
    private(set) var engineModels: [EngineModel] = []
    /// What the `/` and `@` menus offer in the active folder: the engine's commands (run when a message starts with
    /// `/name`), skills, subagents and references, and the app's own actions.
    private(set) var composerCatalog = ComposerCatalog.empty
    /// The composer's model: the person's pick, else the open session's, their last pick, or the organization default.
    private(set) var modelChoice = ModelChoice()
    /// The draft and the files, agents and skills picked into it from the menus.
    private(set) var composer = ComposerDraft()
    /// The `/` or `@` menu while it is open.
    private(set) var menu = ComposerMenu()
    /// Where the composer's caret should go after a menu choice changed the text; `serial` changes each time.
    private(set) var caretRequest = ComposerCaretRequest(position: 0, serial: 0)
    /// Bumped by `/model` to open the model picker.
    private(set) var modelPickerRequest = 0
    /// Images attached to the draft, ready to send.
    private(set) var attachments: [ComposerImage] = []
    /// Images still being read or made smaller.
    private(set) var preparingImages = 0
    /// Why an image was not attached, until the person dismisses it or attaches again.
    var attachmentProblem: String?
    /// True while the composer's text has the keyboard, so ⌘V can attach a copied image.
    var composerFocused = false
    private(set) var sending = false
    var notice: String?
    /// Bumped to put the cursor in the composer, e.g. after a suggestion fills it.
    private(set) var focusRequest = 0
    /// The signed-in person, whose last model pick is remembered.
    @ObservationIgnored var userID: String?
    /// Told when the folder list changes, and when the engine says a session list may have changed, so the phone sees
    /// this Mac's folders and sessions.
    @ObservationIgnored var onWorkspacesChanged: (() -> Void)?
    @ObservationIgnored var onSessionsChanged: (() -> Void)?
    /// Every engine event, for cloud handoff (steps finishing, sessions starting, waiting and going idle).
    @ObservationIgnored var onEngineEvent: ((EngineEvent) -> Void)?
    /// Told when the person deletes a session, so its cloud copy is discarded too.
    @ObservationIgnored var onSessionDeleted: ((EngineSession, String?) -> Void)?
    /// True while a session belongs to the cloud: the Mac must not prompt it.
    @ObservationIgnored var isHeldInCloud: (String) -> Bool = { _ in false }

    @ObservationIgnored private let engine: EngineController
    @ObservationIgnored private var modelSource: () -> [ModelOption] = { [] }
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var connectedGeneration = -1
    @ObservationIgnored private var sessionRefresh: Task<Void, Never>?
    @ObservationIgnored private var pendingRefresh: Set<String> = []
    @ObservationIgnored private var activeObserver: NSObjectProtocol?
    /// The text field's last change, until the caret position that goes with it arrives.
    @ObservationIgnored private var pendingEdit: ComposerEdit?
    @ObservationIgnored private let fileSearch = LatestSearch<[EngineFileEntry]>()
    @ObservationIgnored private var foundFiles: [EngineFileEntry] = []

    /// The app's own `/` actions. An engine command with the same name wins.
    static let composerActions = [ComposerAction(name: "new", description: "Start a new session"),
                                  ComposerAction(name: "model", description: "Choose the model")]

    init(engine: EngineController) {
        self.engine = engine
        activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                                                object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.checkWorkspacesOnDisk() }
        }
    }

    var workspaces: [String] { workspaceList.paths }

    /// The composer's text. The text field writes here; tokens before a change keep place and later ones move with it.
    var draft: String {
        get { composer.text }
        set {
            if let edit = composer.setText(newValue) { pendingEdit = edit }
        }
    }

    /// Names of the engine's commands, run when a message starts with `/name`.
    var commandNames: Set<String> { composerCatalog.commandNames }

    /// The active workspace: the folder the agent works in and new sessions start in.
    var folder: String? { workspaceList.active }

    /// The sessions of the active workspace.
    var sessions: [EngineSession] {
        guard let folder = folder else { return [] }
        return sessionsByWorkspace[folder] ?? []
    }

    var modelOptions: [ModelOption] { modelSource() }

    var selectedModelID: String? { modelChoice.selectedID }

    var selectedModel: ModelOption? {
        guard let id = modelChoice.selectedID else { return nil }
        return modelOptions.first(where: { $0.id == id })
    }

    var selectedSession: EngineSession? {
        guard let id = selectedSessionID else { return nil }
        if let session = sessions.first(where: { $0.id == id }) { return session }
        return sessionsByWorkspace.values.lazy.compactMap { $0.first(where: { $0.id == id }) }.first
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
        sessionRefresh?.cancel()
        pendingRefresh = []
        workspaceList = WorkspaceList()
        sessionsByWorkspace = [:]
        missingWorkspaces = []
        selectedSessionID = nil
        transcript = nil
        permissions = []
        engineModels = []
        composerCatalog = .empty
        modelChoice = ModelChoice()
        clearComposer()
        attachments = []
        attachmentProblem = nil
        notice = nil
        userID = nil
    }

    // MARK: Engine connection

    /// Called when the engine (re)starts: reconnect the event stream and reload what is on screen.
    func engineChanged() {
        guard let client = engine.client, engine.generation != connectedGeneration else { return }
        connectedGeneration = engine.generation
        eventTask?.cancel()
        eventTask = Task { [weak self] in await self?.listen(client: client) }
        Task {
            await refreshAllSessions()
            await refreshModels()
            await refreshCommands()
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
        onEngineEvent?(event)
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
        if event.changesSessionList {
            scheduleSessionRefresh(for: event)
            onSessionsChanged?()
        }
        if event.changesModels { Task { await refreshModels() } }
        if event.changesComposerCatalog, event.directory == nil || event.directory == folder { Task { await refreshCommands() } }
    }

    /// Refreshes the sessions of the workspace the event happened in, a moment later so a burst of events loads once.
    private func scheduleSessionRefresh(for event: EngineEvent) {
        let directory = event.directory ?? event.data["location"]?["directory"]?.stringValue
        if let directory = directory {
            guard let workspace = workspaceList.workspace(containing: directory) else { return }
            pendingRefresh.insert(workspace)
        } else if let id = event.sessionID, let workspace = workspace(ofSession: id) {
            pendingRefresh.insert(workspace)
        } else {
            pendingRefresh.formUnion(workspacesToLoad)
        }
        sessionRefresh?.cancel()
        sessionRefresh = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
            await self?.flushSessionRefresh()
        }
    }

    private func flushSessionRefresh() async {
        let targets = pendingRefresh
        pendingRefresh = []
        for path in workspacesToLoad where targets.contains(path) {
            await refreshSessions(in: path)
        }
    }

    // MARK: Workspaces

    /// Reads the saved workspaces when the person signs in. An active folder that is gone is not used.
    func loadWorkspaces() {
        var list = AppSettings.loadWorkspaces()
        missingWorkspaces = ChatModel.missing(in: list.paths)
        if let active = list.active, missingWorkspaces.contains(active) { list.activate(nil) }
        save(list)
        sessionsByWorkspace = [:]
        selectedSessionID = nil
        transcript = nil
        Task {
            await refreshAllSessions()
            await refreshModels()
        }
    }

    func isExpanded(_ workspace: String) -> Bool { workspaceList.isExpanded(workspace) }

    func isMissing(_ workspace: String) -> Bool { missingWorkspaces.contains(workspace) }

    /// Asks for a folder. A new one joins the end of the list; either way it becomes the active workspace.
    func addWorkspace() {
        guard let url = ChatModel.runFolderPanel(prompt: "Add Folder", directory: nil,
                                                 message: "Choose a folder for Seyali Agent. The agent can read and change files in it.") else { return }
        add(folder: url.path)
    }

    /// Adds `path` to the list if it is new and makes it the active workspace.
    func add(folder path: String) {
        let previous = folder
        var list = workspaceList
        let added = list.add(path)
        save(list)
        missingWorkspaces.remove(added)
        if folder != previous { activeChanged() } else { Task { await refreshSessions(in: added) } }
    }

    /// Makes a listed workspace the one the agent works in. A folder that is gone asks to be located instead.
    func activate(workspace path: String) {
        guard workspaceList.contains(path) else { return }
        if isMissing(path) {
            locate(workspace: path)
            return
        }
        let previous = folder
        let wasExpanded = isExpanded(path)
        var list = workspaceList
        list.activate(path)
        save(list)
        if folder != previous {
            activeChanged()
        } else if !wasExpanded || sessionsByWorkspace[path] == nil {
            Task { await refreshSessions(in: path) }
        }
    }

    func toggleExpanded(workspace path: String) {
        var list = workspaceList
        list.toggleExpanded(path)
        save(list)
        if list.isExpanded(path) && !isMissing(path) { Task { await refreshSessions(in: path) } }
    }

    /// Takes a folder off the sidebar. Its files and its sessions stay; adding it again shows them.
    func removeWorkspace(_ path: String) {
        let previous = folder
        let missing = missingWorkspaces
        var list = workspaceList
        list.remove(path, isAvailable: { !missing.contains($0) })
        save(list)
        sessionsByWorkspace[path] = nil
        missingWorkspaces.remove(path)
        if folder != previous { activeChanged() }
    }

    /// Asks where a folder that is gone moved to, and lists it there.
    func locate(workspace path: String) {
        guard let url = ChatModel.runFolderPanel(prompt: "Use Folder", directory: ChatModel.nearestExistingFolder(of: path),
                                                 message: "\(WorkspacePath.displayName(path)) is no longer at \(path). Choose where it is now.") else { return }
        let previous = folder
        var list = workspaceList
        let located = list.relocate(path, to: url.path)
        save(list)
        sessionsByWorkspace[path] = nil
        missingWorkspaces = ChatModel.missing(in: list.paths)
        if folder != previous { activeChanged() } else if list.isExpanded(located) { Task { await refreshSessions(in: located) } }
    }

    /// Starts a new session in `workspace`, making it the active one.
    func newSession(in workspace: String) {
        activate(workspace: workspace)
        guard folder == workspace else { return }
        newSession()
    }

    /// Opens a session from the sidebar. A session of another workspace makes that workspace active first.
    func open(session id: String, in workspace: String) {
        if workspace != folder {
            activate(workspace: workspace)
            guard folder == workspace else { return }
        }
        select(id)
    }

    func showInFinder(_ workspace: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: workspace, isDirectory: true)])
    }

    /// Marks folders that were moved or deleted since the last look, and loads the ones that came back.
    func checkWorkspacesOnDisk() {
        let missing = ChatModel.missing(in: workspaces)
        guard missing != missingWorkspaces else { return }
        let returned = missingWorkspaces.subtracting(missing)
        missingWorkspaces = missing
        Task {
            for path in workspacesToLoad where returned.contains(path) { await refreshSessions(in: path) }
        }
    }

    /// The open session and the composer belong to the active workspace: start over in the new one.
    private func activeChanged() {
        selectedSessionID = nil
        transcript = nil
        modelChoice.release()
        refreshModelChoice()
        let active = folder
        Task {
            if let active = active { await refreshSessions(in: active) }
            await refreshModels()
            await refreshCommands()
        }
    }

    /// Reads what the `/` and `@` menus offer in the active folder, including what the engine imports from other agents.
    func refreshCommands() async {
        guard let client = engine.client, let directory = folder else {
            composerCatalog = ComposerCatalog(actions: ChatModel.composerActions)
            return
        }
        let catalog = await client.composerCatalog(directory: directory, actions: ChatModel.composerActions)
        guard folder == directory else { return }
        composerCatalog = catalog
        if menu.trigger == .command { refreshMenuRows() }
    }

    private func save(_ list: WorkspaceList) {
        let changed = list.paths != workspaceList.paths || list.active != workspaceList.active
        workspaceList = list
        AppSettings.save(workspaces: list)
        if changed { onWorkspacesChanged?() }
    }

    // MARK: Sessions started from the phone

    /// Lists a folder a phone started a session in, without making it the active one. False when it is not a folder
    /// on disk.
    func includeRemoteFolder(_ path: String) -> Bool {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue else { return false }
        guard !workspaceList.contains(path) else { return true }
        var list = workspaceList
        let previous = list.active
        let added = list.add(path)
        list.activate(previous)
        list.setExpanded(added, true)
        save(list)
        missingWorkspaces.remove(added)
        Task { await refreshSessions(in: added) }
        return true
    }

    /// A phone started a session here: show its folder's sessions so it appears in the sidebar at once.
    func remoteSessionStarted(directory: String?) {
        guard let workspace = workspaceList.workspace(containing: directory) else { return }
        if !workspaceList.isExpanded(workspace) {
            var list = workspaceList
            list.setExpanded(workspace, true)
            save(list)
        }
        Task { await refreshSessions(in: workspace) }
    }

    /// Workspaces whose sessions are on screen: the expanded ones and the active one, while they are on disk.
    private var workspacesToLoad: [String] {
        workspaces.filter { (workspaceList.isExpanded($0) || $0 == folder) && !missingWorkspaces.contains($0) }
    }

    func workspace(ofSession id: String) -> String? {
        workspaces.first { sessionsByWorkspace[$0]?.contains(where: { $0.id == id }) == true }
    }

    private func workspace(of session: EngineSession) -> String? {
        workspace(ofSession: session.id) ?? workspaceList.workspace(containing: session.location?.directory)
    }

    private static func missing(in paths: [String]) -> Set<String> {
        Set(paths.filter { path in
            var isDirectory: ObjCBool = false
            return !FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) || !isDirectory.boolValue
        })
    }

    private static func nearestExistingFolder(of path: String) -> URL? {
        var url = URL(fileURLWithPath: path, isDirectory: true).deletingLastPathComponent()
        while url.path != "/" && !FileManager.default.fileExists(atPath: url.path) {
            url = url.deletingLastPathComponent()
        }
        return url
    }

    private static func runFolderPanel(prompt: String, directory: URL?, message: String) -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = prompt
        panel.message = message
        if let directory = directory { panel.directoryURL = directory }
        guard panel.runModal() == .OK else { return nil }
        return panel.url
    }

    // MARK: Sessions

    func refreshAllSessions() async {
        missingWorkspaces = ChatModel.missing(in: workspaces)
        for path in workspacesToLoad {
            await refreshSessions(in: path)
        }
    }

    func refreshSessions(in workspace: String) async {
        guard let client = engine.client, workspaceList.contains(workspace), !isMissing(workspace) else { return }
        do {
            let listed = try await client.sessions(directory: workspace)
            guard workspaceList.contains(workspace) else { return }
            sessionsByWorkspace[workspace] = listed
            guard workspace == folder, let id = selectedSessionID, !listed.contains(where: { $0.id == id }) else { return }
            if transcript?.sessionID == id && transcript?.messages.isEmpty == false { return }
            selectedSessionID = nil
            transcript = nil
        } catch {
            notice = "Sessions in \(WorkspacePath.displayName(workspace)) could not be loaded: \(error.localizedDescription)"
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

    /// Keeps the picker on a model the member may still use. Runs again whenever the console or the engine changes the
    /// list, so the organization default replaces a model that was only picked because the list arrived first.
    func refreshModelChoice() {
        modelChoice.resolve(modelOptions, saved: AppSettings.lastModel(forUser: userID), session: selectedSession?.model)
    }

    /// The person picked a model in the picker: use it from now on and remember it for them.
    func chooseModel(_ id: String) {
        modelChoice.choose(id)
        AppSettings.setLastModel(id, forUser: userID)
    }

    func select(_ id: String?) {
        guard id != selectedSessionID else { return }
        selectedSessionID = id
        modelChoice.release()
        loadSelected()
    }

    func newSession() {
        selectedSessionID = nil
        transcript = nil
        clearComposer()
        attachments = []
        attachmentProblem = nil
        modelChoice.release()
        refreshModelChoice()
        focusRequest += 1
    }

    /// Fills the composer with a suggestion from the home screen.
    func useSuggestion(_ prompt: String) {
        clearComposer()
        composer.setText(prompt)
        caretRequest = ComposerCaretRequest(position: prompt.utf16.count, serial: caretRequest.serial + 1)
        focusRequest += 1
    }

    func rename(_ session: EngineSession, to title: String) async {
        guard let client = engine.client else { return }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await client.rename(sessionID: session.id, title: trimmed)
            if let workspace = workspace(of: session) { await refreshSessions(in: workspace) }
        } catch {
            notice = "The session could not be renamed: \(error.localizedDescription)"
        }
    }

    func delete(_ session: EngineSession) async {
        guard let client = engine.client else { return }
        do {
            let workspace = workspace(of: session)
            try await client.delete(sessionID: session.id)
            onSessionDeleted?(session, workspace)
            if selectedSessionID == session.id { newSession() }
            if let workspace = workspace { await refreshSessions(in: workspace) }
        } catch {
            notice = "The session could not be deleted: \(error.localizedDescription)"
        }
    }

    /// A session came back from the cloud: list it again and reload it when it is open.
    func reloadReturned(sessionID: String, workspace: String) async {
        await refreshSessions(in: workspace)
        if selectedSessionID == sessionID { await reloadTranscript(sessionID) }
    }

    private func loadSelected() {
        guard let id = selectedSessionID else {
            transcript = nil
            return
        }
        refreshModelChoice()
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

    /// True while the open session runs in the cloud.
    var selectedHeldInCloud: Bool {
        selectedSessionID.map(isHeldInCloud) ?? false
    }

    var canSend: Bool {
        !sending && engine.client != nil && !selectedHeldInCloud && selectedModel != nil && preparingImages == 0 && imageNote == nil
            && (!composer.isBlank || !attachments.isEmpty)
    }

    /// Why the attached images cannot be sent as things stand: the model cannot see them, or they are too large
    /// together. Send stays off until the person removes images or picks another model; images are never dropped.
    var imageNote: String? {
        ImageAttachments.modelNote(selected: selectedModel, options: modelOptions, hasImages: !attachments.isEmpty)
            ?? ImageAttachments.totalNote(attachments.map(\.data.count))
    }

    // MARK: Images

    /// "Attach Images…" in the composer's `+` menu.
    func chooseImages() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = ImageAttachments.fileExtensions.compactMap { UTType(filenameExtension: $0) }
        panel.prompt = "Attach"
        panel.message = "Choose images for the agent to look at."
        guard panel.runModal() == .OK else { return }
        attach(urls: panel.urls)
        focusRequest += 1
    }

    func attach(urls: [URL]) {
        prepare(urls.map { url -> ImageJob in { try ImagePreparation.prepare(fileAt: url) } })
    }

    func attach(data: Data, name: String) {
        prepare([{ try ImagePreparation.prepare(data: data, name: name) }])
    }

    func removeAttachment(_ id: String) {
        attachments.removeAll { $0.id == id }
        attachmentProblem = nil
    }

    /// ⌘V in the composer: attaches copied image files, or a copied picture when there is no text to paste.
    /// Returns false to let the text field paste as usual.
    func pasteImages(from pasteboard: NSPasteboard) -> Bool {
        let urls = (pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? [])
            .filter { ImageAttachments.mime(forExtension: $0.pathExtension) != nil }
        if !urls.isEmpty {
            attach(urls: urls)
            return true
        }
        let types: [(NSPasteboard.PasteboardType, String)] = [(.png, "png"), (NSPasteboard.PasteboardType(UTType.jpeg.identifier), "jpg"),
                                                             (NSPasteboard.PasteboardType(UTType.heic.identifier), "heic"), (.tiff, "tiff")]
        guard let (data, ext) = types.lazy.compactMap({ type, ext in pasteboard.data(forType: type).map { ($0, ext) } }).first,
              ImageAttachments.pastesAsImage(hasImage: true, text: pasteboard.string(forType: .string)) else { return false }
        attach(data: data, name: "Pasted image.\(ext)")
        return true
    }

    /// Files or pictures dropped on the composer. False when none of them is a file or an image.
    func attach(providers: [NSItemProvider]) -> Bool {
        let files = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
        let pictures = providers.filter { !$0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) && $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        guard !files.isEmpty || !pictures.isEmpty else { return false }
        Task {
            var urls: [URL] = []
            for provider in files {
                if let url = await ChatModel.fileURL(from: provider) { urls.append(url) }
            }
            attach(urls: urls)
            for provider in pictures {
                if let data = await ChatModel.imageData(from: provider) { attach(data: data, name: provider.suggestedName ?? "Dropped image") }
            }
        }
        return true
    }

    private nonisolated static func fileURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in continuation.resume(returning: url) }
        }
    }

    private nonisolated static func imageData(from provider: NSItemProvider) async -> Data? {
        await withCheckedContinuation { continuation in
            _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in continuation.resume(returning: data) }
        }
    }

    /// Reads and shrinks images off the main thread, keeping at most `ImageAttachments.maxCount` in the draft.
    typealias ImageJob = @Sendable () throws -> ComposerImage

    private func prepare(_ jobs: [ImageJob]) {
        guard !jobs.isEmpty else { return }
        let admitted = ImageAttachments.admit(existing: attachments.count + preparingImages, adding: jobs.count)
        attachmentProblem = admitted.message
        for job in jobs.prefix(admitted.accepted) {
            preparingImages += 1
            Task {
                let result = await Task.detached(priority: .userInitiated) { Result { try job() } }.value
                preparingImages -= 1
                switch result {
                case .success(let image): attachments.append(image)
                case .failure(let error): attachmentProblem = error.localizedDescription
                }
            }
        }
    }

    /// Sends the draft. Without a folder yet, asks for one first and sends once it is chosen.
    func sendRequestingFolder() async {
        guard canSend else { return }
        if folder == nil {
            addWorkspace()
            guard folder != nil else { return }
        }
        await send()
    }

    func send() async {
        guard canSend, let client = engine.client, let folder = folder,
              let option = modelOptions.first(where: { $0.id == selectedModelID }) else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let written = composer
        let images = attachments
        sending = true
        defer { sending = false }
        do {
            var sessionID = selectedSessionID
            if sessionID == nil {
                let title = String(String(text.split(separator: "\n").first ?? "").prefix(80))
                let created = try await client.createSession(directory: folder, title: title.isEmpty ? nil : title, model: option.engineRef)
                sessionsByWorkspace[folder, default: []].insert(created, at: 0)
                transcript = Transcript(sessionID: created.id)
                sessionID = created.id
                selectedSessionID = created.id
            } else if let current = selectedSession?.model, !current.sameModel(as: option.engineRef), let id = sessionID {
                try await client.switchModel(sessionID: id, model: option.engineRef)
            }
            guard let id = sessionID else { return }
            let directory = selectedSession?.location?.directory ?? folder
            clearComposer()
            attachments = []
            attachmentProblem = nil
            do {
                // A message with images goes as a message even when it starts with a command's name.
                switch written.submission(known: images.isEmpty ? commandNames : [], directory: directory) {
                case .command(let name, let arguments):
                    try await client.runCommand(sessionID: id, name: name, arguments: arguments)
                case .prompt(var prompt):
                    prompt.files.insert(contentsOf: images.map(\.promptFile), at: 0)
                    try await client.prompt(sessionID: id, prompt)
                }
            } catch {
                if composer.text.isEmpty { composer = written }
                if attachments.isEmpty { attachments = images }
                throw error
            }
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

/// Where to put the composer's caret after the app changed its text; a new `serial` asks again for the same place.
struct ComposerCaretRequest: Equatable {
    var position: Int
    var serial: Int
}

// MARK: The `/` and `@` menus

extension ChatModel {
    /// The folder the menus search and the files are attached from: the open session's, else the active workspace.
    var composerDirectory: String? {
        selectedSession?.location?.directory ?? folder
    }

    /// The menus work against the engine the session runs on; a session held in the cloud takes no messages here.
    var menusAvailable: Bool {
        engine.client != nil && !selectedHeldInCloud
    }

    /// The command the draft starts with, to show what it does while the person types its arguments.
    var draftCommand: EngineCommandInfo? {
        guard !menu.isOpen else { return nil }
        return composerCatalog.command(startingDraft: composer)
    }

    /// The text field's caret moved, or its text changed. `text` is the field's own text, so a caret reported before
    /// the field passed its new text on is ignored and the menu follows text and caret together.
    func composerCaretMoved(to caret: Int, text: String) {
        guard text == composer.text else { return }
        let edit = pendingEdit
        pendingEdit = nil
        guard menusAvailable else {
            if menu.isOpen { closeMenu() }
            return
        }
        if menu.update(draft: composer, caret: caret, edit: edit) {
            refreshMenuRows()
        } else if !menu.isOpen {
            fileSearch.cancel()
            foundFiles = []
        }
    }

    /// Up and Down in the open menu.
    func moveMenuHighlight(_ delta: Int) {
        menu.move(delta)
    }

    /// The pointer is over a row.
    func highlightMenuRow(_ id: String) {
        menu.highlight(id)
    }

    /// Return or Tab: takes the highlighted row, or closes the menu when nothing matches.
    func acceptMenuSelection() {
        guard let row = menu.selection else {
            closeMenu()
            return
        }
        choose(row)
    }

    func closeMenu() {
        menu.close()
        fileSearch.cancel()
        foundFiles = []
    }

    /// Puts a row in the draft: a command's name, or a token for a file, folder, agent, reference or skill. An app
    /// action runs instead.
    func choose(_ suggestion: ComposerSuggestion) {
        var draft = composer
        let choice = menu.choose(suggestion, in: &draft)
        composer = draft
        pendingEdit = nil
        fileSearch.cancel()
        foundFiles = []
        caretRequest = ComposerCaretRequest(position: choice.caret, serial: caretRequest.serial + 1)
        switch choice.action {
        case "new":
            newSession()
        case "model":
            modelPickerRequest += 1
        default:
            focusRequest += 1
        }
    }

    /// The range Backspace or Delete should remove so a token goes as a whole, or nil to delete as usual.
    func composerDeletionRange(selection: Range<Int>, forward: Bool) -> Range<Int>? {
        composer.deletionRange(selection: selection, forward: forward)
    }

    func clearComposer() {
        composer.clear()
        pendingEdit = nil
        closeMenu()
    }

    /// Builds the open menu's rows. Commands and skills come from the catalog at once; files are searched in the
    /// engine 100 ms after the last keystroke, keeping the previous answer (filtered to the new query) meanwhile.
    private func refreshMenuRows() {
        switch menu.trigger {
        case nil:
            fileSearch.cancel()
        case .command:
            menu.show(ComposerSuggestions.commands(query: menu.query, catalog: composerCatalog, model: selectedModel?.engineRef), searching: false)
        case .mention:
            let query = menu.query
            let catalog = composerCatalog
            guard let client = engine.client, let directory = composerDirectory else {
                menu.show(ComposerSuggestions.mentions(query: query, catalog: catalog, files: []), searching: false)
                return
            }
            menu.show(ComposerSuggestions.mentions(query: query, catalog: catalog, files: foundFiles), searching: true)
            fileSearch.run({ try await client.findFiles(directory: directory, query: query) }, deliver: { [weak self] result in
                guard let self = self, self.menu.trigger == .mention, self.menu.query == query else { return }
                if case .success(let files) = result { self.foundFiles = files }
                self.menu.show(ComposerSuggestions.mentions(query: query, catalog: self.composerCatalog, files: self.foundFiles), searching: false)
            })
        }
    }
}
