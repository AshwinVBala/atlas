import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// Drives the `/` and `@` menus against a real `seyali serve` when `SEYALI_TEST_ENGINE_URL`,
/// `SEYALI_TEST_ENGINE_PASSWORD`, `SEYALI_TEST_COMPOSER_DIRECTORY` and `SEYALI_TEST_MODEL_REQUESTS` are set. The folder
/// holds `src/auth.ts`, a Claude Code command `review` and skill `brand-voice` (whose body contains
/// `SKILL-MARKER-42`), a project command `hello` ("Say hello to $1."), a subagent `researcher` and a reference `other`.
/// The model stand-in is the one `LiveEngineImageTests` describes. Skipped otherwise.
final class LiveComposerTests: XCTestCase {
    func testListsMentionsAndRunsCommandsWithARealEngine() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_ENGINE_URL"], let url = URL(string: address),
              let password = environment["SEYALI_TEST_ENGINE_PASSWORD"], let directory = environment["SEYALI_TEST_COMPOSER_DIRECTORY"],
              let requestsFile = environment["SEYALI_TEST_MODEL_REQUESTS"] else {
            throw XCTSkip("Set SEYALI_TEST_ENGINE_URL, SEYALI_TEST_ENGINE_PASSWORD, SEYALI_TEST_COMPOSER_DIRECTORY and SEYALI_TEST_MODEL_REQUESTS to run")
        }
        let client = EngineClient(baseURL: url, password: password)
        var catalog = ComposerCatalog.empty
        for _ in 0..<40 where catalog.commands.count < 2 || catalog.skills.isEmpty {
            catalog = await client.composerCatalog(directory: directory, actions: [ComposerAction(name: "new", description: "Start a new session")])
            if catalog.commands.count < 2 { try await Task.sleep(nanoseconds: 300_000_000) }
        }
        var model: EngineModel?
        for _ in 0..<40 where model == nil {
            model = try await client.models(directory: directory).first { $0.providerID == ModelCatalog.engineProviderID }
            if model == nil { try await Task.sleep(nanoseconds: 500_000_000) }
        }
        let chosen = try XCTUnwrap(model)

        // The lists the menus show.
        let commands = ComposerSuggestions.commands(query: "", catalog: catalog, model: chosen.ref)
        XCTAssertEqual(commands.first { $0.name == "review" }?.source, "from Claude Code")
        XCTAssertEqual(commands.first { $0.name == "review" }?.detail, "Review the changes for bugs")
        XCTAssertEqual(commands.first { $0.name == "brand-voice" }?.kind, .skill)
        XCTAssertEqual(commands.last?.name, "new")
        let found = try await client.findFiles(directory: directory, query: "auth")
        let mentions = ComposerSuggestions.mentions(query: "", catalog: catalog, files: try await client.findFiles(directory: directory, query: ""))
        XCTAssertTrue(mentions.contains { $0.kind == .agent && $0.name == "researcher" })
        XCTAssertTrue(mentions.contains { $0.kind == .reference && $0.name == "other" })
        XCTAssertFalse(mentions.contains { $0.name == "build" }, "the main agent is not offered")

        // "/brand" + Return, "Check ", "@auth" + Return, "with ", "@res" + Return.
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        func type(_ text: String) {
            for character in text {
                let caret = draft.text.utf16.count
                let edit = draft.setText(draft.text + String(character))
                menu.update(draft: draft, caret: caret + String(character).utf16.count, edit: edit)
            }
        }
        func choose(_ rows: [ComposerSuggestion]) {
            menu.show(rows, searching: false)
            guard let row = menu.selection else { return XCTFail("no row for \(menu.query)") }
            _ = menu.choose(row, in: &draft)
        }
        type("/brand")
        choose(ComposerSuggestions.commands(query: menu.query, catalog: catalog, model: chosen.ref))
        type("Check ")
        type("@auth")
        choose(ComposerSuggestions.mentions(query: menu.query, catalog: catalog, files: found))
        type("with ")
        type("@res")
        choose(ComposerSuggestions.mentions(query: menu.query, catalog: catalog, files: []))
        XCTAssertEqual(draft.text, "/brand-voice Check @src/auth.ts with @researcher ")
        XCTAssertEqual(draft.tokens.map(\.text), ["/brand-voice", "@src/auth.ts", "@researcher"])

        let session = try await client.createSession(directory: directory, title: "Mentions", model: chosen.ref)
        guard case .prompt(let prompt) = draft.submission(known: catalog.commandNames, directory: directory) else {
            return XCTFail("a message, not a command")
        }
        let seen = try await sendAndWait(client, session: session.id, requestsFile: requestsFile) {
            try await client.prompt(sessionID: session.id, prompt)
        }
        XCTAssertTrue(seen.contains("SKILL-MARKER-42"), "the skill's instructions reach the model")
        XCTAssertTrue(seen.contains("Attached file: src/auth.ts"), "the file is attached under its path")
        XCTAssertTrue(seen.contains("token-for-"), "with its contents")
        XCTAssertTrue(seen.contains("Check @src/auth.ts with @researcher"), "the text keeps the mentions")
        let stored = try await client.messages(sessionID: session.id)
        guard case .user(let user)? = stored.first(where: { if case .user = $0 { return true }; return false }) else {
            return XCTFail("the message is stored")
        }
        XCTAssertEqual(user.text, "/brand-voice Check @src/auth.ts with @researcher")

        // "/hel" + Return, then the argument, then Return runs the command.
        draft = ComposerDraft()
        type("/hel")
        choose(ComposerSuggestions.commands(query: menu.query, catalog: catalog, model: chosen.ref))
        XCTAssertEqual(draft.text, "/hello ")
        type("Ada")
        guard case .command(let name, let arguments) = draft.submission(known: catalog.commandNames, directory: directory) else {
            return XCTFail("a command")
        }
        let ran = try await sendAndWait(client, session: session.id, requestsFile: requestsFile) {
            try await client.runCommand(sessionID: session.id, name: name, arguments: arguments)
        }
        XCTAssertTrue(ran.contains("Say hello to Ada."), "the command's template filled with the argument reaches the model")
        try await client.delete(sessionID: session.id)
    }

    /// Runs `send`, waits for the session to finish the turn and returns the model requests made meanwhile.
    private func sendAndWait(_ client: EngineClient, session: String, requestsFile: String, _ send: () async throws -> Void) async throws -> String {
        let before = (try? String(contentsOfFile: requestsFile, encoding: .utf8))?.split(separator: "\n").count ?? 0
        try await send()
        let deadline = Date().addingTimeInterval(60)
        var started = false
        while Date() < deadline {
            let lines = (try? String(contentsOfFile: requestsFile, encoding: .utf8))?.split(separator: "\n").count ?? 0
            if lines > before { started = true }
            if started, try await client.session(id: session).isBusy == false { break }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        let lines = (try String(contentsOfFile: requestsFile, encoding: .utf8)).split(separator: "\n")
        XCTAssertGreaterThan(lines.count, before, "the model was called")
        return lines.dropFirst(before).joined(separator: "\n")
    }
}
