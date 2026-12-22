import XCTest
@testable import SeyaliCore

final class TranscriptTests: XCTestCase {
    private func events() throws -> [EngineEvent] {
        var parser = SSEParser()
        return parser.feed(try Fixture.data("engine-events.sse")).compactMap { EngineEvent.decode($0.data) }
    }

    func testStreamingEventsBuildTheSameTranscriptAsTheStoredMessages() throws {
        let events = try events()
        let sessionID = try XCTUnwrap(events.first(where: { $0.type == "session.created" })?.sessionID)
        var live = Transcript(sessionID: sessionID)
        var sawRunning = false
        for event in events {
            live.apply(event)
            if live.running { sawRunning = true }
        }
        XCTAssertTrue(sawRunning)
        XCTAssertFalse(live.running)
        XCTAssertNil(live.failure)

        XCTAssertEqual(live.messages.map(\.role), [.user, .assistant, .assistant])
        XCTAssertEqual(live.messages[0].text, "please use a tool")
        let first = live.messages[1]
        XCTAssertEqual(first.parts.map(\.id), ["reasoning-0", "text-0", "tool-call_1"])
        XCTAssertEqual(first.parts[0].kind, .reasoning("Thinking about it."))
        XCTAssertEqual(first.text, "Let me run a command.")
        guard case .tool(let tool) = first.parts[2].kind else { return XCTFail("expected a tool call") }
        XCTAssertEqual(tool.name, "shell")
        XCTAssertEqual(tool.status, .completed)
        XCTAssertEqual(tool.summary, "Print a greeting")
        XCTAssertEqual(tool.input?["command"]?.stringValue, "echo hello-from-tool")
        XCTAssertTrue(tool.output.contains("hello-from-tool"))
        XCTAssertEqual(live.messages[2].text, "Hello **world**.\n\n```swift\nlet x = 1\n```")
        XCTAssertFalse(live.messages.contains(where: \.streaming))
    }

    func testStoredMessagesDecode() throws {
        struct Page: Decodable { var data: [EngineMessage] }
        let page = try JSONDecoder().decode(Page.self, from: try Fixture.data("engine-messages.json"))
        XCTAssertEqual(page.data.count, 4)
        let transcript = Transcript(sessionID: "ses_x", messages: page.data)
        XCTAssertEqual(transcript.messages.map(\.role), [.user, .assistant, .assistant])
        let parts = transcript.messages[1].parts
        XCTAssertEqual(parts.map(\.id), ["reasoning-0", "text-0", "tool-call_1"])
        guard case .tool(let tool) = parts[2].kind else { return XCTFail("expected a tool call") }
        XCTAssertEqual(tool.status, .completed)
        XCTAssertEqual(tool.name, "bash")
        XCTAssertTrue(tool.output.hasPrefix("<tool-repair>"))
        if case .assistant(let assistant) = page.data[1] {
            XCTAssertEqual(assistant.model, EngineModelRef(providerID: "paraframes", id: "mock-model", variant: "default"))
            XCTAssertEqual(assistant.finish, "tool-calls")
            XCTAssertTrue(assistant.completed)
        } else {
            XCTFail("expected an assistant message")
        }
    }

    func testIgnoresOtherSessionsAndRecordsFailures() {
        var transcript = Transcript(sessionID: "ses_a")
        let other = EngineEvent(id: "e1", type: "session.execution.started", data: ["sessionID": "ses_b"])
        XCTAssertFalse(transcript.apply(other))
        XCTAssertFalse(transcript.running)

        transcript.apply(EngineEvent(id: "e2", type: "session.execution.started", data: ["sessionID": "ses_a"]))
        transcript.apply(EngineEvent(id: "e3", type: "session.text.delta",
                                     data: ["sessionID": "ses_a", "assistantMessageID": "msg_1", "ordinal": 0, "delta": "Hi"]))
        XCTAssertEqual(transcript.messages.first?.text, "Hi")
        XCTAssertEqual(transcript.messages.first?.streaming, true)
        transcript.apply(EngineEvent(id: "e4", type: "session.tool.failed",
                                     data: ["sessionID": "ses_a", "assistantMessageID": "msg_1", "id": "call_9",
                                            "error": ["type": "denied", "message": "Blocked by your organization"]]))
        guard case .tool(let tool)? = transcript.messages.first?.parts.last?.kind else { return XCTFail("expected a tool") }
        XCTAssertEqual(tool.status, .failed)
        XCTAssertEqual(tool.error, "Blocked by your organization")
        transcript.apply(EngineEvent(id: "e5", type: "session.execution.failed",
                                     data: ["sessionID": "ses_a", "error": ["type": "provider", "message": "Budget reached"]]))
        XCTAssertFalse(transcript.running)
        XCTAssertEqual(transcript.failure, "Budget reached")
        XCTAssertEqual(transcript.messages.first?.streaming, false)
    }

    func testQueuedUserMessagesAppearOnceAndCanBeWithdrawn() {
        var transcript = Transcript(sessionID: "ses_a")
        let enqueued = EngineEvent(id: "e1", type: "session.inbox.enqueued",
                                   data: ["sessionID": "ses_a", "inboxID": "msg_u", "item": ["type": "user", "payload": ["text": "Do it"]]])
        XCTAssertTrue(transcript.apply(enqueued))
        XCTAssertFalse(transcript.apply(enqueued))
        XCTAssertEqual(transcript.messages.map(\.text), ["Do it"])
        transcript.apply(EngineEvent(id: "e2", type: "session.inbox.cancelled", data: ["sessionID": "ses_a", "inboxID": "msg_u"]))
        XCTAssertTrue(transcript.messages.isEmpty)
    }
}
