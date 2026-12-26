import XCTest
@testable import SeyaliCore

/// The iPhone chat's pure rules: tool steps in plain words, the scroll anchor, what VoiceOver and haptics signal, the
/// new-session suggestions, the drawer's Recents, and the model sent with a follow-up.
final class PhoneChatTests: XCTestCase {
    private func shell(_ command: String, _ status: ToolActivity.Status) -> ToolActivity {
        ToolActivity(callID: "c1", name: "bash", status: status, input: ["command": .string(command)], rawInput: command, output: "", error: nil)
    }

    private func tool(_ name: String, _ input: JSONValue, _ status: ToolActivity.Status) -> TranscriptPart {
        TranscriptPart(id: "tool-\(name)", kind: .tool(ToolActivity(callID: name, name: name, status: status, input: input,
                                                                     rawInput: "", output: "", error: nil)))
    }

    // MARK: Tool steps

    func testWellKnownCommandsAreNamedByWhatTheyDo() {
        XCTAssertEqual(shell("pnpm test", .running).stepLine, "Running the tests")
        XCTAssertEqual(shell("cd apps/web && npm run test:unit", .completed).stepLine, "Ran the tests")
        XCTAssertEqual(shell("CI=1 swift test --filter Chat", .failed).stepLine, "Couldn't run the tests")
        XCTAssertEqual(shell("python -m pytest -q", .running).stepLine, "Running the tests")
        XCTAssertEqual(shell("npx vitest run", .running).stepLine, "Running the tests")
        XCTAssertEqual(shell("cargo build --release", .running).stepLine, "Building the project")
        XCTAssertEqual(shell("pnpm install", .completed).stepLine, "Installed dependencies")
        XCTAssertEqual(shell("git diff --stat", .running).stepLine, "Looking at the changes")
        XCTAssertEqual(shell("git commit -m 'Fix'", .completed).stepLine, "Committed the changes")
        XCTAssertEqual(shell("eslint src", .running).stepLine, "Checking the code style")
    }

    func testOtherCommandsAndToolsKeepTheirOwnSentence() {
        XCTAssertEqual(shell("ls -la", .running).stepLine, "Running ls -la")
        XCTAssertEqual(shell("npm run dev", .completed).stepSentence, ToolSentence(verb: "Ran", detail: "npm run dev", isCode: true))
        let edit = ToolActivity(callID: "e", name: "edit", status: .running, input: ["filePath": "/repo/src/auth.ts"], rawInput: "",
                                output: "", error: nil)
        XCTAssertEqual(edit.stepLine, "Editing auth.ts")
    }

    func testTheLiveActivityNamesTheStepNeverThinking() {
        let reading = AgentTurn(messages: [TranscriptMessage(id: "a", role: .assistant, parts: [
            TranscriptPart(id: "reasoning-0", kind: .reasoning("Let me look")),
            tool("read", ["filePath": "/repo/README.md"], .running),
        ], error: nil, streaming: true)])
        XCTAssertEqual(reading.liveActivity, "Reading README.md")

        let planning = AgentTurn(messages: [TranscriptMessage(id: "a", role: .assistant, parts: [
            tool("bash", ["command": "pnpm test"], .completed),
            TranscriptPart(id: "reasoning-0", kind: .reasoning("The failure is in auth")),
        ], error: nil, streaming: true)])
        XCTAssertEqual(planning.liveActivity, "Planning the next step")

        let empty = AgentTurn(messages: [TranscriptMessage(id: "a", role: .assistant, parts: [], error: nil, streaming: true)])
        XCTAssertNil(empty.liveActivity, "before the first step the chat shows its dots")

        let replying = AgentTurn(messages: [TranscriptMessage(id: "a", role: .assistant, parts: [
            tool("bash", ["command": "pnpm test"], .completed),
            TranscriptPart(id: "text-0", kind: .text("All green.")),
        ], error: nil, streaming: true)])
        XCTAssertNil(replying.liveActivity, "the reply grows in place")
    }

    func testAFinishedTurnFoldsIntoWorkedForAndItsSteps() {
        var message = TranscriptMessage(id: "a", role: .assistant, parts: [
            tool("bash", ["command": "pnpm test"], .completed),
            tool("edit", ["filePath": "auth.ts"], .completed),
            TranscriptPart(id: "text-0", kind: .text("Fixed.")),
        ], error: nil, streaming: false)
        message.created = 1_000
        message.completed = 1_000 + 465_000
        XCTAssertEqual(AgentTurn(messages: [message]).foldedSummary, "Worked for 7m 45s · 2 steps")
        message.completed = nil
        message.parts = [tool("bash", ["command": "ls"], .completed)]
        XCTAssertEqual(AgentTurn(messages: [message]).foldedSummary, "Worked · 1 step")
    }

    // MARK: Scroll anchor

    func testFollowsNewContentOnlyAtTheBottom() {
        var anchor = ThreadScrollAnchor()
        XCTAssertEqual(anchor.appeared(), .scrollToBottom(animated: false))
        XCTAssertEqual(anchor.contentChanged(), .scrollToBottom(animated: true))
        anchor.scrolled(distanceFromBottom: 300)
        XCTAssertTrue(anchor.pinned, "the anchor's own animated scroll is not the person leaving the bottom")
        anchor.scrolled(distanceFromBottom: 0)

        anchor.touched()
        anchor.scrolled(distanceFromBottom: 600)
        XCTAssertFalse(anchor.pinned)
        XCTAssertFalse(anchor.showsJumpButton, "nothing new arrived yet")
        XCTAssertEqual(anchor.contentChanged(), .none, "a person reading earlier messages is not moved")
        XCTAssertTrue(anchor.showsJumpButton)

        XCTAssertEqual(anchor.jumpToBottom(), .scrollToBottom(animated: true))
        XCTAssertTrue(anchor.pinned)
        XCTAssertFalse(anchor.showsJumpButton)
        anchor.scrolled(distanceFromBottom: 200)
        XCTAssertTrue(anchor.pinned, "the jump's own scroll")
    }

    func testScrollingBackDownByHandFollowsAgain() {
        var anchor = ThreadScrollAnchor()
        _ = anchor.appeared()
        anchor.scrolled(distanceFromBottom: 0)
        anchor.touched()
        anchor.scrolled(distanceFromBottom: 500)
        _ = anchor.contentChanged()
        XCTAssertTrue(anchor.showsJumpButton)
        anchor.scrolled(distanceFromBottom: 30)
        XCTAssertTrue(anchor.pinned)
        XCTAssertFalse(anchor.showsJumpButton)
        XCTAssertEqual(anchor.contentChanged(), .scrollToBottom(animated: true))
    }

    func testTouchingTheThreadDuringTheAnchorsScrollHandsItToThePerson() {
        var anchor = ThreadScrollAnchor()
        _ = anchor.appeared()
        _ = anchor.contentChanged()
        anchor.touched()
        anchor.scrolled(distanceFromBottom: 400)
        XCTAssertFalse(anchor.pinned)
    }

    // MARK: Signals

    func testSignalsWorkingOnceAndTheFinishedReplyOnce() {
        let idle = ThreadSnapshot(working: false, replyID: "t1", reply: "Old reply")
        let working = ThreadSnapshot(working: true, replyID: nil)
        XCTAssertEqual(ThreadSignal.between(nil, working), [], "opening a session reads nothing aloud")
        XCTAssertEqual(ThreadSignal.between(idle, working), [.started])
        XCTAssertEqual(ThreadSignal.between(working, working), [], "never per token")
        let done = ThreadSnapshot(working: false, replyID: "t2", reply: "All tests pass.")
        XCTAssertEqual(ThreadSignal.between(working, done), [.finished(reply: "All tests pass.")])
        XCTAssertEqual(ThreadSignal.between(done, done), [])
    }

    func testAReplyThatArrivesAfterTheTurnEndedIsSaidOnceWithOneHaptic() {
        let working = ThreadSnapshot(working: true, replyID: "t1", reply: "Old reply")
        let stopped = ThreadSnapshot(working: false, replyID: "t1", reply: "Old reply")
        XCTAssertEqual(ThreadSignal.between(working, stopped), [.finished(reply: "")], "the state arrives before the text")
        let replied = ThreadSnapshot(working: false, replyID: "t2", reply: "Done.")
        XCTAssertEqual(ThreadSignal.between(stopped, replied), [.reply("Done.")])
    }

    func testNothingIsSaidWhileTheFirstPageLoads() {
        let loading = ThreadSnapshot(loaded: false, working: false)
        let history = ThreadSnapshot(working: false, replyID: "t9", reply: "An old reply", pendingRequest: "per_1")
        XCTAssertEqual(ThreadSignal.between(loading, history), [])
    }

    func testSignalsAnApprovalAndAnErrorOnce() {
        let working = ThreadSnapshot(working: true)
        let waiting = ThreadSnapshot(working: false, pendingRequest: "per_1")
        XCTAssertEqual(ThreadSignal.between(working, waiting), [.needsPerson], "waiting for approval is not finishing")
        XCTAssertEqual(ThreadSignal.between(waiting, waiting), [])
        let failed = ThreadSnapshot(working: false, error: "The model's provider is unavailable.")
        XCTAssertEqual(ThreadSignal.between(working, failed), [.failed("The model's provider is unavailable.")])
    }

    func testTheSnapshotTakesTheLastFinishedReply() {
        let user = TranscriptMessage(id: "u", role: .user, parts: [TranscriptPart(id: "text", kind: .text("Hi"))], error: nil, streaming: false)
        let reply = TranscriptMessage(id: "a", role: .assistant, parts: [TranscriptPart(id: "text-0", kind: .text("Hello."))],
                                      error: nil, streaming: false)
        let turns = ChatTurn.turns([user, reply])
        XCTAssertEqual(ThreadSnapshot.of(turns: turns, status: "idle", pendingRequest: nil, error: nil),
                       ThreadSnapshot(working: false, replyID: "a", reply: "Hello."))
        XCTAssertEqual(ThreadSnapshot.of(turns: turns, status: "running", pendingRequest: nil, error: nil), ThreadSnapshot(working: true))
    }

    // MARK: New session

    func testSuggestionsOfferTheSecurityReportOnlyWithCyberAccess() {
        XCTAssertEqual(NewSessionSuggestions.suggestions(cyber: true).map(\.title),
                       ["Review my latest changes", "Run the tests and fix failures", "Explain this project", "Write a security report"])
        let plain = NewSessionSuggestions.suggestions(cyber: false).map(\.title)
        XCTAssertEqual(plain.count, 4)
        XCTAssertFalse(plain.contains("Write a security report"))
    }

    func testGreetsByFirstNameOnlyWhenTheProfileHasOne() {
        XCTAssertEqual(NewSessionSuggestions.greeting(name: "Pat Example"), "What should we work on, Pat?")
        XCTAssertEqual(NewSessionSuggestions.greeting(name: "dev@paraframes.org"), "What should we work on?")
        XCTAssertEqual(NewSessionSuggestions.greeting(name: "  "), "What should we work on?")
        XCTAssertEqual(NewSessionSuggestions.greeting(name: nil), "What should we work on?")
    }

    func testReadsCyberAccessFromMe() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(ConsoleMe.self, from: try Fixture.data("console-me.json"))
        XCTAssertFalse(old.hasCyberAccess, "an older console says nothing, which is no access")
        let me = try decoder.decode(ConsoleMe.self, from: Data("""
        {"user":{"id":"mem_1","email":"pat@example.org","name":"Pat Example"},"session":{"activeOrganizationId":"org_1"},"capabilities":{"cyber":true}}
        """.utf8))
        XCTAssertTrue(me.hasCyberAccess)
    }

    // MARK: Drawer

    func testRecentsAreNewestFirstWithOneDotEach() throws {
        let state = ControllerState(try JSONDecoder().decode(ControllerSessionList.self, from: try Fixture.data("controller-sessions.json")))
        let recents = state.recents
        XCTAssertEqual(recents.map(\.state), ["error", "starting", "waiting", "waiting", "idle"])
        XCTAssertEqual(recents.map { state.dot(for: $0) }, [.failed, .running, .waiting, .waiting, .done])
    }

    func testACloudSessionShowsAsInTheCloudUnlessItWaits() throws {
        let list = try JSONDecoder().decode(ControllerSessionList.self, from: Data("""
        {"computers":[{"computerId":"seyali-cloud-1","label":"Cloud","platform":null,"kind":"cloud","online":true,"effectiveAccess":"all"}],
         "sessions":[
          {"key":"srf_a","sessionRef":"srf_a","computerId":"seyali-cloud-1","title":"Run","origin":"desktop","reach":"reachable","state":"running","updatedAt":"2026-12-22T20:00:00.000Z"},
          {"key":"srf_b","sessionRef":"srf_b","computerId":"seyali-cloud-1","title":"Ask","origin":"desktop","reach":"reachable","state":"waiting","waitingFor":"permission","updatedAt":"2026-12-22T19:00:00.000Z"}
         ]}
        """.utf8))
        let state = ControllerState(list)
        XCTAssertEqual(state.recents.map { state.dot(for: $0) }, [.inCloud, .waiting])
    }

    // MARK: Follow-up model

    func testAFollowUpCanSwitchTheSessionsModel() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("controller-send.json"))
        let phone = ControllerClient(console: URL(string: "https://console.example.org")!, token: "sey_phone", transport: transport)
        _ = try await phone.send(.sessionRef("srf_1"), prompt: "Try again with the bigger model", messageId: "msg_1",
                                 model: ControllerModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"))
        XCTAssertEqual(transport.recorded.first?.bodyJSON, [
            "sessionRef": "srf_1", "prompt": "Try again with the bigger model", "messageId": "msg_1",
            "model": ["providerId": "lpr_seyali", "modelId": "qwen-coder", "variant": nil], "waitMs": 10_000,
        ])
    }
}
