import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

enum Fixture {
    static func data(_ name: String) throws -> Data {
        guard let url = Bundle.module.url(forResource: name, withExtension: nil, subdirectory: "Fixtures") else {
            throw SeyaliError.invalidResponse("Missing fixture \(name)")
        }
        return try Data(contentsOf: url)
    }

    static func text(_ name: String) throws -> String {
        String(decoding: try data(name), as: UTF8.self)
    }
}

/// Records requests and answers each from a queue of canned responses.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
    struct Reply {
        var status: Int
        var body: Data
        var headers: [String: String]
    }

    private let lock = NSLock()
    private var replies: [Reply] = []
    private(set) var requests: [URLRequest] = []

    func enqueue(status: Int = 200, json: String, headers: [String: String] = ["Content-Type": "application/json"]) {
        lock.lock()
        replies.append(Reply(status: status, body: Data(json.utf8), headers: headers))
        lock.unlock()
    }

    func enqueue(status: Int = 200, data: Data, headers: [String: String] = ["Content-Type": "application/json"]) {
        lock.lock()
        replies.append(Reply(status: status, body: data, headers: headers))
        lock.unlock()
    }

    var recorded: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let reply = take(request)
        let response = HTTPURLResponse(url: request.url ?? URL(fileURLWithPath: "/"), statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)
        guard let http = response else { throw SeyaliError.invalidResponse("fake") }
        return (reply.body, http)
    }

    private func take(_ request: URLRequest) -> Reply {
        lock.lock()
        defer { lock.unlock() }
        requests.append(request)
        if replies.isEmpty { return Reply(status: 500, body: Data("{\"error\":\"no_reply\",\"message\":\"no canned reply\"}".utf8), headers: [:]) }
        return replies.removeFirst()
    }
}

extension URLRequest {
    var bodyJSON: JSONValue? {
        guard let body = httpBody else { return nil }
        return try? JSONValue.parse(body)
    }
}
