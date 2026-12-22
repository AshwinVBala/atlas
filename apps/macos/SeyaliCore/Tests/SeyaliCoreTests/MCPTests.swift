import XCTest
@testable import SeyaliCore

final class MCPTests: XCTestCase {
    let console = URL(string: "https://seyali-admin.internal.paraframes.org")!

    private func artifact() throws -> ConsoleArtifact {
        try XCTUnwrap(try JSONDecoder().decode(ConsoleArtifactList.self, from: try Fixture.data("console-mcp-apps.json")).apps.first)
    }

    func testOpensAnArtifactLikeTheConsolesBrowserPage() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("mcp-initialize.json"))
        transport.enqueue(status: 202, json: "")
        transport.enqueue(data: try Fixture.data("mcp-tools-list.json"))
        transport.enqueue(data: try Fixture.data("mcp-open-app.json"))
        transport.enqueue(data: try Fixture.data("mcp-resources-read.json"))
        let app = try artifact()
        let host = ArtifactHost(client: ConsoleClient(console: console, token: "sey_key", transport: transport).artifactServer(app.connectionId))
        let html = try await host.open(artifact: app)
        XCTAssertTrue(html.hasPrefix("<!doctype html>"))

        let methods = transport.recorded.compactMap { $0.bodyJSON?["method"]?.stringValue }
        XCTAssertEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call", "resources/read"])
        let first = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(first.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/mcp/agent/connections/\(app.connectionId)")
        XCTAssertEqual(first.value(forHTTPHeaderField: "Authorization"), "Bearer sey_key")
        XCTAssertEqual(transport.recorded[3].bodyJSON?["params"], ["name": "open_app", "arguments": ["input": .object([:])]])
        XCTAssertEqual(transport.recorded[4].bodyJSON?["params"]?["uri"]?.stringValue, app.resourceUri)

        let after = host.messagesAfterInitialized()
        XCTAssertEqual(after.map { $0["method"]?.stringValue }, ["ui/notifications/tool-input", "ui/notifications/tool-result"])
        XCTAssertEqual(after[1]["params"]?["structuredContent"]?["appId"]?.stringValue, app.connectionId)
    }

    func testAnswersThePageAndAsksBeforeToolsThatChangeData() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("mcp-initialize.json"))
        transport.enqueue(status: 202, json: "")
        let tools: JSONValue = ["jsonrpc": "2.0", "id": 3, "result": ["tools": [
            ["name": "open_app", "annotations": ["readOnlyHint": true], "_meta": ["ui": ["resourceUri": "ui://x/index.html", "visibility": ["model", "app"]]]],
            ["name": "storage_read", "annotations": ["readOnlyHint": true, "destructiveHint": false], "_meta": ["ui": ["visibility": ["app"]]]],
            ["name": "storage_write", "annotations": ["readOnlyHint": false, "destructiveHint": true], "_meta": ["ui": ["visibility": ["app"]]]],
            ["name": "model_only", "_meta": ["ui": ["visibility": ["model"]]]],
        ]]]
        transport.enqueue(data: try jsonBody(tools))
        transport.enqueue(data: try Fixture.data("mcp-open-app.json"))
        transport.enqueue(data: try Fixture.data("mcp-resources-read.json"))
        transport.enqueue(json: "{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"[]\"}],\"structuredContent\":{\"rows\":[]}}}")
        let host = ArtifactHost(client: ConsoleClient(console: console, token: "sey_key", transport: transport).artifactServer("cob_1"))
        _ = try await host.open(artifact: try artifact())

        let context: JSONValue = ["theme": "dark"]
        let initialized = try await host.answer(method: "ui/initialize", params: ["protocolVersion": "2026-01-26"], hostContext: context) { _ in false }
        XCTAssertEqual(initialized["hostContext"], context)
        XCTAssertEqual(initialized["hostInfo"]?["name"], "Seyali Agent")

        let asked = AskLog()
        let read = try await host.answer(method: "tools/call", params: ["name": "storage_read", "arguments": ["collection": "requests"]], hostContext: context) { name in
            await asked.add(name)
            return false
        }
        XCTAssertEqual(read["structuredContent"]?["rows"], [])
        let askedBeforeWrite = await asked.names
        XCTAssertEqual(askedBeforeWrite, [], "read-only tools run without asking")

        do {
            _ = try await host.answer(method: "tools/call", params: ["name": "storage_write"], hostContext: context) { name in
                await asked.add(name)
                return false
            }
            XCTFail("expected a refusal")
        } catch let error as ArtifactHostError {
            XCTAssertEqual(error.message, "You declined this action.")
        }
        let askedAfterWrite = await asked.names
        XCTAssertEqual(askedAfterWrite, ["storage_write"])

        for (method, name) in [("tools/call", "model_only"), ("tools/call", "missing"), ("ui/open-link", "")] {
            do {
                _ = try await host.answer(method: method, params: ["name": .string(name)], hostContext: context) { _ in true }
                XCTFail("expected a refusal for \(method) \(name)")
            } catch let error as ArtifactHostError {
                XCTAssertTrue([-32602, -32601].contains(error.code))
            }
        }
        XCTAssertEqual(transport.recorded.count, 6, "refused calls never reach the console")
    }

    func testReportsJSONRPCErrorsAndReadsEventStreamBodies() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 404, json: "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32002,\"message\":\"No such artifact\"}}")
        transport.enqueue(json: "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n", headers: ["Content-Type": "text/event-stream"])
        let client = MCPClient(endpoint: console.appendingPathComponent("mcp/agent/connections/cob_1"), token: "sey_key", transport: transport)
        do {
            _ = try await client.call("tools/list", params: [:])
            XCTFail("expected an error")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .mcp(code: -32002, message: "No such artifact"))
        }
        let tools = try await client.listTools()
        XCTAssertEqual(tools, [])
    }

    func testShellEmbedsTheArtifactEscaped() {
        let shell = ArtifactHost.shellHTML(artifactHTML: "<p class=\"x\">A & B</p><script>alert('hi')</script>", title: "Tracker <1>", handlerName: "seyaliHost")
        XCTAssertTrue(shell.contains("srcdoc=\"&lt;p class=&quot;x&quot;&gt;A &amp; B&lt;/p&gt;&lt;script&gt;alert(&#39;hi&#39;)&lt;/script&gt;\""))
        XCTAssertTrue(shell.contains("sandbox=\"allow-scripts\""))
        XCTAssertTrue(shell.contains("window.webkit.messageHandlers[\"seyaliHost\"]"))
        XCTAssertTrue(shell.contains("<title>Tracker &lt;1&gt;</title>"))
        XCTAssertFalse(shell.contains("allow-same-origin"))
    }
}

actor AskLog {
    private(set) var names: [String] = []
    func add(_ name: String) { names.append(name) }
}
