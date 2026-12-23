import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Answers that mean the console is restarting or briefly unreachable, not that the request was wrong: the reverse
/// proxy's 502, 503 and 504, and a refused or dropped connection.
public enum ConsoleTransient {
    public static let statuses: Set<Int> = [502, 503, 504]
    /// For the person, once retrying gave up.
    public static let message = "The console is restarting. Try again in a moment."
    /// For the Mac's status while its background loops keep trying.
    public static let reconnecting = "The console is restarting. Seyali Agent reconnects on its own."

    public static func isTransient(status: Int) -> Bool {
        statuses.contains(status)
    }

    public static func isTransient(_ error: Error) -> Bool {
        if let error = error as? ControllerError { return error.code == ControllerError.consoleUnavailable }
        if let error = error as? RunnerHTTPError { return isTransient(status: error.status) }
        if let error = error as? SeyaliError, case .http(let status, _, _) = error { return isTransient(status: status) }
        let failure = error as NSError
        guard failure.domain == NSURLErrorDomain else { return false }
        return failure.code == NSURLErrorCannotConnectToHost || failure.code == NSURLErrorNetworkConnectionLost
    }
}

/// Sends a request again while the console answers as if it were restarting, for up to `budget` seconds. Only for
/// requests that are safe to repeat.
public struct ConsoleRetry: Sendable {
    public var budget: TimeInterval
    public var delays: [Double]
    public var sleep: @Sendable (Double) async throws -> Void
    public var now: @Sendable () -> Date

    public init(budget: TimeInterval = 30, delays: [Double] = [0.5, 1, 2, 3, 5],
                sleep: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
                now: @escaping @Sendable () -> Date = { Date() }) {
        self.budget = budget
        self.delays = delays
        self.sleep = sleep
        self.now = now
    }

    public static let standard = ConsoleRetry()
    public static let none = ConsoleRetry(budget: 0)

    /// The last answer, transient or not, once the budget is spent. `waiting` is told when a retry starts and when it
    /// ends.
    public func send(_ request: URLRequest, with transport: any HTTPTransport,
                     waiting: (@Sendable (Bool) async -> Void)? = nil) async throws -> (Data, HTTPURLResponse) {
        let started = now()
        var attempt = 0
        var retrying = false
        while true {
            let delay = delays.isEmpty ? 1 : delays[min(attempt, delays.count - 1)]
            let spent = now().timeIntervalSince(started)
            do {
                let answer = try await transport.send(request)
                if !ConsoleTransient.isTransient(status: answer.1.statusCode) || spent + delay > budget {
                    if retrying { await waiting?(false) }
                    return answer
                }
            } catch {
                if !ConsoleTransient.isTransient(error) || Task.isCancelled || spent + delay > budget {
                    if retrying { await waiting?(false) }
                    throw error
                }
            }
            if !retrying {
                retrying = true
                await waiting?(true)
            }
            do {
                try await sleep(delay)
            } catch {
                await waiting?(false)
                throw error
            }
            attempt += 1
        }
    }

    /// GET, HEAD, PUT and DELETE repeat safely; a POST only when the caller says so.
    public static func repeatable(_ request: URLRequest) -> Bool {
        ["GET", "HEAD", "PUT", "DELETE"].contains((request.httpMethod ?? "GET").uppercased())
    }
}

/// A transport that waits out a restarting console for requests that repeat safely and sends the rest once.
public struct ConsoleRetryingTransport: HTTPTransport {
    public let inner: any HTTPTransport
    public let retry: ConsoleRetry

    public init(_ inner: any HTTPTransport, retry: ConsoleRetry = .standard) {
        self.inner = inner
        self.retry = retry
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard ConsoleRetry.repeatable(request) else { return try await inner.send(request) }
        return try await retry.send(request, with: inner)
    }
}
