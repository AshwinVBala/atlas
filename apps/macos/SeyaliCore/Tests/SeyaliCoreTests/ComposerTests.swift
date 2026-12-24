import XCTest
@testable import SeyaliCore

/// The `/` and `@` menus: fuzzy ranking, when the menu opens, tokens and their mention ranges, and the prompt the
/// engine receives. The catalog fixtures are answers recorded from a real `seyali serve` for a project with a Claude
/// Code command and skill, a Cursor command, a project command, a subagent and a reference, with its paths renamed to
/// `/Users/dev/Projects/demo`.
final class ComposerTests: XCTestCase {
    let base = URL(string: "http://127.0.0.1:41000")!
    let folder = "/Users/dev/Projects/demo"

    // MARK: Fuzzy ranking

    func testRanksWholeNamesThenStartsThenWordsThenScatteredLetters() throws {
        XCTAssertNil(FuzzyMatch.score("xyz", in: "review"))
        XCTAssertEqual(FuzzyMatch.score("", in: "review"), 0)
        let exact = try XCTUnwrap(FuzzyMatch.score("review", in: "review"))
        let prefix = try XCTUnwrap(FuzzyMatch.score("rev", in: "review"))
        let word = try XCTUnwrap(FuzzyMatch.score("rev", in: "code-review"))
        let inside = try XCTUnwrap(FuzzyMatch.score("vie", in: "review"))
        let scattered = try XCTUnwrap(FuzzyMatch.score("rvw", in: "review"))
        XCTAssertGreaterThan(exact, prefix)
        XCTAssertGreaterThan(prefix, word)
        XCTAssertGreaterThan(word, inside)
        XCTAssertGreaterThan(inside, scattered)
        XCTAssertEqual(FuzzyMatch.score("REV", in: "review"), prefix, "case is ignored")
        XCTAssertGreaterThan(try XCTUnwrap(FuzzyMatch.score("auth", path: "src/auth.ts")),
                             try XCTUnwrap(FuzzyMatch.score("auth", path: "author/notes.md")) - 1)
        XCTAssertGreaterThan(try XCTUnwrap(FuzzyMatch.score("auth", path: "src/auth.ts")),
                             try XCTUnwrap(FuzzyMatch.score("auth", path: "docs/oauth-guide.md")))
    }

    // MARK: Opening and closing

    func testSlashOpensOnlyWhenTypedFirst() {
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        type("/", into: &draft, menu: &menu)
        XCTAssertEqual(menu.trigger, .command)
        XCTAssertEqual(menu.query, "")
        type("re", into: &draft, menu: &menu)
        XCTAssertEqual(menu.query, "re")
        type(" ", into: &draft, menu: &menu)
        XCTAssertFalse(menu.isOpen, "a space ends the command name")

        var other = ComposerDraft(text: "fix ")
        var closed = ComposerMenu()
        type("/", into: &other, menu: &closed)
        XCTAssertFalse(closed.isOpen, "a slash inside a sentence is just text")
    }

    func testAtOpensAtAWordStartAndFollowsTheCaret() {
        var draft = ComposerDraft(text: "look at")
        var menu = ComposerMenu()
        type("@", into: &draft, menu: &menu)
        XCTAssertFalse(menu.isOpen, "an @ inside a word, as in an email address, stays text")

        draft = ComposerDraft(text: "look at (")
        type("@", into: &draft, menu: &menu)
        XCTAssertEqual(menu.trigger, .mention)
        XCTAssertEqual(menu.anchor, 9)
        type("sr", into: &draft, menu: &menu)
        XCTAssertEqual(menu.query, "sr")
        XCTAssertEqual(menu.replacedRange, 9..<12)
        menu.update(draft: draft, caret: 3, edit: nil)
        XCTAssertFalse(menu.isOpen, "moving the caret out of the word closes the menu")

        draft = ComposerDraft(text: "")
        type("@", into: &draft, menu: &menu)
        XCTAssertTrue(menu.isOpen)
        backspace(&draft, menu: &menu)
        XCTAssertFalse(menu.isOpen, "deleting the @ closes the menu")
    }

    func testPastedTextNeverOpensTheMenu() {
        var draft = ComposerDraft(text: "see ")
        var menu = ComposerMenu()
        let edit = draft.setText("see @src/auth.ts")
        menu.update(draft: draft, caret: 16, edit: edit)
        XCTAssertFalse(menu.isOpen)
        let slash = draft.setText("/review")
        var other = ComposerMenu()
        other.update(draft: draft, caret: 7, edit: slash)
        XCTAssertFalse(other.isOpen)
    }

    func testEscapeKeepsTheMenuClosedWhileTypingContinues() {
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        type("@", into: &draft, menu: &menu)
        menu.close()
        type("src", into: &draft, menu: &menu)
        XCTAssertFalse(menu.isOpen)
    }

    // MARK: Rows and keys

    func testRowsMoveWrapAndKeepTheHighlight() {
        var menu = openMenu("/")
        let rows = ["a", "b", "c"].map { ComposerSuggestion(kind: .command, name: $0, title: "/" + $0) }
        menu.show(rows, searching: false)
        XCTAssertEqual(menu.selection?.name, "a")
        menu.move(-1)
        XCTAssertEqual(menu.selection?.name, "c", "Up from the first row wraps to the last")
        menu.move(1)
        menu.move(1)
        XCTAssertEqual(menu.selection?.name, "b")
        menu.show([rows[2], rows[1]], searching: false)
        XCTAssertEqual(menu.selection?.name, "b", "the highlighted row stays highlighted when rows change")
        menu.show([], searching: true)
        XCTAssertEqual(menu.emptyText, "Searching…")
        menu.show([], searching: false)
        XCTAssertEqual(menu.emptyText, "No matches")
    }

    func testChoosingACommandWritesItsNameAndRunsWithArguments() {
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        type("/rev", into: &draft, menu: &menu)
        let choice = menu.choose(ComposerSuggestion(kind: .command, name: "review", title: "/review"), in: &draft)
        XCTAssertEqual(draft.text, "/review ")
        XCTAssertEqual(choice.caret, 8)
        XCTAssertNil(choice.action)
        XCTAssertFalse(menu.isOpen)
        XCTAssertTrue(draft.tokens.isEmpty)
        draft.setText("/review the sign in code")
        let catalog = try! recordedCatalog()
        XCTAssertEqual(catalog.command(startingDraft: draft)?.description, "Review the changes for bugs")
        XCTAssertEqual(draft.submission(known: catalog.commandNames, directory: folder),
                       .command(name: "review", arguments: EnginePrompt(text: "the sign in code")))
    }

    func testChoosingAnAppActionRemovesTheTypedText() {
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        type("/ne", into: &draft, menu: &menu)
        let choice = menu.choose(ComposerSuggestion(kind: .action, name: "new", title: "/new"), in: &draft)
        XCTAssertEqual(choice.action, "new")
        XCTAssertEqual(draft.text, "")
    }

    // MARK: Tokens

    func testAFileTokenKeepsItsRangeAsTextBeforeItChanges() throws {
        var draft = ComposerDraft(text: "check  please")
        var menu = ComposerMenu()
        _ = draft.setText("check @ please")
        menu.update(draft: draft, caret: 7, edit: ComposerEdit(location: 6, removed: 0, inserted: "@"))
        XCTAssertTrue(menu.isOpen)
        type("au", into: &draft, menu: &menu, at: 7)
        let choice = menu.choose(ComposerSuggestion(kind: .file, name: "src/auth.ts", title: "src/auth.ts"), in: &draft)
        XCTAssertEqual(draft.text, "check @src/auth.ts please", "whitespace already follows, so none is added")
        XCTAssertEqual(choice.caret, 19)
        XCTAssertEqual(draft.tokens.map(\.range), [6..<18])

        draft.setText("Please check @src/auth.ts please")
        XCTAssertEqual(draft.tokens.map(\.range), [13..<25], "typing before the token moves it")
        draft.setText("Please check @src/auth.ts please now")
        XCTAssertEqual(draft.tokens.map(\.range), [13..<25], "typing after it leaves it")
        draft.setText("😀 Please check @src/auth.ts please now")
        XCTAssertEqual(draft.tokens.first?.start, 16, "an emoji is two UTF-16 code units, as the engine counts")
        draft.setText("😀 Please check @src/aXuth.ts please now")
        XCTAssertTrue(draft.tokens.isEmpty, "typing inside the token turns it back into plain text")
    }

    func testBackspaceIntoATokenRemovesTheWholeToken() throws {
        var draft = ComposerDraft(text: "ask ")
        _ = draft.insertToken(.agent(name: "explore"), text: "@explore", replacing: 4..<4)
        XCTAssertEqual(draft.text, "ask @explore ")
        XCTAssertNil(draft.deletionRange(selection: 13..<13, forward: false), "after the space, Backspace deletes the space")
        let whole = try XCTUnwrap(draft.deletionRange(selection: 12..<12, forward: false))
        XCTAssertEqual(whole, 4..<12)
        XCTAssertEqual(draft.deletionRange(selection: 4..<4, forward: true), 4..<12, "Delete before the token takes it too")
        XCTAssertNil(draft.deletionRange(selection: 4..<4, forward: false), "Backspace before the token deletes the space before it")
        XCTAssertEqual(draft.deletionRange(selection: 2..<6, forward: false), 2..<12, "a selection that cuts into a token takes all of it")
        draft.replace(whole, with: "")
        XCTAssertEqual(draft.text, "ask  ")
        XCTAssertTrue(draft.tokens.isEmpty)
        XCTAssertEqual(draft.submission(known: [], directory: folder), .prompt(EnginePrompt(text: "ask")))
    }

    // MARK: What the engine receives

    func testBuildsThePromptWithEveryMentionMeasuredInTheSentText() throws {
        var draft = ComposerDraft(text: "  ")
        var caret = draft.insertToken(.skill(id: "brand-voice"), text: "/brand-voice", replacing: 2..<2)
        caret = draft.replace(caret..<caret, with: "Check ")
        caret = draft.insertToken(.file(path: "src/auth.ts"), text: "@src/auth.ts", replacing: caret..<caret)
        caret = draft.replace(caret..<caret, with: "and ")
        caret = draft.insertToken(.folder(path: "My Docs/"), text: "@My Docs/", replacing: caret..<caret)
        caret = draft.replace(caret..<caret, with: "with ")
        caret = draft.insertToken(.agent(name: "researcher"), text: "@researcher", replacing: caret..<caret)
        caret = draft.insertToken(.reference(name: "other", path: "/Users/dev/Projects/other-repo"), text: "@other", replacing: caret..<caret)
        draft.replace(caret..<caret, with: "\n")
        XCTAssertEqual(draft.text, "  /brand-voice Check @src/auth.ts and @My Docs/ with @researcher @other \n")

        guard case .prompt(let prompt) = draft.submission(known: ["brand-voice"], directory: folder) else {
            return XCTFail("a skill token at the start is not a command, even when a command has its name")
        }
        let body = try JSONValue.parse(try jsonBody(prompt))
        XCTAssertEqual(body, [
            "text": "/brand-voice Check @src/auth.ts and @My Docs/ with @researcher @other",
            "files": [
                ["uri": "file:///Users/dev/Projects/demo/src/auth.ts", "name": "src/auth.ts",
                 "mention": ["start": 19, "end": 31, "text": "@src/auth.ts"]],
                ["uri": "file:///Users/dev/Projects/demo/My%20Docs/", "name": "My Docs",
                 "mention": ["start": 36, "end": 45, "text": "@My Docs/"]],
                ["uri": "file:///Users/dev/Projects/other-repo/", "name": "other",
                 "mention": ["start": 63, "end": 69, "text": "@other"]],
            ],
            "agents": [["name": "researcher", "mention": ["start": 51, "end": 62, "text": "@researcher"]]],
            "skills": [["id": "brand-voice", "mention": ["start": 0, "end": 12, "text": "/brand-voice"]]],
        ])
    }

    func testCommandArgumentsCarryTheirMentions() async throws {
        var draft = ComposerDraft(text: "/review ")
        draft.insertToken(.file(path: "src/auth.ts"), text: "@src/auth.ts", replacing: 8..<8)
        guard case .command(let name, let arguments) = draft.submission(known: ["review"], directory: folder) else {
            return XCTFail("a typed /review runs the command")
        }
        XCTAssertEqual(name, "review")
        XCTAssertEqual(arguments.text, "@src/auth.ts")
        XCTAssertEqual(arguments.files.first?.mention, EnginePromptMention(start: 0, end: 12, text: "@src/auth.ts"))

        let transport = FakeTransport()
        transport.enqueue(status: 204, json: "")
        transport.enqueue(json: "{\"data\":{}}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        try await client.runCommand(sessionID: "ses_1", name: name, arguments: arguments)
        XCTAssertEqual(transport.recorded[0].bodyJSON, [
            "name": "review", "text": "@src/auth.ts",
            "files": [["uri": "file:///Users/dev/Projects/demo/src/auth.ts", "name": "src/auth.ts",
                       "mention": ["start": 0, "end": 12, "text": "@src/auth.ts"]]],
        ])
        try await client.prompt(sessionID: "ses_1", text: "plain")
        XCTAssertEqual(transport.recorded[1].bodyJSON, ["text": "plain"], "a message with nothing attached sends text alone, as before")
    }

    func testFileAddressesForEveryKindOfFolder() {
        XCTAssertEqual(ComposerDraft.fileURI(directory: "/Users/dev/A & B/", relative: "src/a#b.ts", isDirectory: false),
                       "file:///Users/dev/A%20%26%20B/src/a%23b.ts")
        XCTAssertEqual(ComposerDraft.fileURI(directory: "C:\\Users\\dev\\proj", relative: "src/auth.ts", isDirectory: false),
                       "file:///C:/Users/dev/proj/src/auth.ts")
        XCTAssertEqual(ComposerDraft.fileURI(directory: "/", relative: "etc", isDirectory: true), "file:///etc/")
    }

    // MARK: The engine's lists

    func testReadsTheRecordedCatalogAndSaysWhereThingsCameFrom() throws {
        let catalog = try recordedCatalog(actions: [ComposerAction(name: "new", description: "Start a new session"),
                                                    ComposerAction(name: "review", description: "Shadowed")])
        XCTAssertEqual(catalog.commands.map(\.name), ["init", "review", "goal", "automation", "tidy", "hello"])
        XCTAssertEqual(catalog.actions.map(\.name), ["new"], "an app action never hides an engine command of the same name")

        let all = ComposerSuggestions.commands(query: "", catalog: catalog, model: nil)
        XCTAssertEqual(all.map(\.title), ["/init", "/review", "/goal", "/automation", "/tidy", "/hello",
                                          "/browser", "/brand-voice", "/new"])
        let review = try XCTUnwrap(all.first { $0.name == "review" })
        XCTAssertEqual(review.detail, "Review the changes for bugs")
        XCTAssertEqual(review.source, "from Claude Code")
        XCTAssertEqual(all.first { $0.name == "tidy" }?.source, "from Cursor")
        XCTAssertNil(all.first { $0.name == "hello" }?.source)
        XCTAssertEqual(all.first { $0.name == "brand-voice" }?.source, "from Claude Code")
        XCTAssertEqual(all.first { $0.name == "browser" }?.source, "Built in")
        XCTAssertEqual(review.accessibilityLabel, "Command review, Review the changes for bugs, from Claude Code")

        XCTAssertEqual(ComposerSuggestions.commands(query: "rv", catalog: catalog, model: nil).first?.name, "review")
        XCTAssertEqual(ComposerSuggestions.commands(query: "brand", catalog: catalog, model: nil).map(\.name), ["brand-voice"])
    }

    func testLeavesTheEngineOpencodeSkillOutOfTheMenuButInTheCatalog() throws {
        var catalog = try recordedCatalog()
        XCTAssertTrue(catalog.skills.contains { $0.id == "opencode" }, "the model can still load it")
        XCTAssertEqual(ComposerSuggestions.commands(query: "opencode", catalog: catalog, model: nil).map(\.name), [])
        catalog.skills.append(EngineSkillInfo(id: "opencode", name: "opencode", path: "/Users/dev/Projects/demo/.claude/skills/opencode/SKILL.md"))
        XCTAssertEqual(ComposerSuggestions.commands(query: "opencode", catalog: catalog, model: nil).map(\.source), [nil],
                       "a project's own skill of that name still shows")
    }

    func testPlaceholderNamesTheMenus() {
        XCTAssertEqual(ComposerSuggestions.placeholder, "Describe your task, / for commands, @ for files")
    }

    func testOffersAModelLimitedSkillOnlyToItsModels() throws {
        var catalog = try recordedCatalog()
        catalog.skills.append(EngineSkillInfo(id: "vision-only", name: "vision-only", models: ["paraframes/gpt-5", "qwen3"]))
        let names = { (model: EngineModelRef?) in
            ComposerSuggestions.commands(query: "vision", catalog: catalog, model: model).map(\.name)
        }
        XCTAssertEqual(names(EngineModelRef(providerID: "paraframes", id: "gpt-5")), ["vision-only"])
        XCTAssertEqual(names(EngineModelRef(providerID: "other", id: "qwen3")), ["vision-only"], "a bare model ID matches too")
        XCTAssertEqual(names(EngineModelRef(providerID: "paraframes", id: "qwen3-coder")), [])
        XCTAssertEqual(names(nil), [], "never while no model is chosen")
    }

    func testMentionsListSubagentsReferencesAndFoundFiles() throws {
        let catalog = try recordedCatalog()
        struct Envelope: Decodable { var data: [EngineFileEntry] }
        let found = try JSONDecoder().decode(Envelope.self, from: try Fixture.data("engine-fs-find.json")).data
        let rows = ComposerSuggestions.mentions(query: "", catalog: catalog, files: found)
        XCTAssertEqual(Array(rows.prefix(4).map(\.title)), ["@general", "@explore", "@researcher", "@other"],
                       "subagents that are not hidden, then references; primary agents are not mentioned")
        XCTAssertEqual(rows.first { $0.name == "other" }?.path, "/Users/dev/Projects/other-repo")

        let auth = ComposerSuggestions.mentions(query: "auth", catalog: catalog, files: found)
        XCTAssertEqual(auth.first?.title, "src/auth.ts")
        XCTAssertEqual(auth.first?.detail, "src")
        XCTAssertEqual(auth.first?.kind, .file)
        XCTAssertFalse(auth.contains { $0.name == ".claude/" }, "the engine's loose matches without the letters in order are dropped")

        let research = ComposerSuggestions.mentions(query: "res", catalog: catalog, files: [])
        XCTAssertEqual(research.first?.name, "researcher")
        XCTAssertEqual(research.first?.detail, "Researches a question in the code")
    }

    func testAsksTheEngineForEachList() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("engine-fs-find.json"))
        transport.enqueue(json: "{\"location\":{\"directory\":\"/p\"},\"data\":[{\"path\":\"/\",\"type\":\"directory\"},{\"path\":\"src/\",\"type\":\"directory\"}]}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let found = try await client.findFiles(directory: "/Users/dev/A & B", query: "a b")
        XCTAssertEqual(found.first, EngineFileEntry(path: "src/auth.ts", type: .file))
        XCTAssertEqual(transport.recorded[0].url?.absoluteString,
                       "http://127.0.0.1:41000/api/fs/find?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B&query=a%20b&limit=50")
        let top = try await client.findFiles(directory: "/p", query: "")
        XCTAssertEqual(top.map(\.path), ["src/"], "the folder itself is not offered")
    }

    @MainActor
    func testOnlyTheNewestSearchAnswers() async throws {
        let search = LatestSearch<String>(delayNanoseconds: 20_000_000)
        var delivered: [String] = []
        let done = expectation(description: "answered")
        for query in ["s", "sr", "src"] {
            search.run({ query }, deliver: { result in
                if case .success(let value) = result { delivered.append(value) }
                done.fulfill()
            })
        }
        await fulfillment(of: [done], timeout: 2)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(delivered, ["src"])
    }

    // MARK: Helpers

    private func recordedCatalog(actions: [ComposerAction] = []) throws -> ComposerCatalog {
        struct Commands: Decodable { var data: [EngineCommandInfo] }
        struct Skills: Decodable { var data: [EngineSkillInfo] }
        struct Agents: Decodable { var data: [EngineAgentInfo] }
        struct References: Decodable { var data: [EngineReferenceInfo] }
        let decoder = JSONDecoder()
        return ComposerCatalog(
            commands: try decoder.decode(Commands.self, from: try Fixture.data("engine-command-list.json")).data,
            skills: try decoder.decode(Skills.self, from: try Fixture.data("engine-skill-list.json")).data,
            agents: try decoder.decode(Agents.self, from: try Fixture.data("engine-agent-list.json")).data,
            references: try decoder.decode(References.self, from: try Fixture.data("engine-reference-list.json")).data,
            imported: try decoder.decode(ImportedSetupSummary.self, from: try Fixture.data("engine-imported-commands.json")),
            actions: actions)
    }

    private func openMenu(_ trigger: String) -> ComposerMenu {
        var draft = ComposerDraft()
        var menu = ComposerMenu()
        type(trigger, into: &draft, menu: &menu)
        return menu
    }

    /// Types `text` one character at a time at `position` (the end by default), as a keyboard would.
    private func type(_ text: String, into draft: inout ComposerDraft, menu: inout ComposerMenu, at position: Int? = nil) {
        var caret = position ?? draft.text.utf16.count
        for character in text {
            var units = Array(draft.text.utf16)
            units.insert(contentsOf: Array(String(character).utf16), at: caret)
            let edit = draft.setText(String(decoding: units, as: UTF16.self))
            caret += String(character).utf16.count
            menu.update(draft: draft, caret: caret, edit: edit)
        }
    }

    private func backspace(_ draft: inout ComposerDraft, menu: inout ComposerMenu) {
        var units = Array(draft.text.utf16)
        units.removeLast()
        let edit = draft.setText(String(decoding: units, as: UTF16.self))
        menu.update(draft: draft, caret: units.count, edit: edit)
    }
}
