import XCTest
@testable import SeyaliCore

final class ChatTurnsTests: XCTestCase {
    private func storedTranscript() throws -> Transcript {
        struct Page: Decodable { var data: [EngineMessage] }
        let page = try JSONDecoder().decode(Page.self, from: try Fixture.data("engine-messages.json"))
        return Transcript(sessionID: "ses_x", messages: page.data)
    }

    func testStepsFoldIntoOneTurnWithTheReplyAfterThem() throws {
        let turns = ChatTurn.turns(try storedTranscript().messages)
        XCTAssertEqual(turns.count, 2)
        guard case .user(let user) = turns[0].kind else { return XCTFail("expected the person's message first") }
        XCTAssertEqual(user.text, "please use a tool")
        XCTAssertEqual(user.created, 1797960793101)
        guard case .agent(let agent) = turns[1].kind else { return XCTFail("expected the agent's turn") }
        XCTAssertEqual(agent.steps.count, 3)
        XCTAssertEqual(agent.toolCount, 1)
        XCTAssertEqual(agent.replyText, "Hello **world**.\n\n```swift\nlet x = 1\n```")
        XCTAssertEqual(agent.started, 1797960793119)
        XCTAssertEqual(agent.finished, 1797960793293)
        XCTAssertEqual(try XCTUnwrap(agent.duration), 0.174, accuracy: 0.0001)
        XCTAssertEqual(agent.model, EngineModelRef(providerID: "paraframes", id: "mock-model", variant: "default"))
        XCTAssertFalse(agent.streaming)
    }

    func testStreamedEventsCarryTheirTimes() throws {
        var parser = SSEParser()
        let events = parser.feed(try Fixture.data("engine-events.sse")).compactMap { EngineEvent.decode($0.data) }
        let sessionID = try XCTUnwrap(events.first(where: { $0.type == "session.created" })?.sessionID)
        var live = Transcript(sessionID: sessionID)
        for event in events { live.apply(event) }
        let turns = ChatTurn.turns(live.messages)
        guard case .agent(let agent) = turns.last?.kind else { return XCTFail("expected the agent's turn") }
        XCTAssertNotNil(agent.started)
        XCTAssertNotNil(agent.duration)
        XCTAssertNotNil(live.messages.first?.created)
    }

    func testAFailedAttemptKeepsItsErrorAndALaterAttemptStartsANewTurn() {
        let ask = TranscriptMessage(id: "u1", role: .user, parts: [TranscriptPart(id: "text-0", kind: .text("Tidy the CSS"))],
                                    error: nil, streaming: false)
        let failed = TranscriptMessage(id: "a1", role: .assistant, parts: [], error: "function tools conflict", streaming: false)
        let retry = TranscriptMessage(id: "a2", role: .assistant, parts: [TranscriptPart(id: "text-0", kind: .text("Working on it."))],
                                      error: nil, streaming: true)
        let turns = ChatTurn.turns([ask, failed, retry])
        XCTAssertEqual(turns.map(\.id), ["u1", "a1", "a2"])
        guard case .agent(let first) = turns[1].kind, case .agent(let second) = turns[2].kind else {
            return XCTFail("expected two agent turns")
        }
        XCTAssertEqual(first.errors, ["function tools conflict"])
        XCTAssertTrue(second.errors.isEmpty, "the newer attempt shows no stale error")
        XCTAssertTrue(second.streaming)
    }

    func testAReplyWithoutStepsHasNoFoldedSteps() {
        let message = TranscriptMessage(id: "m1", role: .assistant, parts: [TranscriptPart(id: "text-0", kind: .text("Hi."))],
                                        error: nil, streaming: false)
        let agent = AgentTurn(messages: [message])
        XCTAssertTrue(agent.steps.isEmpty)
        XCTAssertEqual(agent.replyText, "Hi.")
        XCTAssertNil(agent.duration)
    }

    func testDurationsAndAges() {
        XCTAssertEqual(ChatTurn.formatDuration(0.74), "0.7s")
        XCTAssertEqual(ChatTurn.formatDuration(12.4), "12s")
        XCTAssertEqual(ChatTurn.formatDuration(79), "1m 19s")
        XCTAssertEqual(ChatTurn.formatDuration(120), "2m")
        XCTAssertEqual(ChatTurn.formatDuration(7500), "2h 5m")
        let now = 1_800_000_000_000.0
        XCTAssertEqual(ChatTurn.relativeAge(of: now - 200, now: now), "1s")
        XCTAssertEqual(ChatTurn.relativeAge(of: now - 125_000, now: now), "2m")
        XCTAssertEqual(ChatTurn.relativeAge(of: now - 3 * 3_600_000, now: now), "3h")
        XCTAssertEqual(ChatTurn.relativeAge(of: now - 2 * 86_400_000, now: now), "2d")
    }

    func testToolSentences() {
        func activity(_ name: String, _ input: JSONValue, _ status: ToolActivity.Status = .completed) -> ToolSentence {
            ToolActivity(callID: "c", name: name, status: status, input: input, rawInput: "", output: "", error: nil).sentence
        }
        XCTAssertEqual(activity("shell", ["command": "echo hi", "description": "Say hi"]), ToolSentence(verb: "Ran", detail: "echo hi", isCode: true))
        XCTAssertEqual(activity("read", ["filePath": "/Users/dev/notes/plan.md"], .running), ToolSentence(verb: "Reading", detail: "plan.md", isCode: true))
        XCTAssertEqual(activity("edit", ["filePath": "/tmp/a.txt"], .failed), ToolSentence(verb: "Couldn't edit", detail: "a.txt", isCode: true))
        XCTAssertEqual(activity("todowrite", [:]).verb, "Updated the plan")
        XCTAssertEqual(activity("lookup_customer", [:]), ToolSentence(verb: "Used", detail: "lookup customer", isCode: false))
    }
}
