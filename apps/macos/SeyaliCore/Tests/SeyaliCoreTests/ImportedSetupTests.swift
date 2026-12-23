import XCTest
@testable import SeyaliCore

final class ImportedSetupTests: XCTestCase {
    let base = URL(string: "http://127.0.0.1:41000")!

    /// `engine-imported-setup.json` is the real engine's answer for a folder set up for Claude Code and Cursor.
    func testDecodesTheEnginesSummaryAndAsksAboutTheToolsWaitingForAnAnswer() throws {
        let summary = try JSONDecoder().decode(ImportedSetupSummary.self, from: try Fixture.data("engine-imported-setup.json"))
        XCTAssertEqual(summary.directory, "/Users/dev/Projects/demo")
        XCTAssertEqual(summary.instructions.map(\.status), [.active, .active, .active, .active])
        XCTAssertEqual(summary.instructions[3].kind, .glob)
        XCTAssertEqual(summary.instructions[1].importedBy, "/Users/dev/Projects/demo/CLAUDE.md")
        XCTAssertEqual(summary.servers.map(\.status), [.off, .blocked, .blocked])
        XCTAssertEqual(summary.newServers.map(\.name), ["echo"])
        XCTAssertEqual(summary.serverPrompt, "Found 1 tool from Claude Code: Echo. Turn it on?")
        XCTAssertTrue(summary.servers[0].canToggle)
        XCTAssertFalse(summary.servers[1].canToggle)
        XCTAssertEqual(summary.servers[2].reason, "Your organization only allows tools on its approved servers, and this one is on mcp.tracker.example.net.")
    }

    func testGroupsWhatWasFoundByAgentInPlainLines() throws {
        let summary = try JSONDecoder().decode(ImportedSetupSummary.self, from: try Fixture.data("engine-imported-setup.json"))
        let sources = summary.sources
        XCTAssertEqual(sources.map(\.tool), [.claudeCode, .cursor])
        XCTAssertEqual(sources[0].lines.map(\.title), ["Instructions", "Skills", "Commands", "2 tools"])
        XCTAssertEqual(sources[0].lines.map(\.detail), ["2 instruction files in use", "1 in use", "/fix-issue", "1 off, 1 blocked by your organization"])
        XCTAssertEqual(sources[1].lines.map(\.detail), ["2 instruction files in use", "1 blocked by your organization", "1 rule keeping files away from the agent"])
        XCTAssertEqual(sources[1].lines.map(\.active), [true, false, true])
    }

    func testThePromptNamesEveryToolAndEverySource() {
        let summary = ImportedSetupSummary(directory: "/p", servers: [
            server("github", tools: [.claudeCode, .cursor]),
            server("postgres", tools: [.claudeCode]),
            server("linear", tools: [.cursor]),
            server("notes", tools: [.codex], status: .off, decided: true),
            server("blocked", tools: [.codex], status: .blocked),
        ])
        XCTAssertEqual(summary.serverPrompt, "Found 3 tools from Claude Code and Cursor: GitHub, Postgres, Linear. Turn them on?")
        XCTAssertNil(ImportedSetupSummary(directory: "/p", servers: [server("notes", tools: [.codex], status: .on, decided: true)]).serverPrompt)
        XCTAssertEqual(ImportedSetupSummary.list(["Claude Code", "Cursor", "Codex"]), "Claude Code, Cursor and Codex")
    }

    func testReadableToolNames() {
        XCTAssertEqual(ImportedServer.displayName("github"), "GitHub")
        XCTAssertEqual(ImportedServer.displayName("postgres-local"), "Postgres Local")
        XCTAssertEqual(ImportedServer.displayName("my_docs.server"), "My Docs Server")
        XCTAssertEqual(ImportedServer.displayName("---"), "---")
    }

    func testReadsTheSummaryAndTurnsAServerOnForTheFolder() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("engine-imported-setup.json"))
        transport.enqueue(json: """
        {"id":"e3688607616c7072","name":"echo","tools":["claude-code"],"scope":"project","path":"/Users/dev/Projects/demo/.mcp.json","transport":"local","summary":"node echo.cjs","variables":["ECHO_TOKEN"],"status":"on","decided":true}
        """)
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let summary = try await client.importedSetup(directory: "/Users/dev/A & B")
        XCTAssertEqual(summary.servers.count, 3)
        let updated = try await client.setImportedServer(directory: "/Users/dev/A & B", id: "e3688607616c7072", enabled: true)
        XCTAssertEqual(updated.status, .on)
        XCTAssertTrue(updated.decided)
        XCTAssertEqual(transport.recorded[0].url?.absoluteString,
                       "http://127.0.0.1:41000/api/experimental/config/imported?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B")
        XCTAssertEqual(transport.recorded[1].httpMethod, "PUT")
        XCTAssertEqual(transport.recorded[1].url?.absoluteString,
                       "http://127.0.0.1:41000/api/experimental/config/imported/mcp/e3688607616c7072?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B")
        XCTAssertEqual(transport.recorded[1].bodyJSON, ["enabled": true])
    }

    func testRunsSlashCommandsTheEngineKnows() async throws {
        let known: Set<String> = ["fix-issue", "review"]
        func sent(_ text: String) -> ComposerSubmission { ComposerDraft(text: text).submission(known: known, directory: "/p") }
        XCTAssertEqual(sent("/fix-issue 123 urgent"), .command(name: "fix-issue", arguments: EnginePrompt(text: "123 urgent")))
        XCTAssertEqual(sent("  /review\n"), .command(name: "review", arguments: EnginePrompt(text: "")))
        XCTAssertEqual(sent("/unknown thing"), .prompt(EnginePrompt(text: "/unknown thing")))
        XCTAssertEqual(sent("fix-issue 1"), .prompt(EnginePrompt(text: "fix-issue 1")))
        XCTAssertEqual(sent("/usr/bin/env is a path"), .prompt(EnginePrompt(text: "/usr/bin/env is a path")))

        let transport = FakeTransport()
        transport.enqueue(json: "{\"location\":{\"directory\":\"/p\"},\"data\":[{\"name\":\"fix-issue\",\"description\":\"Fix an issue\"},{\"name\":\"review\"}]}")
        transport.enqueue(status: 204, json: "")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let names = try await client.commands(directory: "/p")
        XCTAssertEqual(names, ["fix-issue", "review"])
        try await client.runCommand(sessionID: "ses_1", name: "fix-issue", arguments: "123")
        XCTAssertEqual(transport.recorded[1].url?.absoluteString, "http://127.0.0.1:41000/api/session/ses_1/command")
        XCTAssertEqual(transport.recorded[1].bodyJSON, ["name": "fix-issue", "text": "123"])
    }

    func testCommandUpdatesAskForTheCommandListAgain() {
        XCTAssertTrue(EngineEvent(id: "1", type: "command.updated", data: .object([:])).changesCommands)
        XCTAssertFalse(EngineEvent(id: "2", type: "model.updated", data: .object([:])).changesCommands)
    }

    private func server(_ name: String, tools: [ImportedTool], status: ImportedServer.Status = .off, decided: Bool = false) -> ImportedServer {
        ImportedServer(id: name, name: name, tools: tools, scope: .project, path: "/p/.mcp.json", transport: .local, summary: name,
                       variables: [], status: status, decided: decided, reason: nil)
    }
}
