import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The engine's v2 HTTP API (`seyali serve`), with HTTP Basic auth as user `opencode` and the launch password.
public struct EngineClient: Sendable {
    public static let username = "opencode"

    public let baseURL: URL
    private let password: String
    let transport: any HTTPTransport

    public init(baseURL: URL, password: String, transport: any HTTPTransport = URLSessionTransport(session: URLSessionTransport.loopbackSession())) {
        self.baseURL = baseURL
        self.password = password
        self.transport = transport
    }

    public var authorization: String {
        "Basic " + Data("\(EngineClient.username):\(password)".utf8).base64EncodedString()
    }

    public func info() async throws -> EngineInfo {
        try await transport.json(try request("GET", "/api/info"), as: EngineInfo.self)
    }

    // MARK: Sessions

    /// Top-level sessions in `directory`, newest first.
    public func sessions(directory: String, limit: Int = 100) async throws -> [EngineSession] {
        struct Page: Decodable { var data: [EngineSession] }
        let query = [URLQueryItem(name: "directory", value: directory), URLQueryItem(name: "order", value: "desc"),
                     URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "archived", value: "false"),
                     URLQueryItem(name: "parentID", value: "null")]
        let page = try await transport.json(try request("GET", "/api/session", query: query), as: Page.self)
        return page.data.filter { $0.parentID == nil }
    }

    public func session(id: String) async throws -> EngineSession {
        struct Envelope: Decodable { var data: EngineSession }
        return try await transport.json(try request("GET", "/api/session/\(segment(id))"), as: Envelope.self).data
    }

    public func createSession(directory: String, title: String? = nil, model: EngineModelRef? = nil) async throws -> EngineSession {
        struct Body: Encodable {
            var title: String?
            var model: EngineModelRef?
            var location: EngineLocation
        }
        struct Envelope: Decodable { var data: EngineSession }
        let body = Body(title: title, model: model, location: EngineLocation(directory: directory))
        return try await transport.json(try request("POST", "/api/session", body: body), as: Envelope.self).data
    }

    public func rename(sessionID: String, title: String) async throws {
        _ = try await transport.checked(try request("PATCH", "/api/session/\(segment(sessionID))", body: ["title": JSONValue.string(title)]))
    }

    public func delete(sessionID: String) async throws {
        _ = try await transport.checked(try request("DELETE", "/api/session/\(segment(sessionID))"))
    }

    /// The newest `limit` messages (at most 200), oldest first.
    public func messages(sessionID: String, limit: Int = 200) async throws -> [EngineMessage] {
        struct Page: Decodable { var data: [EngineMessage] }
        let query = [URLQueryItem(name: "order", value: "desc"), URLQueryItem(name: "limit", value: String(min(max(limit, 1), 200)))]
        let page = try await transport.json(try request("GET", "/api/session/\(segment(sessionID))/message", query: query), as: Page.self)
        return page.data.reversed()
    }

    /// Queues a user message and starts the agent. Returns once it is queued; progress arrives on the event stream.
    /// `files` are inline `data:` URLs (images); the engine re-checks their type and size.
    public func prompt(sessionID: String, text: String, files: [EnginePromptFile] = []) async throws {
        try await prompt(sessionID: sessionID, EnginePrompt(text: text, files: files))
    }

    /// Queues a message with the files, agents and skills its text mentions (`@src/auth.ts`, `@explore`).
    public func prompt(sessionID: String, _ prompt: EnginePrompt) async throws {
        _ = try await transport.checked(try request("POST", "/api/session/\(segment(sessionID))/prompt", body: prompt))
    }

    /// Changes the model from the session's next model call on.
    public func switchModel(sessionID: String, model: EngineModelRef) async throws {
        struct Body: Encodable { var model: EngineModelRef }
        _ = try await transport.checked(try request("POST", "/api/session/\(segment(sessionID))/model", body: Body(model: model)))
    }

    /// Stops the running agent. Returns false when nothing was running.
    @discardableResult
    public func interrupt(sessionID: String) async throws -> Bool {
        struct Answer: Decodable { var interrupted: Bool }
        return try await transport.json(try request("POST", "/api/session/\(segment(sessionID))/interrupt", body: JSONValue.object([:])), as: Answer.self).interrupted
    }

    // MARK: Permissions

    public func permissions(sessionID: String) async throws -> [PermissionRequest] {
        struct Envelope: Decodable { var data: [PermissionRequest] }
        return try await transport.json(try request("GET", "/api/session/\(segment(sessionID))/permission"), as: Envelope.self).data
    }

    public func reply(sessionID: String, requestID: String, decision: PermissionDecision, message: String? = nil) async throws {
        struct Body: Encodable {
            var decision: PermissionDecision
            var message: String?
        }
        let path = "/api/session/\(segment(sessionID))/permission/\(segment(requestID))/reply"
        _ = try await transport.checked(try request("POST", path, body: Body(decision: decision, message: message)))
    }

    // MARK: Models

    /// Chat models the engine can run in `directory`. The engine lists them shortly after it starts, so an empty
    /// answer right after launch is normal; listen for `model.updated`.
    public func models(directory: String) async throws -> [EngineModel] {
        struct Envelope: Decodable { var data: [EngineModel] }
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        return try await transport.json(try request("GET", "/api/model", query: query), as: Envelope.self).data
    }

    // MARK: Setup from other agents

    /// What the engine found in Claude Code, Codex, Cursor and GitHub Copilot files for `directory` and the person.
    public func importedSetup(directory: String) async throws -> ImportedSetupSummary {
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        return try await transport.json(try request("GET", "/api/experimental/config/imported", query: query), as: ImportedSetupSummary.self)
    }

    /// Turns an imported MCP server on or off for the project at `directory`. Returns the server as it now stands;
    /// the organization's policy can still keep it blocked.
    @discardableResult
    public func setImportedServer(directory: String, id: String, enabled: Bool) async throws -> ImportedServer {
        struct Body: Encodable { var enabled: Bool }
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        let body = try jsonBody(Body(enabled: enabled))
        return try await transport.json(try request("PUT", "/api/experimental/config/imported/mcp/\(segment(id))", query: query, body: body), as: ImportedServer.self)
    }

    // MARK: Journal

    /// The project's journal entries, newest first, with its settings. `since` keeps entries written after a time, for
    /// the catch-up of what the agent did while nobody watched; `session` keeps one session's.
    public func journal(directory: String, since: Date? = nil, session: String? = nil, type: AgentJournalType? = nil, limit: Int? = nil) async throws -> AgentJournalList {
        var query = [URLQueryItem(name: "location[directory]", value: directory)]
        if let since = since {
            let format = ISO8601DateFormatter()
            format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            query.append(URLQueryItem(name: "since", value: format.string(from: since)))
        }
        if let session = session { query.append(URLQueryItem(name: "session", value: session)) }
        if let type = type { query.append(URLQueryItem(name: "type", value: type.rawValue)) }
        if let limit = limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await transport.json(try request("GET", "/api/experimental/journal", query: query), as: AgentJournalList.self)
    }

    /// Entries matching every word of `query`, best matches first.
    public func searchJournal(directory: String, query text: String) async throws -> AgentJournalList {
        let query = [URLQueryItem(name: "location[directory]", value: directory), URLQueryItem(name: "query", value: text)]
        return try await transport.json(try request("GET", "/api/experimental/journal/search", query: query), as: AgentJournalList.self)
    }

    /// Edits an entry in place. The engine hides secret values before saving.
    @discardableResult
    public func updateJournalEntry(directory: String, id: String, _ update: AgentJournalUpdate) async throws -> AgentJournalEntry {
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        return try await transport.json(try request("PATCH", "/api/experimental/journal/entry/\(segment(id))", query: query, body: try jsonBody(update)), as: AgentJournalEntry.self)
    }

    public func journalSettings(directory: String) async throws -> AgentJournalSettings {
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        return try await transport.json(try request("GET", "/api/experimental/journal/settings", query: query), as: AgentJournalSettings.self)
    }

    /// Turns the journal on or off for the project, or includes it in git. Nil leaves a setting as it is.
    @discardableResult
    public func setJournalSettings(directory: String, enabled: Bool? = nil, git: Bool? = nil) async throws -> AgentJournalSettings {
        struct Body: Encodable {
            var enabled: Bool?
            var git: Bool?
        }
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        let body = try jsonBody(Body(enabled: enabled, git: git))
        return try await transport.json(try request("PUT", "/api/experimental/journal/settings", query: query, body: body), as: AgentJournalSettings.self)
    }

    // MARK: Commands

    /// Names of the commands the engine offers in `directory`, including ones imported from other agents.
    public func commands(directory: String) async throws -> [String] {
        struct Command: Decodable { var name: String }
        struct Envelope: Decodable { var data: [Command] }
        let query = [URLQueryItem(name: "location[directory]", value: directory)]
        return try await transport.json(try request("GET", "/api/command", query: query), as: Envelope.self).data.map(\.name)
    }

    /// Runs a command in the session. Like `prompt`, it returns once the command's message is queued.
    public func runCommand(sessionID: String, name: String, arguments: String) async throws {
        try await runCommand(sessionID: sessionID, name: name, arguments: EnginePrompt(text: arguments))
    }

    /// Runs a command whose arguments mention files, agents or skills; the mentions are measured in the arguments.
    public func runCommand(sessionID: String, name: String, arguments: EnginePrompt) async throws {
        struct Body: Encodable {
            var name: String
            var prompt: EnginePrompt

            func encode(to encoder: Encoder) throws {
                try prompt.encode(to: encoder)
                var container = encoder.container(keyedBy: Key.self)
                try container.encode(name, forKey: .name)
            }

            enum Key: String, CodingKey { case name }
        }
        _ = try await transport.checked(try request("POST", "/api/session/\(segment(sessionID))/command", body: Body(name: name, prompt: arguments)))
    }

    // MARK: Events

    /// `GET /api/event` for `SSEConnection`.
    public func eventsRequest() -> URLRequest {
        var request = URLRequest(url: baseURL.appendingPathComponent("api/event"))
        request.httpMethod = "GET"
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue(authorization, forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 24 * 60 * 60
        return request
    }

    // MARK: Requests

    private func segment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? value
    }

    func request(_ method: String, _ path: String, query: [URLQueryItem] = []) throws -> URLRequest {
        try request(method, path, query: query, body: nil)
    }

    func request<Body: Encodable>(_ method: String, _ path: String, body: Body) throws -> URLRequest {
        try request(method, path, query: [], body: try jsonBody(body))
    }

    private func request(_ method: String, _ path: String, query: [URLQueryItem], body: Data?) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw SeyaliError.engineUnavailable("The engine address is not valid.")
        }
        components.percentEncodedPath = path
        if !query.isEmpty {
            components.percentEncodedQuery = query.map { item in
                "\(EngineClient.encodeQuery(item.name))=\(EngineClient.encodeQuery(item.value ?? ""))"
            }.joined(separator: "&")
        }
        guard let url = components.url else { throw SeyaliError.engineUnavailable("The engine address is not valid.") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(authorization, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body = body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    /// Encodes everything but unreserved characters, so `location[directory]` and paths with `&` or `+` survive.
    static func encodeQuery(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")) ?? value
    }
}
