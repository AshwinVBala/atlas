import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// An error answer from the console's runner routes, with its stable code.
public struct RunnerHTTPError: Error, Equatable, LocalizedError, Sendable {
    public var status: Int
    public var code: String?
    public var message: String
    /// Sent with `command_session_stale`.
    public var lastObservedAt: Int64?
    /// The whole error body, for routes that send more fields (cloud handoff's `missing`, `checkpointId`, `files`).
    public var details: JSONValue?

    public init(status: Int, code: String?, message: String, lastObservedAt: Int64? = nil, details: JSONValue? = nil) {
        self.status = status
        self.code = code
        self.message = message
        self.lastObservedAt = lastObservedAt
        self.details = details
    }

    public var errorDescription: String? {
        if message.isEmpty && ConsoleTransient.isTransient(status: status) { return ConsoleTransient.reconnecting }
        return message.isEmpty ? "The console answered with status \(status)." : message
    }

    /// The console is restarting or its proxy cannot reach it: try again shortly.
    public var isTransient: Bool { ConsoleTransient.isTransient(status: status) }

    static func from(status: Int, body: Data) -> RunnerHTTPError {
        let value = try? JSONValue.parse(body)
        let message = value?["message"]?.stringValue ?? ""
        return RunnerHTTPError(status: status, code: value?["error"]?.stringValue, message: message,
                               lastObservedAt: value?["lastObservedAt"]?.doubleValue.map { Int64($0) }, details: value)
    }
}

/// The console's runner routes under `<console>/api/den`. Plain HTTP only to this Mac itself, and redirects are
/// never followed, so the runner token only ever goes to the console the person signed in to.
public struct RunnerConsole: Sendable {
    public let console: URL
    private let transport: any HTTPTransport
    private let userAgent: String

    public init(console: URL, transport: any HTTPTransport = RunnerConsole.defaultTransport(), userAgent: String = "SeyaliAgent-mac") throws {
        guard let scheme = console.scheme?.lowercased(), let host = console.host?.lowercased(), console.user == nil, console.password == nil else {
            throw SeyaliError.invalidConsoleAddress(console.absoluteString)
        }
        let loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host)
        guard scheme == "https" || (scheme == "http" && loopback) else {
            throw SeyaliError.invalidConsoleAddress("The console must use https: \(console.absoluteString)")
        }
        self.console = console
        self.transport = transport
        self.userAgent = userAgent
    }

    /// A session that sends no cookies and refuses redirects.
    public static func defaultTransport() -> any HTTPTransport {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 30
        return URLSessionTransport(session: URLSession(configuration: configuration, delegate: RunnerRedirectRefusal(), delegateQueue: nil))
    }

    // MARK: Routes

    public func mint(personalKey: String, registration: RunnerRegistration) async throws -> RunnerTokenGrant {
        try decode(try await send("POST", "/v1/session-runners/token", token: personalKey, body: registration), as: RunnerTokenGrant.self)
    }

    public func work(token: String) async throws -> RunnerWork {
        try decode(try await send("GET", "/v1/automation-runner/work", token: token), as: RunnerWork.self)
    }

    public func claimCommand(token: String, commandId: String) async throws -> RunnerCommand {
        try decode(try await send("POST", "/v1/remote-session-commands/\(escape(commandId))/claim", token: token, body: JSONValue.object([:])),
                   as: RunnerCommandClaim.self).assignment
    }

    public func completeCommand(token: String, commandId: String, _ body: RunnerCompletion) async throws {
        _ = try await send("POST", "/v1/remote-session-commands/\(escape(commandId))/complete", token: token, body: body)
    }

    public func report(token: String, commandId: String, _ body: RunnerProgressReport) async throws {
        _ = try await send("POST", "/v1/remote-session-commands/\(escape(commandId))/session", token: token, body: body)
    }

    public func pendingRequests(token: String) async throws -> [RunnerWorkItem] {
        struct Page: Decodable { var items: [RunnerWorkItem] }
        return try decode(try await send("GET", "/v1/remote-session-requests/pending", token: token), as: Page.self).items
    }

    public func claimRequest(token: String, requestId: String) async throws -> RunnerRequest {
        try decode(try await send("POST", "/v1/remote-session-requests/\(escape(requestId))/claim", token: token, body: JSONValue.object([:])),
                   as: RunnerRequestClaim.self).assignment
    }

    public func completeRequest(token: String, requestId: String, _ body: RunnerRequestCompletion) async throws {
        _ = try await send("POST", "/v1/remote-session-requests/\(escape(requestId))/complete", token: token, body: body)
    }

    public func putInventory(token: String, _ inventory: RunnerInventory) async throws {
        _ = try await send("PUT", "/v1/automation-runner/inventory", token: token, body: inventory)
    }

    /// Returns the organization's policy the answer repeats.
    public func putSessions(token: String, _ report: RunnerSessionReport) async throws -> RunnerAccessPolicy? {
        try decode(try await send("PUT", "/v1/session-runners/sessions", token: token, body: report), as: RunnerSessionReportAnswer.self).sessionAccess
    }

    /// `GET /v1/automation-runners/events` with the header that asks for work announcements.
    public func eventsRequest(token: String, path: String = "/v1/automation-runners/events") throws -> URLRequest {
        var request = try makeRequest("GET", path.hasPrefix("/") ? path : "/" + path, token: token, body: nil)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("1", forHTTPHeaderField: "x-openwork-remote-session-push")
        request.timeoutInterval = 70
        return request
    }

    // MARK: Requests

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

    private func send(_ method: String, _ path: String, token: String) async throws -> Data {
        try await send(makeRequest(method, path, token: token, body: nil))
    }

    private func send<Body: Encodable>(_ method: String, _ path: String, token: String, body: Body) async throws -> Data {
        try await send(makeRequest(method, path, token: token, body: try jsonBody(body)))
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await transport.send(request)
        guard (200..<300).contains(response.statusCode) else { throw RunnerHTTPError.from(status: response.statusCode, body: data) }
        return data
    }

    func makeRequest(_ method: String, _ path: String, token: String, body: Data?) throws -> URLRequest {
        guard var components = URLComponents(url: console, resolvingAgainstBaseURL: false) else {
            throw SeyaliError.invalidConsoleAddress(console.absoluteString)
        }
        let prefix = components.percentEncodedPath.hasSuffix("/") ? String(components.percentEncodedPath.dropLast()) : components.percentEncodedPath
        components.percentEncodedPath = prefix + "/api/den" + path
        components.query = nil
        components.fragment = nil
        guard let url = components.url else { throw SeyaliError.invalidConsoleAddress(console.absoluteString) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body = body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }
}

/// Answers every redirect with "don't follow": the console never redirects runner routes.
final class RunnerRedirectRefusal: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

// MARK: Work announcements

/// Opens the console's event stream. Tests use a fake.
public protocol RunnerEventSource: Sendable {
    func messages(for request: URLRequest) -> AsyncThrowingStream<SSEMessage, Error>
}

/// The real stream. A stream silent for 70 seconds (the console sends a comment every 25) counts as dead and ends;
/// a non-2xx answer ends it with `RunnerHTTPError`. Redirects are refused.
public struct RunnerEventStream: RunnerEventSource {
    public init() {}

    public func messages(for request: URLRequest) -> AsyncThrowingStream<SSEMessage, Error> {
        RunnerEventConnection().open(request)
    }
}

final class RunnerEventConnection: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var parser = SSEParser()
    private var continuation: AsyncThrowingStream<SSEMessage, Error>.Continuation?
    private var session: URLSession?
    private var statusError: Error?
    private var errorBody = Data()

    func open(_ request: URLRequest) -> AsyncThrowingStream<SSEMessage, Error> {
        AsyncThrowingStream { continuation in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpCookieAcceptPolicy = .never
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = 70
            configuration.timeoutIntervalForResource = 7 * 24 * 60 * 60
            let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            lock.lock()
            self.continuation = continuation
            self.session = session
            lock.unlock()
            continuation.onTermination = { [weak self] _ in self?.cancel() }
            session.dataTask(with: request).resume()
        }
    }

    func cancel() {
        lock.lock()
        let session = self.session
        self.session = nil
        lock.unlock()
        session?.invalidateAndCancel()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            lock.lock()
            statusError = RunnerHTTPError(status: http.statusCode, code: nil, message: ConsoleTransient.isTransient(status: http.statusCode) ? "" : "The event stream answered with status \(http.statusCode).")
            lock.unlock()
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        if var failure = statusError as? RunnerHTTPError {
            if errorBody.count < 16_384 { errorBody.append(data) }
            let parsed = RunnerHTTPError.from(status: failure.status, body: errorBody)
            failure.code = parsed.code ?? failure.code
            statusError = failure
            lock.unlock()
            return
        }
        let messages = parser.feed(data)
        let continuation = self.continuation
        lock.unlock()
        for message in messages { continuation?.yield(message) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let continuation = self.continuation
        let failure = statusError ?? error
        self.continuation = nil
        parser.finish()
        lock.unlock()
        if let failure = failure { continuation?.finish(throwing: failure) } else { continuation?.finish() }
        session.finishTasksAndInvalidate()
    }
}
