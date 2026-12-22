import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A tool an MCP server offers.
public struct MCPTool: Hashable, Sendable {
    public var name: String
    public var title: String?
    public var description: String?
    public var readOnly: Bool
    /// Who may call it: `model`, `app`, or both. Empty when the server does not say, which means everyone.
    public var visibility: [String]
    public var resourceUri: String?
    public var raw: JSONValue

    public init(_ raw: JSONValue) {
        self.raw = raw
        name = raw["name"]?.stringValue ?? ""
        title = raw["title"]?.stringValue
        description = raw["description"]?.stringValue
        let annotations = raw["annotations"]
        readOnly = annotations?["readOnlyHint"]?.boolValue == true && annotations?["destructiveHint"]?.boolValue != true
        visibility = raw["_meta"]?["ui"]?["visibility"]?.arrayValue?.compactMap { $0.stringValue } ?? []
        resourceUri = raw["_meta"]?["ui"]?["resourceUri"]?.stringValue ?? raw["_meta"]?["ui/resourceUri"]?.stringValue
    }

    public var visibleToApp: Bool { visibility.isEmpty || visibility.contains("app") }
}

/// JSON-RPC over HTTP POST to one MCP server (the console's artifact servers answer plain JSON, not SSE).
public final class MCPClient: @unchecked Sendable {
    public static let protocolVersion = "2025-06-18"
    public static let htmlMimeType = "text/html;profile=mcp-app"

    public let endpoint: URL
    private let token: String
    private let transport: any HTTPTransport
    private let lock = NSLock()
    private var nextID = 1
    private var sessionID: String?

    public init(endpoint: URL, token: String, transport: any HTTPTransport) {
        self.endpoint = endpoint
        self.token = token
        self.transport = transport
    }

    @discardableResult
    public func initialize(clientName: String = "seyali-agent-mac", clientVersion: String = "0.1.0") async throws -> JSONValue {
        let result = try await call("initialize", params: [
            "protocolVersion": .string(MCPClient.protocolVersion),
            "capabilities": ["extensions": ["io.modelcontextprotocol/ui": ["mimeTypes": [.string(MCPClient.htmlMimeType)]]]],
            "clientInfo": ["name": .string(clientName), "version": .string(clientVersion)],
        ])
        try await notify("notifications/initialized")
        return result
    }

    public func listTools() async throws -> [MCPTool] {
        let result = try await call("tools/list", params: [:])
        return (result["tools"]?.arrayValue ?? []).map(MCPTool.init)
    }

    public func callTool(name: String, arguments: JSONValue) async throws -> JSONValue {
        try await call("tools/call", params: ["name": .string(name), "arguments": arguments])
    }

    /// The HTML of an MCP App resource (`text/html;profile=mcp-app`).
    public func readHTML(uri: String) async throws -> String {
        let result = try await call("resources/read", params: ["uri": .string(uri)])
        let contents = result["contents"]?.arrayValue ?? []
        guard let entry = contents.first(where: { ($0["mimeType"]?.stringValue ?? "").hasPrefix("text/html") }) ?? contents.first else {
            throw SeyaliError.mcp(code: -32002, message: "The artifact has no page.")
        }
        if let text = entry["text"]?.stringValue { return text }
        if let blob = entry["blob"]?.stringValue, let data = Data(base64Encoded: blob), let text = String(data: data, encoding: .utf8) {
            return text
        }
        throw SeyaliError.mcp(code: -32002, message: "The artifact's page is empty.")
    }

    /// One JSON-RPC request. Throws `SeyaliError.mcp` for a JSON-RPC error.
    public func call(_ method: String, params: JSONValue) async throws -> JSONValue {
        let id = takeID()
        let message: JSONValue = ["jsonrpc": "2.0", "id": .number(Double(id)), "method": .string(method), "params": params]
        let (data, response) = try await transport.send(try request(message))
        if let session = response.value(forHTTPHeaderField: "Mcp-Session-Id") { setSession(session) }
        let body = try decodeBody(data, contentType: response.value(forHTTPHeaderField: "Content-Type") ?? "")
        if let error = body?["error"] {
            throw SeyaliError.mcp(code: error["code"]?.intValue ?? -32000, message: error["message"]?.stringValue ?? "The server refused the request.")
        }
        guard (200..<300).contains(response.statusCode) else { throw SeyaliError.from(status: response.statusCode, body: data) }
        guard let result = body?["result"] else { throw SeyaliError.invalidResponse("\(method) returned no result") }
        return result
    }

    public func notify(_ method: String, params: JSONValue? = nil) async throws {
        var message: [String: JSONValue] = ["jsonrpc": "2.0", "method": .string(method)]
        if let params = params { message["params"] = params }
        _ = try await transport.send(try request(.object(message)))
    }

    private func takeID() -> Int {
        lock.lock()
        defer { lock.unlock() }
        let id = nextID
        nextID += 1
        return id
    }

    private func setSession(_ id: String) {
        lock.lock()
        sessionID = id
        lock.unlock()
    }

    private func request(_ message: JSONValue) throws -> URLRequest {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.httpBody = try jsonBody(message)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue(MCPClient.protocolVersion, forHTTPHeaderField: "MCP-Protocol-Version")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        lock.lock()
        let session = sessionID
        lock.unlock()
        if let session = session { request.setValue(session, forHTTPHeaderField: "Mcp-Session-Id") }
        return request
    }

    /// Reads a JSON body, or the last JSON-RPC message of a `text/event-stream` body.
    func decodeBody(_ data: Data, contentType: String) throws -> JSONValue? {
        if data.isEmpty { return nil }
        if contentType.lowercased().contains("text/event-stream") {
            var parser = SSEParser()
            var messages = parser.feed(data)
            messages.append(contentsOf: parser.feed("\n\n"))
            guard let last = messages.last(where: { !$0.data.isEmpty }) else { return nil }
            return try JSONValue.parse(last.data)
        }
        return try? JSONValue.parse(data)
    }
}
