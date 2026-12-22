import Foundation
import SeyaliCore

/// The Mac side of remote sessions: the sidebar's folders from `ChatModel` and the engine through the running
/// `EngineClient`. Reads the engine anew on every call, so a restarted engine is picked up and a stopped one answers
/// `openwork_unreachable` before anything is sent.
final class MacRunnerEngine: RunnerEngine, @unchecked Sendable {
    private weak var engine: EngineController?
    private weak var chat: ChatModel?
    private let models: @MainActor () -> [ModelOption]

    init(engine: EngineController, chat: ChatModel, models: @escaping @MainActor () -> [ModelOption]) {
        self.engine = engine
        self.chat = chat
        self.models = models
    }

    private func client() async throws -> EngineClient {
        let client = await MainActor.run { engine?.client }
        guard let client = client else { throw RunnerFailure.unreachable }
        return client
    }

    // MARK: The sidebar

    func folders() async -> [RunnerFolder] {
        await MainActor.run {
            guard let chat = chat else { return [] }
            return chat.workspaces.map { RunnerFolder(path: $0, active: $0 == chat.folder) }
        }
    }

    func includeFolder(_ path: String) async -> Bool {
        await MainActor.run { chat?.includeRemoteFolder(path) ?? false }
    }

    func modelOptions() async -> [ModelOption] {
        await MainActor.run { models() }
    }

    func sessionStarted(_ session: RunnerEngineSession) async {
        await MainActor.run { chat?.remoteSessionStarted(directory: session.directory) }
    }

    // MARK: The engine

    func session(id: String) async throws -> RunnerEngineSession {
        try await client().runnerSession(id: id)
    }

    func sessions(directory: String, limit: Int) async throws -> [RunnerEngineSession] {
        try await client().runnerSessions(directory: directory, limit: limit)
    }

    func createSession(directory: String, id: String, title: String, model: EngineModelRef?, metadata: [String: JSONValue]) async throws -> RunnerEngineSession {
        try await client().runnerCreateSession(directory: directory, id: id, title: title, model: model, metadata: metadata)
    }

    func messages(sessionID: String, limit: Int) async throws -> [EngineMessage] {
        try await client().messages(sessionID: sessionID, limit: limit)
    }

    /// The engine's list of running sessions, or the session's own busy time on an engine without that list.
    func isRunning(sessionID: String) async throws -> Bool {
        let client = try await client()
        do {
            return try await client.runnerActiveSessions().contains(sessionID)
        } catch SeyaliError.http(404, _, _) {
            return try await client.runnerSession(id: sessionID).busy
        }
    }

    func switchModel(sessionID: String, model: EngineModelRef) async throws {
        try await client().switchModel(sessionID: sessionID, model: model)
    }

    func prompt(sessionID: String, messageID: String, text: String) async throws {
        try await client().runnerPrompt(sessionID: sessionID, messageID: messageID, text: text)
    }

    func interrupt(sessionID: String) async throws -> Bool {
        try await client().interrupt(sessionID: sessionID)
    }

    func permissions(sessionID: String) async throws -> [PermissionRequest] {
        try await client().permissions(sessionID: sessionID)
    }

    func forms(sessionID: String) async throws -> [JSONValue] {
        try await client().runnerForms(sessionID: sessionID)
    }

    func replyPermission(sessionID: String, requestID: String, decision: PermissionDecision) async throws {
        try await client().reply(sessionID: sessionID, requestID: requestID, decision: decision)
    }

    func replyForm(sessionID: String, formID: String, values: [String: JSONValue]) async throws {
        try await client().runnerReplyForm(sessionID: sessionID, formID: formID, values: values)
    }

    func cancelForm(sessionID: String, formID: String) async throws {
        try await client().runnerCancelForm(sessionID: sessionID, formID: formID)
    }
}
