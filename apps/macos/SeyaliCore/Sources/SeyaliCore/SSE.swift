import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One server-sent event.
public struct SSEMessage: Equatable, Sendable {
    public var event: String?
    public var id: String?
    public var data: String

    public init(event: String? = nil, id: String? = nil, data: String) {
        self.event = event
        self.id = id
        self.data = data
    }
}

/// Incremental parser for `text/event-stream` (WHATWG rules): feed it bytes as they arrive and it returns each
/// complete event. Handles `\n`, `\r\n` and `\r` line ends, comment lines, multi-line `data`, and chunks that split
/// a line or a multi-byte character.
public struct SSEParser: Sendable {
    private var buffer = Data()
    private var dataLines: [String] = []
    private var event: String?
    private var id: String?
    private var sawCarriageReturn = false

    public init() {}

    public mutating func feed(_ chunk: Data) -> [SSEMessage] {
        var messages: [SSEMessage] = []
        for byte in chunk {
            if sawCarriageReturn {
                sawCarriageReturn = false
                if byte == 0x0A { continue }
            }
            if byte == 0x0A || byte == 0x0D {
                if byte == 0x0D { sawCarriageReturn = true }
                let line = String(decoding: buffer, as: UTF8.self)
                buffer.removeAll(keepingCapacity: true)
                if let message = process(line: line) { messages.append(message) }
            } else {
                buffer.append(byte)
            }
        }
        return messages
    }

    public mutating func feed(_ text: String) -> [SSEMessage] {
        feed(Data(text.utf8))
    }

    /// Ends the stream. A trailing event without its blank line is dropped, as the spec says.
    public mutating func finish() {
        buffer.removeAll()
        dataLines.removeAll()
        event = nil
        id = nil
    }

    private mutating func process(line: String) -> SSEMessage? {
        if line.isEmpty {
            defer {
                dataLines.removeAll()
                event = nil
            }
            guard !dataLines.isEmpty else { return nil }
            return SSEMessage(event: event, id: id, data: dataLines.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil }
        let field: Substring
        var value: Substring
        if let colon = line.firstIndex(of: ":") {
            field = line[line.startIndex..<colon]
            value = line[line.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = Substring(line)
            value = ""
        }
        switch field {
        case "data": dataLines.append(String(value))
        case "event": event = String(value)
        case "id": id = String(value)
        default: break
        }
        return nil
    }
}

/// Streams a `text/event-stream` response with `URLSessionDataDelegate`, which works on macOS and Linux alike.
public final class SSEConnection: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var parser = SSEParser()
    private var continuation: AsyncThrowingStream<SSEMessage, Error>.Continuation?
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var statusError: Error?

    public override init() {}

    /// Opens the stream. It ends when the server closes it, the request fails, or `cancel()` is called.
    public func messages(for request: URLRequest, configuration: URLSessionConfiguration = .ephemeral) -> AsyncThrowingStream<SSEMessage, Error> {
        AsyncThrowingStream { continuation in
            self.lock.lock()
            self.continuation = continuation
            let config = configuration
            config.timeoutIntervalForRequest = 24 * 60 * 60
            config.timeoutIntervalForResource = 7 * 24 * 60 * 60
            let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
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

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                           completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            lock.lock()
            statusError = SeyaliError.http(status: http.statusCode, code: nil, message: "The event stream answered with status \(http.statusCode).")
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        let messages = parser.feed(data)
        let continuation = self.continuation
        lock.unlock()
        for message in messages { continuation?.yield(message) }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let continuation = self.continuation
        let failure = statusError ?? error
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
