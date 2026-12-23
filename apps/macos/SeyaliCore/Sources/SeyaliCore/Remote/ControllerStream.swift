import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One event of the phone's stream (`GET /v1/remote-sessions/stream`).
public enum ControllerStreamEvent: Hashable, Sendable {
    /// The whole list: replace what the phone shows.
    case snapshot(ControllerSessionList)
    /// A computer went online or offline.
    case computer(ControllerComputer)
    /// A session changed. `tail` is set on a stream filtered to that session.
    case session(ControllerSession, tail: ControllerReadResult?)
    /// A create or attach was queued, claimed, delivered or failed.
    case command(ControllerCommand)
    /// A request changed state.
    case request(ControllerRequestEvent)
    /// An event this version does not know.
    case other(String)

    private struct ComputerEnvelope: Decodable {
        var computer: ControllerComputer
    }

    private struct SessionEnvelope: Decodable {
        var session: ControllerSession
        var tail: ControllerReadResult?
    }

    /// Decodes one server-sent event.
    public static func parse(_ message: SSEMessage) throws -> ControllerStreamEvent {
        let data = Data(message.data.utf8)
        let decoder = JSONDecoder()
        do {
            switch message.event ?? "message" {
            case "snapshot": return .snapshot(try decoder.decode(ControllerSessionList.self, from: data))
            case "computer": return .computer(try decoder.decode(ComputerEnvelope.self, from: data).computer)
            case "session":
                let envelope = try decoder.decode(SessionEnvelope.self, from: data)
                return .session(envelope.session, tail: envelope.tail)
            case "command": return .command(try decoder.decode(ControllerCommand.self, from: data))
            case "request": return .request(try decoder.decode(ControllerRequestEvent.self, from: data))
            default: return .other(message.event ?? "message")
            }
        } catch {
            throw SeyaliError.invalidResponse("\(message.event ?? "message") event: \(error)")
        }
    }
}

/// Opens the phone's event stream and yields its events. The stream fails when no byte (event or keepalive comment)
/// arrives for `idleTimeout` seconds, so a dead connection is noticed; the console sends a keepalive every 25 seconds.
public final class ControllerEventStream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    public static let idleTimeout: TimeInterval = 60

    private let lock = NSLock()
    private var parser = SSEParser()
    private var continuation: AsyncThrowingStream<ControllerStreamEvent, Error>.Continuation?
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var statusError: Error?
    private var errorBody = Data()
    private var errorStatus: Int?

    public override init() {}

    public func events(for request: URLRequest) -> AsyncThrowingStream<ControllerStreamEvent, Error> {
        AsyncThrowingStream { continuation in
            self.lock.lock()
            self.continuation = continuation
            let configuration = ControllerClient.consoleConfiguration(timeout: ControllerEventStream.idleTimeout)
            configuration.timeoutIntervalForResource = 7 * 24 * 60 * 60
            let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            self.session = session
            let task = session.dataTask(with: request)
            self.task = task
            self.lock.unlock()
            continuation.onTermination = { [weak self] _ in self?.cancel() }
            task.resume()
        }
    }

    public func cancel() {
        lock.lock()
        let task = self.task
        let session = self.session
        self.task = nil
        self.session = nil
        lock.unlock()
        task?.cancel()
        session?.invalidateAndCancel()
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                           completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            lock.lock()
            errorStatus = http.statusCode
            lock.unlock()
        }
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        if errorStatus != nil {
            if errorBody.count < 4096 { errorBody.append(data) }
            lock.unlock()
            return
        }
        let messages = parser.feed(data)
        let continuation = self.continuation
        lock.unlock()
        for message in messages {
            do {
                continuation?.yield(try ControllerStreamEvent.parse(message))
            } catch {
                continuation?.finish(throwing: error)
                cancel()
                return
            }
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let continuation = self.continuation
        var failure: Error? = error
        if let status = errorStatus {
            failure = ControllerError.from(status: status, body: errorBody)
        }
        self.continuation = nil
        parser.finish()
        lock.unlock()
        if let failure = failure {
            continuation?.finish(throwing: failure)
        } else {
            continuation?.finish()
        }
        session.finishTasksAndInvalidate()
    }
}

/// Waits before reconnecting: 1, 2, 4, 8, 16, then 30 seconds, from the start again once a connection delivered an
/// event.
public struct ControllerBackoff: Sendable, Equatable {
    public static let delays: [Double] = [1, 2, 4, 8, 16, 30]
    public private(set) var attempt = 0

    public init() {}

    public mutating func next() -> Double {
        let delay = ControllerBackoff.delays[min(attempt, ControllerBackoff.delays.count - 1)]
        attempt += 1
        return delay
    }

    public mutating func reset() {
        attempt = 0
    }
}

/// How the live connection is doing, for the status line.
public enum ControllerFeedStatus: Equatable, Sendable {
    case connecting
    case live
    /// The connection dropped; the next try is in `seconds`.
    case retrying(seconds: Double, reason: String)
    /// The key no longer works. Do not reconnect: sign in again.
    case signedOut
}

/// Keeps one event stream open: connects, hands every event on, and reconnects with backoff when the stream ends or
/// fails. Stops for good on a `401` (the doc: never reconnect after it) and when its task is cancelled.
public enum ControllerFeed {
    /// While the console restarts, the next try is at most this many seconds away.
    public static let transientRetry: Double = 5
    public typealias Connect = @Sendable () -> AsyncThrowingStream<ControllerStreamEvent, Error>

    public static func run(connect: Connect,
                           onEvent: @escaping @Sendable (ControllerStreamEvent) async -> Void,
                           onStatus: @escaping @Sendable (ControllerFeedStatus) async -> Void,
                           sleep: @escaping @Sendable (Double) async throws -> Void = { seconds in
                               try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                           }) async {
        var backoff = ControllerBackoff()
        while !Task.isCancelled {
            await onStatus(.connecting)
            var reason = "The connection to the console ended."
            var transient = false
            let opened = Date()
            do {
                var first = true
                for try await event in connect() {
                    if first {
                        first = false
                        backoff.reset()
                        await onStatus(.live)
                    }
                    await onEvent(event)
                }
            } catch SeyaliError.signedOut {
                await onStatus(.signedOut)
                return
            } catch {
                reason = error.localizedDescription
                transient = ConsoleTransient.isTransient(error)
            }
            if Task.isCancelled { return }
            // A connection that had been working ended, or the console is restarting: try again soon.
            if Date().timeIntervalSince(opened) >= 20 { backoff.reset() }
            let delay = transient ? min(ControllerFeed.transientRetry, backoff.next()) : backoff.next()
            await onStatus(.retrying(seconds: delay, reason: reason))
            do {
                try await sleep(delay)
            } catch {
                return
            }
        }
    }
}
