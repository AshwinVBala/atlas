import Foundation

/// Turns the console's commands into engine actions on this Mac, through `RunnerEngine`. Creation and sending are
/// replayable: a session's id is chosen from its command, and a message's id from the console, so the engine never
/// starts a second session or adds a second message when the runner retries after a crash or a lost answer.
public struct RunnerEngineAdapter: RunnerAdapter, Sendable {
    public let engine: any RunnerEngine
    public let folderBook: RunnerFolderBook
    /// The journal partition: marks the sessions this account's runner started.
    public let owner: String
    let clock: @Sendable () -> Int64

    public init(engine: any RunnerEngine, folderBook: RunnerFolderBook, owner: String,
                clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.engine = engine
        self.folderBook = folderBook
        self.owner = owner
        self.clock = clock
    }

    public var replayableCreation: Bool { true }
    public var replayableSend: Bool { true }

    static let messageWindow = 200
    static let tailLimit = 20

    // MARK: Folders and models

    /// The folder a command names: a sidebar folder, else one this Mac reported before that is still on disk (it
    /// joins the sidebar again). Without a folder, the active one.
    func folder(for workspaceId: String?, mayAdd: Bool) async throws -> (id: String, path: String) {
        let folders = await engine.folders()
        folderBook.remember(folders.map(\.path))
        guard let workspaceId = workspaceId else {
            guard let active = folders.first(where: \.active) else {
                throw RunnerFailure("workspace_unavailable", "No folder is open on this Mac. Choose a folder on the phone, or open one on the Mac.")
            }
            guard RunnerEngineAdapter.isFolder(active.path) else { throw missing(active.path) }
            return (RunnerWorkspaceID.make(active.path), active.path)
        }
        if let listed = folders.first(where: { RunnerWorkspaceID.make($0.path) == workspaceId }) {
            guard RunnerEngineAdapter.isFolder(listed.path) else { throw missing(listed.path) }
            return (workspaceId, listed.path)
        }
        guard let remembered = folderBook.path(for: workspaceId) else {
            throw RunnerFailure("workspace_unavailable", "That folder isn't on this Mac.")
        }
        guard mayAdd, RunnerEngineAdapter.isFolder(remembered), await engine.includeFolder(remembered) else { throw missing(remembered) }
        return (workspaceId, remembered)
    }

    private func missing(_ path: String) -> RunnerFailure {
        RunnerFailure("workspace_unavailable", "The folder \(WorkspacePath.displayName(path)) is no longer on this Mac.")
    }

    static func isFolder(_ path: String) -> Bool {
        var isDirectory: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) && isDirectory.boolValue
    }

    /// The console names its models `lpr_seyali/<id>`; the engine runs them as `paraframes/<id>`.
    static func engineModel(_ model: RunnerModel) -> EngineModelRef {
        let provider = model.providerId == ModelCatalog.consoleProviderID ? ModelCatalog.engineProviderID : model.providerId
        return EngineModelRef(providerID: provider, id: model.modelId, variant: model.variant)
    }

    static func consoleModel(_ model: EngineModelRef?) -> RunnerModel? {
        guard let model = model else { return nil }
        let provider = model.providerID == ModelCatalog.engineProviderID ? ModelCatalog.consoleProviderID : model.providerID
        return RunnerModel(providerId: provider, modelId: model.id, variant: model.variant)
    }

    static func inside(_ directory: String?, _ folder: String) -> Bool {
        guard let directory = directory, !directory.isEmpty else { return false }
        let target = WorkspacePath.normalize(directory)
        return target == folder || WorkspacePath.isAncestor(folder, of: target)
    }

    /// Only an explicit refusal proves nothing happened. A connection that was refused never reached the engine.
    static func classify(_ error: Error, notFound: String? = nil) -> Error {
        if error is RunnerFailure || error is CancellationError { return error }
        if case SeyaliError.engineUnavailable = error { return RunnerFailure.unreachable }
        if case SeyaliError.http(let status, let code, let message) = error, [400, 401, 403, 404, 409, 422].contains(status) {
            if status == 404, let notFound = notFound { return RunnerFailure("session_unavailable", notFound) }
            let detail = message.isEmpty ? "The engine refused the request (\(code ?? String(status)))." : message
            return RunnerFailure(status == 409 ? "conflict" : "execution_failed", String(detail.prefix(2000)))
        }
        let urlError = error as? URLError
        if urlError?.code == .cannotConnectToHost || urlError?.code == .cannotFindHost {
            return RunnerFailure.unreachable
        }
        return error
    }

    static let sessionGone = "That session is not on this computer anymore."

    // MARK: Adapter

    public func create(_ command: RunnerCommand) async throws -> RunnerReceipt {
        let folder = try await self.folder(for: command.workspaceId, mayAdd: true)
        let id = RunnerCore.sessionId(forCommand: command.commandId)
        let metadata: [String: JSONValue] = ["seyaliRemoteCommand": .string(command.commandId), "seyaliRemoteOwner": .string(owner)]
        let session: RunnerEngineSession
        do {
            session = try await engine.createSession(directory: folder.path, id: id, title: command.title,
                                                      model: command.model.map(RunnerEngineAdapter.engineModel), metadata: metadata)
        } catch {
            throw RunnerEngineAdapter.classify(error)
        }
        // The same id from another command or account is never taken over.
        guard session.id == id, session.metadata?["seyaliRemoteCommand"]?.stringValue == command.commandId,
              session.metadata?["seyaliRemoteOwner"]?.stringValue == owner, RunnerEngineAdapter.inside(session.directory, folder.path) else {
            throw RunnerFailure("session_conflict", "Another session on this Mac already uses this task's id.")
        }
        await engine.sessionStarted(session)
        return RunnerReceipt(sessionId: id, workspaceId: folder.id)
    }

    public func attach(_ command: RunnerCommand) async throws -> RunnerReceipt {
        guard let sessionId = command.sessionId, let workspaceId = command.workspaceId else {
            throw RunnerFailure("session_unavailable", "That session is not in this folder on this computer.")
        }
        let unavailable = RunnerFailure("session_unavailable", "That session is not in this folder on this computer.")
        guard let listed = await engine.folders().first(where: { RunnerWorkspaceID.make($0.path) == workspaceId }) else { throw unavailable }
        let session: RunnerEngineSession
        do {
            session = try await engine.session(id: sessionId)
        } catch {
            if case SeyaliError.http(404, _, _) = error { throw unavailable }
            throw RunnerEngineAdapter.classify(error)
        }
        guard session.parentID == nil, RunnerEngineAdapter.inside(session.directory, listed.path) else { throw unavailable }
        return RunnerReceipt(sessionId: sessionId, workspaceId: workspaceId)
    }

    public func send(_ receipt: RunnerReceipt, prompt: String, messageId: String, model: RunnerModel?) async throws -> RunnerSendResult {
        do {
            let recent = try await engine.messages(sessionID: receipt.sessionId, limit: 50)
            if recent.contains(where: { if case .user(let id, _, _, _) = $0 { return id == messageId }; return false }) {
                return RunnerSendResult(messageId: messageId, alreadyPresent: true)
            }
            if let model = model {
                let wanted = RunnerEngineAdapter.engineModel(model)
                let session = try await engine.session(id: receipt.sessionId)
                if session.model.map({ $0.sameModel(as: wanted) }) != true {
                    try await engine.switchModel(sessionID: receipt.sessionId, model: wanted)
                }
            }
        } catch {
            throw RunnerEngineAdapter.classify(error, notFound: RunnerEngineAdapter.sessionGone)
        }
        do {
            try await engine.prompt(sessionID: receipt.sessionId, messageID: messageId, text: prompt)
        } catch {
            throw RunnerEngineAdapter.classify(error, notFound: RunnerEngineAdapter.sessionGone)
        }
        return RunnerSendResult(messageId: messageId, alreadyPresent: false)
    }

    /// Everything the session has open, permissions first, with the forms behind its questions.
    func openRequests(_ sessionId: String) async throws -> (items: [RunnerPending], forms: [String: RunnerTranscript.Form]) {
        let permissions = try await engine.permissions(sessionID: sessionId)
        let rows = try await engine.forms(sessionID: sessionId)
        var items = permissions.filter { $0.sessionID == sessionId }.map(RunnerTranscript.pending)
        var forms: [String: RunnerTranscript.Form] = [:]
        for row in rows {
            if let owner = row["sessionID"]?.stringValue, owner != sessionId { continue }
            guard let form = RunnerTranscript.form(row) else { continue }
            forms[form.pending.requestId] = form
            items.append(form.pending)
        }
        return (items, forms)
    }

    private func page(_ receipt: RunnerReceipt, _ input: RunnerReadInput) async throws -> RunnerReadResult {
        let session = try await engine.session(id: receipt.sessionId)
        let messages = try await engine.messages(sessionID: receipt.sessionId, limit: RunnerEngineAdapter.messageWindow)
        let running = try await engine.isRunning(sessionID: receipt.sessionId)
        let open = try? await openRequests(receipt.sessionId)
        let items = open.map { Array($0.items.prefix(RunnerTranscript.pendingItemsLimit)) }
        let pending = running ? items?.first : nil
        let complete = RunnerTranscript.visible(messages).count < RunnerEngineAdapter.messageWindow && messages.count < RunnerEngineAdapter.messageWindow
        return try RunnerTranscript.page(messages: messages, input: input, title: session.title, running: running,
                                         pending: pending, pendingItems: items, completeHistory: complete)
    }

    public func read(_ receipt: RunnerReceipt, _ input: RunnerReadInput) async throws -> RunnerReadResult {
        do {
            return try await page(receipt, input)
        } catch {
            throw RunnerEngineAdapter.classify(error, notFound: RunnerEngineAdapter.sessionGone)
        }
    }

    public func readTail(_ receipt: RunnerReceipt, limit: Int) async throws -> RunnerReadResult {
        try await page(receipt, RunnerReadInput(from: "end", cursor: nil, limit: limit))
    }

    public func stop(_ receipt: RunnerReceipt, messageId: String) async throws -> RunnerStopResult {
        do {
            let recent = try await engine.messages(sessionID: receipt.sessionId, limit: 50)
            let lastUser = recent.last(where: { if case .user = $0 { return true }; return false })?.id
            guard lastUser == messageId else { return RunnerStopResult(stopped: false, reason: "different_turn") }
            let stopped = try await engine.interrupt(sessionID: receipt.sessionId)
            return RunnerStopResult(stopped: stopped, reason: nil)
        } catch {
            throw RunnerEngineAdapter.classify(error, notFound: RunnerEngineAdapter.sessionGone)
        }
    }

    public func observe(_ receipt: RunnerReceipt) async throws -> RunnerObservation {
        let session: RunnerEngineSession
        let messages: [EngineMessage]
        let running: Bool
        do {
            session = try await engine.session(id: receipt.sessionId)
            messages = try await engine.messages(sessionID: receipt.sessionId, limit: RunnerEngineAdapter.messageWindow)
            running = try await engine.isRunning(sessionID: receipt.sessionId)
        } catch SeyaliError.http(404, _, _) {
            return RunnerObservation(progress: RunnerProgress(status: .error, error: RunnerError(code: "session_not_found", message: "The local session is no longer available."),
                                                              observedAt: clock()))
        }
        var pending: RunnerPending?
        if running {
            pending = (try? await openRequests(receipt.sessionId))?.items.first
        }
        let state = RunnerTranscript.state(messages: messages, running: running, waitingFor: pending?.kind)
        let active = state.status == .running || state.status == .waiting
        let progress = RunnerProgress(status: state.status, waitingFor: state.waitingFor, engine: "v2",
                                      model: RunnerEngineAdapter.consoleModel(session.model), finalText: state.finalText,
                                      error: state.error, messageCount: state.messageCount,
                                      latestStep: active ? RunnerTranscript.latestStep(messages) : nil,
                                      pending: state.status == .waiting ? pending : nil, observedAt: clock())
        return RunnerObservation(progress: progress, lastUserMessageId: state.lastUserMessageId, repliedAfterLastUser: state.repliedAfterLastUser)
    }

    /// Replies to one open permission or question, checked against the live request first. Never "always".
    public func answer(_ receipt: RunnerReceipt, _ answer: RunnerAnswer) async throws {
        do {
            let open = try await openRequests(receipt.sessionId)
            let named = open.items.filter { $0.requestId == answer.requestId }
            let wantsPermission: Bool
            if case .permission = answer { wantsPermission = true } else { wantsPermission = false }
            guard let item = named.first(where: { ($0.kind == .permission) == wantsPermission }) else {
                if case .dismiss = answer, !named.isEmpty {
                    throw RunnerFailure("invalid_answer", "A permission can't be dismissed. Allow it once or reject it.")
                }
                throw RunnerFailure("stale_request", "That question or permission is no longer pending. Read the session again.")
            }
            switch answer {
            case .permission(let requestId, let decision):
                guard let choice = PermissionDecision(rawValue: decision), choice != .always else {
                    throw RunnerFailure("invalid_answer", "From another device a request can be allowed once or rejected.")
                }
                try await engine.replyPermission(sessionID: receipt.sessionId, requestID: requestId, decision: choice)
            case .dismiss(let requestId):
                try await engine.cancelForm(sessionID: receipt.sessionId, formID: requestId)
            case .question(let requestId, let answers):
                guard let form = open.forms[requestId], case .question(_, let questions) = item else {
                    throw RunnerFailure("stale_request", "That question is no longer pending.")
                }
                guard form.answerable else { throw RunnerFailure("invalid_answer", "This step can't be answered from here.") }
                if let refusal = RunnerTranscript.answerRefusal(questions, answers) { throw RunnerFailure("invalid_answer", refusal) }
                let values = try RunnerTranscript.formValues(form, answers)
                try await engine.replyForm(sessionID: receipt.sessionId, formID: requestId, values: values)
            }
        } catch {
            throw RunnerEngineAdapter.classify(error, notFound: RunnerEngineAdapter.sessionGone)
        }
    }

    // MARK: What the console shows of this Mac

    /// The Mac's name and folders, each with the models the composer offers. Folders that are not on disk are left out.
    public func inventory(label: String, appVersion: String) async -> RunnerInventory {
        let folders = await engine.folders().filter { RunnerEngineAdapter.isFolder($0.path) }
        folderBook.remember(folders.map(\.path))
        let options = await engine.modelOptions()
        let models = options.prefix(200).compactMap { option -> RunnerInventory.Model? in
            let name = option.name.trimmingCharacters(in: .whitespacesAndNewlines)
            return RunnerInventory.Model(providerId: option.automationRef.providerId, modelId: option.automationRef.modelId,
                                         name: String((name.isEmpty ? option.automationRef.modelId : name).prefix(200)))
        }
        let preferred = options.first(where: \.isDefault).map { RunnerModel(providerId: $0.automationRef.providerId, modelId: $0.automationRef.modelId) }
        let workspaces = folders.prefix(50).map { folder in
            RunnerInventory.Workspace(workspaceId: RunnerWorkspaceID.make(folder.path),
                                      name: String(WorkspacePath.displayName(folder.path).prefix(120)), active: folder.active,
                                      engine: "v2", defaultModel: preferred, models: Array(models))
        }
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return RunnerInventory(computer: .init(label: String((trimmedLabel.isEmpty ? "Mac" : trimmedLabel).prefix(120)), platform: "darwin",
                                               appVersion: String(appVersion.prefix(80))),
                               workspaces: Array(workspaces))
    }

    /// The sessions of every folder, newest first, at most 100: what a phone may attach to while access is `all`.
    public func sessionList() async throws -> [RunnerSessionReport.Session] {
        var listed: [RunnerSessionReport.Session] = []
        for folder in await engine.folders() where RunnerEngineAdapter.isFolder(folder.path) {
            let id = RunnerWorkspaceID.make(folder.path)
            do {
                for session in try await engine.sessions(directory: folder.path, limit: 100) where session.parentID == nil && !session.archived {
                    listed.append(RunnerSessionReport.Session(workspaceId: id, sessionId: session.id,
                                                              title: String((session.title ?? "").prefix(240)), engine: "v2",
                                                              updatedAt: max(0, Int64(session.updated)), working: session.busy))
                }
            } catch {
                if let failure = RunnerEngineAdapter.classify(error) as? RunnerFailure, failure == .unreachable { throw failure }
            }
        }
        var seen = Set<String>()
        return Array(listed.sorted { $0.updatedAt > $1.updatedAt }.filter { seen.insert($0.sessionId).inserted }.prefix(100))
    }
}
