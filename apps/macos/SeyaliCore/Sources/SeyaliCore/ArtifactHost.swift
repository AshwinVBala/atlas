import Foundation

/// An error for the artifact page, as a JSON-RPC error object.
public struct ArtifactHostError: Error, Equatable, Sendable {
    public var code: Int
    public var message: String

    public init(code: Int, message: String) {
        self.code = code
        self.message = message
    }

    public var json: String {
        JSONValue.object(["code": .number(Double(code)), "message": .string(message)]).jsonString()
    }
}

/// The host side of MCP Apps for one artifact, as the console's browser page does it (`src/ui/artifact-host.js`):
/// it opens the artifact over MCP, answers the page's `ui/initialize`, and runs the page's tool calls, asking the person
/// first for any tool that is not read-only. The window only moves messages between the page and this object.
public final class ArtifactHost: @unchecked Sendable {
    public typealias Confirm = @Sendable (_ toolName: String) async -> Bool

    private let client: MCPClient
    private let lock = NSLock()
    private var tools: [MCPTool] = []
    private var opened: JSONValue?

    public init(client: MCPClient) {
        self.client = client
    }

    /// Connects, lists tools, launches the artifact (`open_app`) and reads its page. Returns the page HTML.
    public func open(artifact: ConsoleArtifact) async throws -> String {
        try await client.initialize()
        let listed = try await client.listTools()
        let launch = try await client.callTool(name: artifact.toolName, arguments: ["input": .object([:])])
        if launch["isError"]?.boolValue == true {
            let text = (launch["content"]?.arrayValue ?? []).compactMap { $0["text"]?.stringValue }.joined(separator: "\n")
            throw ArtifactHostError(code: -32000, message: text.isEmpty ? "This artifact could not be opened." : text)
        }
        let uri = listed.first(where: { $0.name == artifact.toolName })?.resourceUri ?? artifact.resourceUri
        let html = try await client.readHTML(uri: uri)
        store(tools: listed, opened: launch)
        return html
    }

    /// Answers one request from the page. `hostContext` describes the window (theme, size, locale).
    public func answer(method: String, params: JSONValue?, hostContext: JSONValue, confirm: Confirm) async throws -> JSONValue {
        switch method {
        case "ui/initialize":
            let requested = params?["protocolVersion"]?.stringValue ?? "2026-01-26"
            return [
                "protocolVersion": .string(requested),
                "hostInfo": ["name": "Seyali Agent", "version": "1.0.0"],
                "hostCapabilities": ["serverTools": .object([:])],
                "hostContext": hostContext,
            ]
        case "ping":
            return .object([:])
        case "tools/call":
            guard let name = params?["name"]?.stringValue else { throw ArtifactHostError(code: -32602, message: "Name the tool to call.") }
            guard let found = tool(named: name), found.visibleToApp else { throw ArtifactHostError(code: -32602, message: "Unknown tool \(name)") }
            if !found.readOnly {
                let allowed = await confirm(name)
                if !allowed { throw ArtifactHostError(code: -32000, message: "You declined this action.") }
            }
            do {
                return try await client.callTool(name: name, arguments: params?["arguments"] ?? .object([:]))
            } catch let error as SeyaliError {
                if case .mcp(let code, let message) = error { throw ArtifactHostError(code: code, message: message) }
                throw ArtifactHostError(code: -32000, message: error.localizedDescription)
            }
        default:
            throw ArtifactHostError(code: -32601, message: "\(method) is not available in Seyali Agent")
        }
    }

    private func store(tools: [MCPTool], opened: JSONValue) {
        lock.lock()
        defer { lock.unlock() }
        self.tools = tools
        self.opened = opened
    }

    private func tool(named name: String) -> MCPTool? {
        lock.lock()
        defer { lock.unlock() }
        return tools.first(where: { $0.name == name })
    }

    /// Messages for the page once it says `ui/notifications/initialized`: the launch input, then its result.
    public func messagesAfterInitialized() -> [JSONValue] {
        lock.lock()
        let launch = opened
        lock.unlock()
        guard let result = launch else { return [] }
        return [
            ["jsonrpc": "2.0", "method": "ui/notifications/tool-input", "params": ["arguments": ["input": .object([:])]]],
            ["jsonrpc": "2.0", "method": "ui/notifications/tool-result", "params": result],
        ]
    }

    /// The window's page: the artifact in a sandboxed frame (scripts only, opaque origin) and a relay that passes the
    /// frame's JSON-RPC messages to the app through `window.webkit.messageHandlers[handlerName]`.
    public static func shellHTML(artifactHTML: String, title: String, handlerName: String) -> String {
        let script = """
        (function () {
          const frame = document.getElementById("artifact");
          const host = window.webkit.messageHandlers[\(JSONValue.string(handlerName).jsonString())];
          function post(message) {
            if (frame.contentWindow) frame.contentWindow.postMessage(Object.assign({ jsonrpc: "2.0" }, message), "*");
          }
          window.addEventListener("message", async function (event) {
            if (event.source !== frame.contentWindow) return;
            const message = event.data;
            if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
            const notification = message.id === undefined || message.id === null;
            try {
              const reply = await host.postMessage(JSON.stringify(message));
              if (notification) {
                const deliveries = reply ? JSON.parse(reply) : [];
                if (Array.isArray(deliveries)) deliveries.forEach(function (item) { post(item); });
                return;
              }
              post({ id: message.id, result: JSON.parse(reply) });
            } catch (error) {
              if (notification) return;
              let code = -32000;
              let text = String((error && error.message) || error);
              try { const parsed = JSON.parse(text); code = parsed.code; text = parsed.message; } catch (ignored) {}
              post({ id: message.id, error: { code: code, message: text } });
            }
          });
        })();
        """
        return """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <title>\(escapeHTML(title))</title>
        <style>html,body{margin:0;padding:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style>
        </head>
        <body>
        <iframe id="artifact" title="\(escapeHTML(title))" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(escapeHTML(artifactHTML))"></iframe>
        <script>\(script)</script>
        </body>
        </html>
        """
    }

    public static func escapeHTML(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }
}
