import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A folder in the Mac's sidebar.
public struct RunnerFolder: Hashable, Sendable {
    public var path: String
    public var active: Bool

    public init(path: String, active: Bool) {
        self.path = path
        self.active = active
    }
}

/// A session as the engine describes it (`Session.Info`), with what the runner checks: its folder, its metadata
/// (which command started it) and whether it runs.
public struct RunnerEngineSession: Decodable, Hashable, Sendable {
    public var id: String
    public var parentID: String?
    public var title: String?
    public var directory: String?
    public var model: EngineModelRef?
    public var metadata: JSONValue?
    /// Epoch milliseconds.
    public var updated: Double
    public var busy: Bool
    public var archived: Bool

    public init(id: String, parentID: String? = nil, title: String?, directory: String?, model: EngineModelRef? = nil,
                metadata: JSONValue? = nil, updated: Double, busy: Bool = false, archived: Bool = false) {
        self.id = id
        self.parentID = parentID
        self.title = title
        self.directory = directory
        self.model = model
        self.metadata = metadata
        self.updated = updated
        self.busy = busy
        self.archived = archived
    }

    private enum Keys: String, CodingKey { case id, parentID, title, model, location, metadata, time }
    private struct Location: Decodable { var directory: String? }
    private struct Time: Decodable {
        var created: Double?
        var updated: Double?
        var busy: Double?
        var idle: Double?
        var archived: Double?
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        id = try container.decode(String.self, forKey: .id)
        parentID = try? container.decodeIfPresent(String.self, forKey: .parentID)
        title = try? container.decodeIfPresent(String.self, forKey: .title)
        model = try? container.decodeIfPresent(EngineModelRef.self, forKey: .model)
        directory = (try? container.decodeIfPresent(Location.self, forKey: .location))?.directory
        metadata = try? container.decodeIfPresent(JSONValue.self, forKey: .metadata)
        let time = try? container.decodeIfPresent(Time.self, forKey: .time)
        updated = time?.updated ?? time?.created ?? 0
        busy = (time?.busy ?? 0) > (time?.idle ?? 0)
        archived = time?.archived != nil
    }
}

/// What the runner needs from this Mac: the sidebar's folders and the engine's sessions. The app implements it with
/// its `EngineClient` and workspace list. A call made while the engine is not running throws
/// `RunnerFailure.unreachable`.
public protocol RunnerEngine: Sendable {
    /// The sidebar's folders, in order.
    func folders() async -> [RunnerFolder]
    /// Adds a folder to the sidebar without making it the active one. False when it is not a folder on disk.
    func includeFolder(_ path: String) async -> Bool
    /// The models the person may use here, as the composer offers them.
    func modelOptions() async -> [ModelOption]
    /// A phone started this session: show it in the sidebar.
    func sessionStarted(_ session: RunnerEngineSession) async

    func session(id: String) async throws -> RunnerEngineSession
    /// Top-level, unarchived sessions in a folder, newest first.
    func sessions(directory: String, limit: Int) async throws -> [RunnerEngineSession]
    /// Creates a session with a caller-chosen id. The same id again returns the existing session unchanged.
    func createSession(directory: String, id: String, title: String, model: EngineModelRef?, metadata: [String: JSONValue]) async throws -> RunnerEngineSession
    /// The newest `limit` messages (at most 200), oldest first.
    func messages(sessionID: String, limit: Int) async throws -> [EngineMessage]
    func isRunning(sessionID: String) async throws -> Bool
    func switchModel(sessionID: String, model: EngineModelRef) async throws
    /// Sends a user message with this id. The same id again never adds a second message.
    func prompt(sessionID: String, messageID: String, text: String) async throws
    func interrupt(sessionID: String) async throws -> Bool
    func permissions(sessionID: String) async throws -> [PermissionRequest]
    /// Pending forms (the agent's questions), as the engine sends them.
    func forms(sessionID: String) async throws -> [JSONValue]
    func replyPermission(sessionID: String, requestID: String, decision: PermissionDecision) async throws
    func replyForm(sessionID: String, formID: String, values: [String: JSONValue]) async throws
    func cancelForm(sessionID: String, formID: String) async throws
}

// MARK: Engine calls the chat does not use

extension EngineClient {
    private static let runnerTransport: any HTTPTransport = URLSessionTransport(session: URLSessionTransport.loopbackSession())

    private func segment(forRunner value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? value
    }

    /// `GET /api/session/:id`, with the session's folder and metadata.
    public func runnerSession(id: String, transport: (any HTTPTransport)? = nil) async throws -> RunnerEngineSession {
        struct Envelope: Decodable { var data: RunnerEngineSession }
        return try await (transport ?? EngineClient.runnerTransport).json(try request("GET", "/api/session/\(segment(forRunner: id))"), as: Envelope.self).data
    }

    /// `GET /api/session?directory=...`: top-level, unarchived sessions in a folder, newest first.
    public func runnerSessions(directory: String, limit: Int, transport: (any HTTPTransport)? = nil) async throws -> [RunnerEngineSession] {
        struct Page: Decodable { var data: [RunnerEngineSession] }
        let query = [URLQueryItem(name: "directory", value: directory), URLQueryItem(name: "order", value: "desc"),
                     URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "archived", value: "false"),
                     URLQueryItem(name: "parentID", value: "null")]
        let page = try await (transport ?? EngineClient.runnerTransport).json(try request("GET", "/api/session", query: query), as: Page.self)
        return page.data.filter { $0.parentID == nil && !$0.archived }
    }

    /// `POST /api/session` with a chosen id and metadata. If a session with this id exists it comes back unchanged.
    public func runnerCreateSession(directory: String, id: String, title: String, model: EngineModelRef?, metadata: [String: JSONValue],
                                    transport: (any HTTPTransport)? = nil) async throws -> RunnerEngineSession {
        struct Body: Encodable {
            var id: String
            var title: String
            var model: EngineModelRef?
            var location: EngineLocation
            var metadata: [String: JSONValue]
        }
        struct Envelope: Decodable { var data: RunnerEngineSession }
        let body = Body(id: id, title: title, model: model, location: EngineLocation(directory: directory), metadata: metadata)
        return try await (transport ?? EngineClient.runnerTransport).json(try request("POST", "/api/session", body: body), as: Envelope.self).data
    }

    /// `GET /api/session/active`: the sessions whose agent runs now.
    public func runnerActiveSessions(transport: (any HTTPTransport)? = nil) async throws -> Set<String> {
        struct Envelope: Decodable { var data: [String: JSONValue] }
        let active = try await (transport ?? EngineClient.runnerTransport).json(try request("GET", "/api/session/active"), as: Envelope.self).data
        return Set(active.keys)
    }

    /// `POST /api/session/:id/prompt` with `{id, text}`: the same id again returns the original message.
    public func runnerPrompt(sessionID: String, messageID: String, text: String, transport: (any HTTPTransport)? = nil) async throws {
        struct Body: Encodable {
            var id: String
            var text: String
        }
        _ = try await (transport ?? EngineClient.runnerTransport).checked(
            try request("POST", "/api/session/\(segment(forRunner: sessionID))/prompt", body: Body(id: messageID, text: text)))
    }

    /// `GET /api/session/:id/form`: the questions the agent waits on.
    public func runnerForms(sessionID: String, transport: (any HTTPTransport)? = nil) async throws -> [JSONValue] {
        let data = try await (transport ?? EngineClient.runnerTransport).checked(try request("GET", "/api/session/\(segment(forRunner: sessionID))/form"))
        let value = try JSONValue.parse(data)
        return value["data"]?.arrayValue ?? value.arrayValue ?? []
    }

    /// `POST /api/session/:id/form/:formID/reply` with `{answer}`.
    public func runnerReplyForm(sessionID: String, formID: String, values: [String: JSONValue], transport: (any HTTPTransport)? = nil) async throws {
        struct Body: Encodable { var answer: [String: JSONValue] }
        let path = "/api/session/\(segment(forRunner: sessionID))/form/\(segment(forRunner: formID))/reply"
        _ = try await (transport ?? EngineClient.runnerTransport).checked(try request("POST", path, body: Body(answer: values)))
    }

    /// `DELETE /api/session/:id/form/:formID`: closes a question unanswered.
    public func runnerCancelForm(sessionID: String, formID: String, transport: (any HTTPTransport)? = nil) async throws {
        let path = "/api/session/\(segment(forRunner: sessionID))/form/\(segment(forRunner: formID))"
        _ = try await (transport ?? EngineClient.runnerTransport).checked(try request("DELETE", path))
    }
}
