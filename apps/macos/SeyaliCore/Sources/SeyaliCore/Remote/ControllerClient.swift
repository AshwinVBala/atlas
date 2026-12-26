import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// An error answer of the phone API: `{error, message, retryable}`. `message` is written for the person.
public struct ControllerError: Error, Equatable, LocalizedError, Sendable {
    public var status: Int
    public var code: String
    public var message: String
    public var retryable: Bool

    public init(status: Int, code: String, message: String, retryable: Bool = false) {
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
    }

    public var errorDescription: String? { message }

    /// The code of a 502, 503 or 504: the console is restarting, or its proxy cannot reach it yet.
    public static let consoleUnavailable = "console_unavailable"

    /// A `401` ends the sign-in (`SeyaliError.signedOut`); anything else becomes a `ControllerError`.
    static func from(status: Int, body: Data) -> Error {
        if status == 401 { return SeyaliError.signedOut }
        if ConsoleTransient.isTransient(status: status) {
            return ControllerError(status: status, code: consoleUnavailable, message: ConsoleTransient.message, retryable: true)
        }
        let value = try? JSONValue.parse(body)
        if OrganizationUnavailable.matches(status: status, body: value) {
            return ControllerError(status: status, code: OrganizationUnavailable.code, message: OrganizationUnavailable.message)
        }
        let code = value?["error"]?.stringValue ?? "http_\(status)"
        let message = value?["message"]?.stringValue ?? "The console answered with status \(status)."
        return ControllerError(status: status, code: code, message: message, retryable: value?["retryable"]?.boolValue ?? false)
    }
}

/// How the person answers a permission from the phone. There is no "always": a remote device never grants a
/// standing permission, and the console refuses it.
public enum ControllerDecision: String, Sendable {
    case once
    case reject
}

/// An answer to what a session waits on.
public enum ControllerAnswer: Sendable, Equatable {
    case permission(requestId: String, decision: ControllerDecision)
    /// One list of chosen option labels (or free text) per question.
    case question(requestId: String, answers: [[String]])
    case dismiss(requestId: String)
}

/// The session a request is about: by `sessionRef` (preferred) or by the command that holds it.
public enum ControllerTarget: Sendable, Equatable {
    case sessionRef(String)
    case command(String)
}

/// A new task for `POST /v1/remote-sessions/create`.
public struct ControllerNewTask: Sendable, Equatable {
    public var computerId: String
    public var workspaceId: String?
    public var prompt: String
    public var title: String?
    public var model: ControllerModelRef?

    public init(computerId: String, workspaceId: String?, prompt: String, title: String? = nil, model: ControllerModelRef? = nil) {
        self.computerId = computerId
        self.workspaceId = workspaceId
        self.prompt = prompt
        self.title = title
        self.model = model
    }
}

/// A device registration for `POST /v1/push/devices`.
public struct ControllerDeviceRegistration: Sendable, Equatable {
    /// The APNs device token as hexadecimal.
    public var token: String
    /// `sandbox` or `production`.
    public var environment: String
    public var name: String
    public var enabled: Bool

    public init(token: String, environment: String, name: String, enabled: Bool) {
        self.token = token
        self.environment = environment
        self.name = name
        self.enabled = enabled
    }
}

/// The phone's client for the console's remote sessions API, signed in with the member's personal key.
public struct ControllerClient: Sendable {
    public static let userAgent = "SeyaliAgent-ios"
    /// The longest the console holds an answer (`waitMs`).
    public static let maxWaitMs = 20_000

    /// The longest the phone waits for the computer to answer a read, a follow-up, a stop or an answer.
    public static let answerDeadline: TimeInterval = 25

    public let console: URL
    public let token: String
    private let transport: any HTTPTransport
    private let userAgent: String
    /// How long a restarting console is waited for before its error is shown.
    public let retry: ConsoleRetry
    /// Told `true` while requests wait for a restarting console and `false` once it answers or the wait ends.
    private let reconnecting: (@Sendable (Bool) async -> Void)?

    public init(console: URL, token: String, transport: any HTTPTransport = ControllerClient.defaultTransport(), userAgent: String = ControllerClient.userAgent,
                retry: ConsoleRetry = .standard, reconnecting: (@Sendable (Bool) async -> Void)? = nil) {
        self.console = console
        self.token = token
        self.transport = transport
        self.userAgent = userAgent
        self.retry = retry
        self.reconnecting = reconnecting
    }

    /// What the phone says when the computer did not answer in time.
    public static func noAnswer(computer: String?) -> String {
        let name = computer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return "\(name.isEmpty ? "The computer" : name) didn't answer. Is Seyali Agent open on it?"
    }

    /// HTTPS without cookies or redirects: the console never redirects an API call, so a redirect is refused.
    public static func defaultTransport() -> any HTTPTransport {
        URLSessionTransport(session: URLSession(configuration: consoleConfiguration(timeout: 40), delegate: ControllerNoRedirects(), delegateQueue: nil))
    }

    static func consoleConfiguration(timeout: TimeInterval) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = timeout
        return configuration
    }

    // MARK: Sign-in

    /// Exchanges a one-time sign-in code for the member's personal key.
    public static func exchange(console: URL, grant: String, transport: any HTTPTransport = ControllerClient.defaultTransport()) async throws -> DesktopHandoffExchange {
        try await ConsoleClient(console: console, token: nil, transport: transport, userAgent: userAgent).exchange(grant: grant)
    }

    /// Revokes this phone's key. The console also removes the push devices registered with it.
    public func signOut() async throws {
        try await ConsoleClient(console: console, token: token, transport: transport, userAgent: userAgent).signOut()
    }

    // MARK: Computers and sessions

    public func sessions() async throws -> ControllerSessionList {
        try await get("/v1/sessions", as: ControllerSessionList.self)
    }

    public func computer(_ computerId: String) async throws -> ControllerComputerDetail {
        try await get("/v1/remote-sessions/computers/" + ControllerClient.escape(computerId), as: ControllerComputerDetail.self)
    }

    public func create(_ task: ControllerNewTask, waitMs: Int = 0) async throws -> ControllerCommand {
        var body: [String: JSONValue] = [
            "computerId": .string(task.computerId),
            "prompt": .string(task.prompt),
            "waitMs": ControllerClient.wait(waitMs),
        ]
        body["workspaceId"] = task.workspaceId.map(JSONValue.string) ?? .null
        let title = task.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        body["title"] = title.isEmpty ? .null : .string(String(title.prefix(120)))
        body["model"] = task.model.map(ControllerClient.modelJSON) ?? .null
        // A new task is not sent twice: the console has no way to recognize the second copy.
        return try await decode(try makeRequest("POST", "/v1/remote-sessions/create", body: .object(body)), as: ControllerCommand.self, retrying: false)
    }

    public func attach(computerId: String, workspaceId: String, sessionId: String, waitMs: Int = 0) async throws -> ControllerCommand {
        let body: JSONValue = ["computerId": .string(computerId), "workspaceId": .string(workspaceId), "sessionId": .string(sessionId),
                               "waitMs": ControllerClient.wait(waitMs)]
        return try await post("/v1/remote-sessions/attach", body, as: ControllerCommand.self)
    }

    public func command(_ commandId: String, waitMs: Int = 0) async throws -> ControllerCommand {
        let query = waitMs > 0 ? [URLQueryItem(name: "waitMs", value: String(min(waitMs, ControllerClient.maxWaitMs)))] : []
        return try await get("/v1/remote-sessions/commands/" + ControllerClient.escape(commandId), query: query, as: ControllerCommand.self)
    }

    /// "Open on this iPhone": asks the computer to let this phone follow a session started on it, then waits until
    /// the computer opens it or refuses, however long it takes. `update` sees `.waiting` once the first wait ran out.
    /// Ends as `.opened` or `.failed` with the console's message; console errors are thrown.
    public func open(_ session: ControllerSession, firstWaitMs: Int = 15_000,
                     update: @Sendable (ControllerAttachState) async -> Void = { _ in }) async throws -> ControllerAttachState {
        guard let workspaceId = session.workspaceId, let sessionId = session.sessionId else {
            return .failed(ControllerAttachState.unlisted)
        }
        await update(.opening)
        var command = try await attach(computerId: session.computerId, workspaceId: workspaceId, sessionId: sessionId, waitMs: firstWaitMs)
        if !command.isDelivered && !command.isFailed { await update(.waiting) }
        while !command.isDelivered && !command.isFailed {
            try Task.checkCancellation()
            command = try await self.command(command.commandId, waitMs: ControllerClient.maxWaitMs)
        }
        if command.isFailed { return .failed(command.error?.message ?? ControllerAttachState.refused) }
        return .opened(sessionRef: command.sessionRef ?? session.sessionRef)
    }

    public func read(_ target: ControllerTarget, cursor: String? = nil, limit: Int = 30, waitMs: Int = 10_000) async throws -> ControllerRequestResult {
        var body = ControllerClient.targetBody(target, waitMs: waitMs)
        body["from"] = "end"
        body["cursor"] = cursor.map(JSONValue.string) ?? .null
        body["limit"] = .number(Double(max(1, min(limit, 100))))
        return try await post("/v1/remote-sessions/read", .object(body), as: ControllerRequestResult.self)
    }

    /// Sends a follow-up. Reuse `messageId` when retrying, so the computer never adds the message twice. `model`, when
    /// given, switches the session to that model (one of its folder's models) before the message runs.
    public func send(_ target: ControllerTarget, prompt: String, messageId: String, model: ControllerModelRef? = nil,
                     waitMs: Int = 10_000) async throws -> ControllerRequestResult {
        var body = ControllerClient.targetBody(target, waitMs: waitMs)
        body["prompt"] = .string(prompt)
        body["messageId"] = .string(messageId)
        body["model"] = model.map(ControllerClient.modelJSON) ?? .null
        return try await post("/v1/remote-sessions/send", .object(body), as: ControllerRequestResult.self)
    }

    public func stop(_ target: ControllerTarget, messageId: String? = nil, waitMs: Int = 10_000) async throws -> ControllerRequestResult {
        var body = ControllerClient.targetBody(target, waitMs: waitMs)
        body["messageId"] = messageId.map(JSONValue.string) ?? .null
        return try await post("/v1/remote-sessions/stop", .object(body), as: ControllerRequestResult.self)
    }

    public func answer(_ target: ControllerTarget, _ answer: ControllerAnswer, waitMs: Int = 10_000) async throws -> ControllerRequestResult {
        var body = ControllerClient.targetBody(target, waitMs: waitMs)
        switch answer {
        case .permission(let requestId, let decision):
            body["kind"] = "permission"
            body["requestId"] = .string(requestId)
            body["decision"] = .string(decision.rawValue)
        case .question(let requestId, let answers):
            body["kind"] = "question"
            body["requestId"] = .string(requestId)
            body["answers"] = .array(answers.map { list in .array(list.map(JSONValue.string)) })
        case .dismiss(let requestId):
            body["kind"] = "dismiss"
            body["requestId"] = .string(requestId)
        }
        return try await post("/v1/remote-sessions/answer", .object(body), as: ControllerRequestResult.self)
    }

    /// The answer of a queued request, waiting up to `waitMs` for the computer.
    public func request(_ requestId: String, waitMs: Int = 10_000) async throws -> ControllerRequestResult {
        let query = waitMs > 0 ? [URLQueryItem(name: "waitMs", value: String(min(waitMs, ControllerClient.maxWaitMs)))] : []
        return try await get("/v1/remote-sessions/requests/" + ControllerClient.escape(requestId), query: query, as: ControllerRequestResult.self)
    }

    /// Waits for a request the console answered as `pending` until it settles or `deadline` passes, then returns it
    /// as it is: still `pending` means the computer did not answer in time (`noAnswer`).
    public func settle(_ result: ControllerRequestResult, until deadline: Date) async throws -> ControllerRequestResult {
        var current = result
        while current.isPending {
            let left = deadline.timeIntervalSince(retry.now())
            guard left >= 1 else { break }
            current = try await request(current.requestId, waitMs: min(ControllerClient.maxWaitMs, Int(left * 1000)))
        }
        return current
    }

    /// `settle` with the phone's deadline, counted from now.
    public func settle(_ result: ControllerRequestResult) async throws -> ControllerRequestResult {
        try await settle(result, until: retry.now().addingTimeInterval(ControllerClient.answerDeadline))
    }

    /// Sends a request and waits for its answer, all within `seconds`.
    public func settled(within seconds: TimeInterval = ControllerClient.answerDeadline,
                        _ start: () async throws -> ControllerRequestResult) async throws -> ControllerRequestResult {
        let deadline = retry.now().addingTimeInterval(seconds)
        return try await settle(try await start(), until: deadline)
    }

    /// The newest transcript page the computer reported, without asking the computer.
    public func tail(_ sessionRef: String) async throws -> ControllerTail {
        try await get("/v1/remote-sessions/tail/" + ControllerClient.escape(sessionRef), as: ControllerTail.self)
    }

    /// The live event stream: all of the member's computers and sessions, or one session with its transcript tail.
    public func streamRequest(sessionRef: String? = nil) throws -> URLRequest {
        let query = sessionRef.map { [URLQueryItem(name: "sessionRef", value: $0)] } ?? []
        var request = try makeRequest("GET", "/v1/remote-sessions/stream", query: query, body: nil)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return request
    }

    // MARK: Push devices

    public func registerDevice(_ registration: ControllerDeviceRegistration) async throws -> ControllerPushDevice {
        let body: JSONValue = ["token": .string(registration.token), "platform": "ios", "environment": .string(registration.environment),
                               "name": .string(String(registration.name.prefix(80))), "enabled": .bool(registration.enabled)]
        return try await post("/v1/push/devices", body, as: ControllerDeviceEnvelope.self).device
    }

    public func devices() async throws -> [ControllerPushDevice] {
        try await get("/v1/push/devices", as: ControllerDeviceList.self).devices
    }

    public func setDevice(_ deviceId: String, enabled: Bool) async throws -> ControllerPushDevice {
        let request = try makeRequest("PATCH", "/v1/push/devices/" + ControllerClient.escape(deviceId), body: ["enabled": .bool(enabled)])
        return try await decode(request, as: ControllerDeviceEnvelope.self).device
    }

    public func removeDevice(_ deviceId: String) async throws {
        _ = try await checked(try makeRequest("DELETE", "/v1/push/devices/" + ControllerClient.escape(deviceId), body: nil))
    }

    // MARK: Ids

    /// A new `messageId` for a follow-up: `msg_` and 24 letters or digits.
    public static func newMessageId() -> String {
        let letters = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        var id = "msg_"
        for _ in 0..<24 {
            id.append(letters[Int.random(in: 0..<letters.count)])
        }
        return id
    }

    // MARK: Requests

    static func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? segment
    }

    static func wait(_ waitMs: Int) -> JSONValue {
        .number(Double(max(0, min(waitMs, maxWaitMs))))
    }

    static func modelJSON(_ model: ControllerModelRef) -> JSONValue {
        ["providerId": .string(model.providerId), "modelId": .string(model.modelId), "variant": model.variant.map(JSONValue.string) ?? .null]
    }

    static func targetBody(_ target: ControllerTarget, waitMs: Int) -> [String: JSONValue] {
        switch target {
        case .sessionRef(let ref): return ["sessionRef": .string(ref), "waitMs": wait(waitMs)]
        case .command(let commandId): return ["commandId": .string(commandId), "waitMs": wait(waitMs)]
        }
    }

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], as type: T.Type) async throws -> T {
        try await decode(try makeRequest("GET", path, query: query, body: nil), as: type)
    }

    private func post<T: Decodable>(_ path: String, _ body: JSONValue, as type: T.Type) async throws -> T {
        try await decode(try makeRequest("POST", path, body: body), as: type)
    }

    private func decode<T: Decodable>(_ request: URLRequest, as type: T.Type, retrying: Bool = true) async throws -> T {
        let data = try await checked(request, retrying: retrying)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw SeyaliError.invalidResponse("\(T.self): \(error)")
        }
    }

    private func checked(_ request: URLRequest, retrying: Bool = true) async throws -> Data {
        let (data, response) = try await (retrying ? retry : .none).send(request, with: transport, waiting: reconnecting)
        guard (200..<300).contains(response.statusCode) else {
            throw ControllerError.from(status: response.statusCode, body: data)
        }
        return data
    }

    func makeRequest(_ method: String, _ path: String, query: [URLQueryItem] = [], body: JSONValue?) throws -> URLRequest {
        guard var components = URLComponents(url: console, resolvingAgainstBaseURL: false) else {
            throw SeyaliError.invalidConsoleAddress(console.absoluteString)
        }
        components.percentEncodedPath = "/api/den" + path
        components.queryItems = query.isEmpty ? nil : query
        guard let url = components.url else { throw SeyaliError.invalidConsoleAddress(console.absoluteString) }
        guard !token.isEmpty else { throw SeyaliError.signedOut }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body = body {
            request.httpBody = try jsonBody(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }
}

/// Refuses every redirect, as the phone API asks.
final class ControllerNoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
