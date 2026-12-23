import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Where the runner token comes from. `RunnerService` is the app's; tests pass a fixed token.
public protocol HandoffTokenSource: Sendable {
    func runnerToken() async throws -> String
    /// The console answered 401 to this token: the next call mints a new one.
    func tokenRejected(_ token: String) async
}

extension RunnerService: HandoffTokenSource {}

/// A token that never changes, for tests and scripts.
public struct HandoffFixedToken: HandoffTokenSource {
    public let token: String

    public init(_ token: String) {
        self.token = token
    }

    public func runnerToken() async throws -> String { token }
    public func tokenRejected(_ token: String) async {}
}

/// The console's cloud handoff routes under `<console>/api/den/v1/handoff`, with the runner token. The same rules as
/// `RunnerConsole`: https only (plain http to this Mac itself), no redirects, no cookies. Error answers throw
/// `RunnerHTTPError` with the console's code, message and whole body in `details`.
public struct HandoffConsole: Sendable {
    /// Blobs larger than this upload from the file instead of from memory.
    static let streamThreshold: Int64 = 16 * 1024 * 1024

    private let runner: RunnerConsole
    private let transport: any HTTPTransport
    private let tokens: any HandoffTokenSource

    public init(console: URL, tokens: any HandoffTokenSource, transport: any HTTPTransport = ConsoleRetryingTransport(RunnerConsole.defaultTransport()),
                userAgent: String = "SeyaliAgent-mac") throws {
        runner = try RunnerConsole(console: console, transport: transport, userAgent: userAgent)
        self.transport = transport
        self.tokens = tokens
    }

    public var console: URL { runner.console }

    // MARK: Settings and status

    public func settings() async throws -> HandoffSettings {
        try decode(try await call("GET", "/v1/handoff/settings"), as: HandoffSettings.self)
    }

    public func setEnabled(_ enabled: Bool) async throws -> HandoffSettings {
        try decode(try await call("PUT", "/v1/handoff/settings", json: ["enabled": JSONValue.bool(enabled)]), as: HandoffSettings.self)
    }

    /// A status report, also the heartbeat while a session works. Nil when handoff is off or the console does not
    /// track the session.
    public func report(_ status: HandoffStatusReport) async throws -> Handoff? {
        struct Answer: Decodable { var handoff: Handoff? }
        return try decode(try await call("PUT", "/v1/handoff/status", json: status), as: Answer.self).handoff
    }

    public func sessions() async throws -> [Handoff] {
        struct Page: Decodable { var items: [Handoff] }
        return try decode(try await call("GET", "/v1/handoff/sessions"), as: Page.self).items
    }

    /// The Mac quits: move these sessions at once.
    public func leave(_ request: HandoffLeaveRequest) async throws -> HandoffLeaveAnswer {
        try decode(try await call("POST", "/v1/handoff/leave", json: request), as: HandoffLeaveAnswer.self)
    }

    // MARK: Checkpoints

    public func begin(_ request: HandoffBeginRequest) async throws -> HandoffBeginAnswer {
        try decode(try await call("POST", "/v1/handoff/checkpoints", json: request), as: HandoffBeginAnswer.self)
    }

    /// Uploads one blob from memory.
    @discardableResult
    public func upload(sha256: String, data: Data) async throws -> HandoffUploadAnswer {
        try decode(try await call("PUT", "/v1/handoff/blobs/\(escape(sha256))", raw: .data(data)), as: HandoffUploadAnswer.self)
    }

    /// Uploads one blob from a file, streaming it when it is large.
    @discardableResult
    public func upload(sha256: String, file: URL, size: Int64) async throws -> HandoffUploadAnswer {
        let body: RawBody
        if size > HandoffConsole.streamThreshold {
            body = .stream(file, size)
        } else {
            body = .data(try Data(contentsOf: file))
        }
        return try decode(try await call("PUT", "/v1/handoff/blobs/\(escape(sha256))", raw: body), as: HandoffUploadAnswer.self)
    }

    public func commit(checkpointId: String) async throws -> HandoffCommitAnswer {
        try decode(try await call("POST", "/v1/handoff/checkpoints/\(escape(checkpointId))/commit", json: JSONValue.object([:])),
                   as: HandoffCommitAnswer.self)
    }

    // MARK: Coming back

    /// This Mac's sessions in the cloud. Also tells the console the Mac is back, which starts bringing them back.
    public func returns(waitMs: Int = 0) async throws -> [Handoff] {
        struct Page: Decodable { var items: [Handoff] }
        let wait = min(max(waitMs, 0), 20_000)
        return try decode(try await call("GET", "/v1/handoff/returns", query: [URLQueryItem(name: "waitMs", value: String(wait))],
                                          timeout: 30 + Double(wait) / 1000), as: Page.self).items
    }

    public func returnPackage(handoffId: String) async throws -> HandoffReturnPackage {
        try decode(try await call("GET", "/v1/handoff/sessions/\(escape(handoffId))/return"), as: HandoffReturnPackage.self)
    }

    /// Downloads a blob of a return package and checks its hash.
    public func download(sha256: String) async throws -> Data {
        let data = try await call("GET", "/v1/handoff/blobs/\(escape(sha256))", accept: "application/octet-stream", timeout: 600)
        guard HandoffSHA256.hex(data) == sha256 else {
            throw HandoffFailure.corrupt("A file from the cloud did not match its checksum. Try again.")
        }
        return data
    }

    @discardableResult
    public func acknowledge(handoffId: String, conflicts: Int) async throws -> Handoff? {
        struct Body: Encodable {
            var applied = true
            var conflicts: Int
        }
        struct Answer: Decodable { var handoff: Handoff? }
        return try decode(try await call("POST", "/v1/handoff/sessions/\(escape(handoffId))/ack", json: Body(conflicts: conflicts)),
                          as: Answer.self).handoff
    }

    /// Deletes a handoff's checkpoints, cloud copy and return package. False when nothing was active.
    @discardableResult
    public func discard(handoffId: String) async throws -> Bool {
        struct Answer: Decodable { var discarded: Bool }
        return try decode(try await call("POST", "/v1/handoff/discard", json: ["handoffId": JSONValue.string(handoffId)]), as: Answer.self).discarded
    }

    @discardableResult
    public func discard(workspaceId: String, sessionId: String) async throws -> Bool {
        struct Answer: Decodable { var discarded: Bool }
        let body = ["workspaceId": JSONValue.string(workspaceId), "sessionId": JSONValue.string(sessionId)]
        return try decode(try await call("POST", "/v1/handoff/discard", json: body), as: Answer.self).discarded
    }

    // MARK: Requests

    enum RawBody {
        case data(Data)
        case stream(URL, Int64)
    }

    private func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? segment
    }

    private func decode<T: Decodable>(_ data: Data, as type: T.Type) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw SeyaliError.invalidResponse("\(T.self): \(error)")
        }
    }

    private func call<Body: Encodable>(_ method: String, _ path: String, json: Body) async throws -> Data {
        let body = try jsonBody(json)
        return try await authorized { token in try runner.makeRequest(method, path, token: token, body: body) }
    }

    private func call(_ method: String, _ path: String, raw: RawBody) async throws -> Data {
        try await authorized { token in
            var request = try runner.makeRequest(method, path, token: token, body: nil)
            switch raw {
            case .data(let data):
                request.httpBody = data
                request.setValue(String(data.count), forHTTPHeaderField: "Content-Length")
            case .stream(let file, let size):
                request.httpBodyStream = InputStream(url: file)
                request.setValue(String(size), forHTTPHeaderField: "Content-Length")
            }
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            request.timeoutInterval = 600
            return request
        }
    }

    private func call(_ method: String, _ path: String, query: [URLQueryItem] = [], accept: String = "application/json",
                      timeout: Double = 30) async throws -> Data {
        try await authorized { token in
            var request = try runner.makeRequest(method, path, token: token, body: nil)
            if !query.isEmpty, let url = request.url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                components.queryItems = query
                request.url = components.url
            }
            request.setValue(accept, forHTTPHeaderField: "Accept")
            request.timeoutInterval = timeout
            return request
        }
    }

    /// Sends with the current runner token, and once more with a new one when the console answers 401.
    private func authorized(_ build: (String) throws -> URLRequest) async throws -> Data {
        let token = try await tokens.runnerToken()
        do {
            return try await send(try build(token))
        } catch let error as RunnerHTTPError where error.status == 401 {
            await tokens.tokenRejected(token)
            return try await send(try build(try await tokens.runnerToken()))
        }
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await transport.send(request)
        guard (200..<300).contains(response.statusCode) else { throw RunnerHTTPError.from(status: response.statusCode, body: data) }
        return data
    }
}

/// A handoff step that failed on this Mac, with a sentence for the person.
public enum HandoffFailure: Error, Equatable, LocalizedError, Sendable {
    /// A file, the folder or the session is over the console's limits.
    case tooLarge(String)
    /// A path the console or the cloud named is not a safe path inside the folder.
    case unsafePath(String)
    /// Downloaded or read content did not match its hash.
    case corrupt(String)
    /// The folder changed while it was being saved; the next step saves again.
    case changed(String)
    case engine(String)
    case io(String)

    public var errorDescription: String? {
        switch self {
        case .tooLarge(let message), .unsafePath(let message), .corrupt(let message), .changed(let message),
             .engine(let message), .io(let message):
            return message
        }
    }
}
