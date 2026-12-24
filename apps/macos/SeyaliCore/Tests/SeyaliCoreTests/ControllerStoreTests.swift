import XCTest
@testable import SeyaliCore

final class ControllerStoreTests: XCTestCase {
    func session(_ json: String) throws -> ControllerSession {
        try JSONDecoder().decode(ControllerSession.self, from: Data(json.utf8))
    }

    func page(_ json: String) throws -> ControllerReadResult {
        try JSONDecoder().decode(ControllerReadResult.self, from: Data(json.utf8))
    }

    func list() throws -> ControllerSessionList {
        try JSONDecoder().decode(ControllerSessionList.self, from: try Fixture.data("controller-sessions.json"))
    }

    func testGroupsSessionsByComputerAndCountsWhatWaitsOnThePerson() throws {
        let state = ControllerState(try list())
        XCTAssertEqual(state.groups.map(\.computer.label), ["Dev's MacBook Pro", "Dev's PC"])
        XCTAssertEqual(state.groups[0].sessions.count, 5)
        XCTAssertEqual(state.groups[1].sessions.count, 0)
        XCTAssertEqual(state.waitingCount, 2)
        XCTAssertEqual(state.computersTakingTasks.map(\.label), ["Dev's MacBook Pro"])
    }

    func testAStartedSessionTakesOverItsStartingRow() throws {
        var state = ControllerState(try list())
        let starting = try XCTUnwrap(state.sessions.first { $0.key.hasPrefix("command:") })
        let commandId = try XCTUnwrap(starting.commandId)
        let started = try session("""
        {"key":"srf_started","sessionRef":"srf_started","computerId":"\(starting.computerId)","title":"Broken links","origin":"remote",
         "reach":"reachable","commandId":"\(commandId)","state":"running","latestStep":"Read index.html","updatedAt":"2026-12-22T21:00:00.000Z"}
        """)
        state.apply(.session(started, tail: nil))
        XCTAssertNil(state.sessions.first { $0.key == starting.key })
        XCTAssertEqual(state.session(key: starting.key)?.key, "srf_started", "a screen opened on the starting row follows the session")
        XCTAssertEqual(state.groups[0].sessions.first?.key, "srf_started", "the newest session comes first")
        XCTAssertEqual(state.sessions.count, 5)
    }

    func testAFailedStartShowsAsAnError() throws {
        var state = ControllerState(try list())
        let starting = try XCTUnwrap(state.sessions.first { $0.key.hasPrefix("command:") })
        let failed = try JSONDecoder().decode(ControllerCommand.self, from: Data("""
        {"target":"desktop","commandId":"\(starting.commandId ?? "")","kind":"create","state":"failed","computerId":"\(starting.computerId)",
         "workspaceId":null,"sessionId":null,"sessionRef":null,"expiresAt":null,
         "error":{"code":"workspace_unavailable","message":"The selected workspace is not available on this desktop.","retryable":false}}
        """.utf8))
        state.apply(.command(failed))
        let row = try XCTUnwrap(state.session(key: starting.key))
        XCTAssertEqual(row.status, .failed)
        XCTAssertEqual(row.error?.code, "workspace_unavailable")
    }

    func testComputerEventsAndSnapshotsReplaceWhatTheyName() throws {
        var state = ControllerState(try list())
        var pc = try XCTUnwrap(state.computers.last)
        pc.online = true
        state.apply(.computer(pc))
        XCTAssertEqual(state.computersTakingTasks.count, 2)
        state.apply(.snapshot(ControllerSessionList(computers: [], sessions: [])))
        XCTAssertTrue(state.groups.isEmpty)
        XCTAssertEqual(state.waitingCount, 0)
    }

    func testTheConversationMergesPagesAndFoldsStepsLikeTheMacApp() throws {
        let tail = try XCTUnwrap(JSONDecoder().decode(ControllerTail.self, from: try Fixture.data("controller-tail.json")).tail)
        var conversation = ControllerConversation()
        conversation.applyNewest(tail)
        XCTAssertEqual(conversation.olderCursor, "c_3")
        let turns = ChatTurn.turns(conversation.transcript)
        XCTAssertEqual(turns.count, 2)
        guard case .user(let user) = turns[0].kind, case .agent(let agent) = turns[1].kind else { return XCTFail("a user turn and an agent turn") }
        XCTAssertEqual(user.text, "Draft the launch email\nKeep it short")
        XCTAssertEqual(agent.replyText, "")
        XCTAssertEqual(agent.toolCount, 2)
        let sentences = agent.steps.compactMap { part -> String? in
            if case .tool(let activity) = part.kind { return activity.sentence.verb + " " + activity.sentence.detail }
            return nil
        }
        XCTAssertEqual(sentences, ["Read notes.md", "Running npm test"])

        let older = try page("""
        {"status":"waiting","messageCount":5,"from":"end","nextCursor":null,
         "messages":[{"id":"msg_old","role":"user","createdAt":1,"text":"Earlier","truncated":false,"toolCalls":[],"error":null},
                     {"id":"msg_user1","role":"user","createdAt":2,"text":"Draft the launch email","truncated":false,"toolCalls":[],"error":null}]}
        """)
        conversation.prependOlder(older)
        XCTAssertEqual(conversation.messages.map(\.id), ["msg_old", "msg_user1", "msg_reply1", "msg_reply2"])
        XCTAssertNil(conversation.olderCursor)

        let newer = try page("""
        {"status":"idle","messageCount":5,"from":"end","nextCursor":"c_9",
         "messages":[{"id":"msg_reply2","role":"assistant","createdAt":10,"completedAt":20,"text":"All tests pass.","truncated":false,
                      "toolCalls":[{"id":"call_2","name":"bash","status":"completed","input":"npm test","output":"ok","error":null,"truncated":false}],"error":null},
                     {"id":"msg_user2","role":"user","createdAt":30,"text":"Thanks","truncated":false,"toolCalls":[],"error":null}]}
        """)
        conversation.applyNewest(newer)
        XCTAssertEqual(conversation.messages.map(\.id), ["msg_old", "msg_user1", "msg_reply1", "msg_reply2", "msg_user2"])
        XCTAssertNil(conversation.olderCursor, "an overlapping page keeps the history already loaded")
        XCTAssertFalse(conversation.running)
        let reply = ChatTurn.turns(conversation.transcript).compactMap { turn -> AgentTurn? in
            if case .agent(let agent) = turn.kind { return agent }
            return nil
        }.last
        XCTAssertEqual(reply?.replyText, "All tests pass.", "older computers send toolCalls and text without parts")
    }

    func testOnlyTheRunningTurnStreams() throws {
        var conversation = ControllerConversation()
        conversation.applyNewest(try page("""
        {"status":"running","messageCount":2,"from":"end","nextCursor":null,
         "messages":[{"id":"a1","role":"assistant","createdAt":1,"completedAt":2,"text":"Done before","truncated":false,"toolCalls":[],"error":null},
                     {"id":"a2","role":"assistant","createdAt":3,"text":"Working","truncated":false,"toolCalls":[],"error":{"code":"x","message":"Boom"}}]}
        """))
        XCTAssertEqual(conversation.transcript.map(\.streaming), [false, true])
        XCTAssertEqual(conversation.transcript.last?.error, "Boom")
        conversation.setStatus("waiting")
        XCTAssertEqual(conversation.transcript.map(\.streaming), [false, true], "a turn waiting for an approval keeps its steps open")
        XCTAssertFalse(conversation.running)
        conversation.setStatus("idle")
        XCTAssertEqual(conversation.transcript.map(\.streaming), [false, false])
    }

    func testAFollowUpShowsUntilTheTranscriptHasIt() throws {
        var conversation = ControllerConversation()
        conversation.applyNewest(ControllerReadResult(status: "idle", messages: [ControllerMessage(id: "u1", role: "user", text: "Hi", createdAt: 1_000)]))
        conversation.queue(messageId: "msg_abc", text: "Add a PS", at: 100_000)
        conversation.queue(messageId: "msg_def", text: "And a title", at: 100_500)
        conversation.fail(messageId: "msg_def", reason: "desktop_offline")
        XCTAssertEqual(conversation.transcript.map(\.id), ["u1", "msg_abc"], "a failed follow-up is shown by the composer, not the transcript")
        conversation.applyNewest(ControllerReadResult(status: "running", messages: [
            ControllerMessage(id: "u1", role: "user", text: "Hi", createdAt: 1_000),
            ControllerMessage(id: "engine_id", role: "user", text: "Add a PS ", createdAt: 101_000),
        ]))
        XCTAssertEqual(conversation.outbox.map(\.id), ["msg_def"])
        XCTAssertEqual(conversation.transcript.map(\.id), ["u1", "engine_id"])
        conversation.retry(messageId: "msg_def")
        XCTAssertEqual(conversation.transcript.last?.id, "msg_def")
        conversation.remove(messageId: "msg_def")
        XCTAssertTrue(conversation.outbox.isEmpty)
    }

    func testToolInputIsReadAsArgumentsOrAsTheToolsMainArgument() throws {
        func call(_ json: String) throws -> ControllerToolCall {
            try JSONDecoder().decode(ControllerToolCall.self, from: Data(json.utf8))
        }
        let shell = ControllerConversation.activity(try call("{\"id\":\"1\",\"name\":\"bash\",\"status\":\"running\",\"input\":\"ls -la\"}"))
        XCTAssertEqual(shell.sentence, ToolSentence(verb: "Running", detail: "ls -la", isCode: true))
        let edit = ControllerConversation.activity(try call("{\"id\":\"2\",\"name\":\"edit\",\"status\":\"error\",\"input\":\"{\\\"filePath\\\":\\\"/a/plan.md\\\"}\",\"error\":\"denied\"}"))
        XCTAssertEqual(edit.sentence, ToolSentence(verb: "Couldn't edit", detail: "plan.md", isCode: true))
        XCTAssertEqual(edit.error, "denied")
        let titled = ControllerConversation.activity(try call("{\"id\":\"3\",\"name\":\"read\",\"status\":\"completed\",\"title\":\"notes.md\",\"input\":null}"))
        XCTAssertEqual(titled.sentence.detail, "notes.md")
        let custom = ControllerConversation.activity(try call("{\"id\":\"4\",\"name\":\"github_search\",\"input\":\"is:open\"}"))
        XCTAssertEqual(custom.sentence, ToolSentence(verb: "Used", detail: "github search", isCode: false))
        XCTAssertEqual(custom.rawInput, "is:open")
    }

    func testSignInUsesTheIPhoneSchemeAndChecksTheConsole() throws {
        let console = ConsoleHosts.publicConsole
        XCTAssertEqual(ControllerSignIn.signInURL(console: console).absoluteString,
                       "https://seyali.canoe-ai.com/desktop/sign-in?desktopScheme=seyali-mobile")
        let good = URL(string: "seyali-mobile://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fseyali.canoe-ai.com")!
        XCTAssertEqual(try ControllerSignIn.read(callback: good, startedAt: console, pinned: false),
                       SignInCallback(grant: "sgr_abcdefghijklmnop", console: console))
        let staff = URL(string: "seyali-mobile://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fseyali-admin.internal.paraframes.org")!
        XCTAssertEqual(try ControllerSignIn.read(callback: staff, startedAt: console, pinned: false).console.absoluteString,
                       "https://seyali-admin.internal.paraframes.org", "the phone keeps the console staff were sent on to")
        let elsewhere = URL(string: "seyali-mobile://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fevil.example")!
        XCTAssertThrowsError(try ControllerSignIn.read(callback: elsewhere, startedAt: console, pinned: false))
        let mac = URL(string: "seyali-agent://den-auth?grant=sgr_abcdefghijklmnop")!
        XCTAssertThrowsError(try ControllerSignIn.read(callback: mac, startedAt: console, pinned: false), "the Mac app's links are not the phone's")
        XCTAssertEqual(try ControllerSignIn.grant(fromPasted: "  sgr_abcdefghijklmnop\n"), "sgr_abcdefghijklmnop")
        XCTAssertThrowsError(try ControllerSignIn.grant(fromPasted: "sey_key"))
    }

    func testPushTokenAndEnvironment() {
        XCTAssertEqual(ControllerPush.hex(Data([0x00, 0xab, 0x10, 0xff])), "00ab10ff")
        let development = Data("garbage<plist><dict><key>Entitlements</key><dict><key>aps-environment</key>\n\t\t<string>development</string></dict></dict></plist>garbage".utf8)
        let production = Data("<key>aps-environment</key><string>production</string>".utf8)
        XCTAssertEqual(ControllerPush.environment(buildSetting: "production", provisioningProfile: development), "sandbox",
                       "a Release build run from Xcode is signed for development and gets sandbox tokens")
        XCTAssertEqual(ControllerPush.environment(buildSetting: "sandbox", provisioningProfile: production), "production")
        XCTAssertEqual(ControllerPush.environment(buildSetting: "sandbox", provisioningProfile: nil), "sandbox")
        XCTAssertEqual(ControllerPush.environment(buildSetting: "production", provisioningProfile: nil), "production",
                       "App Store and TestFlight builds carry no profile")
        XCTAssertEqual(ControllerPush.environment(buildSetting: nil, provisioningProfile: Data("no entitlement".utf8)), "production")
    }

    func testBackoffGrowsToThirtySecondsAndResets() {
        var backoff = ControllerBackoff()
        XCTAssertEqual((0..<8).map { _ in backoff.next() }, [1, 2, 4, 8, 16, 30, 30, 30])
        backoff.reset()
        XCTAssertEqual(backoff.next(), 1)
    }

    func testTheFeedReconnectsWithBackoffAndStopsWhenSignedOut() async throws {
        let recorder = FeedRecorder()
        let list = try list()
        let attempts = AttemptCounter()
        await ControllerFeed.run(connect: {
            let attempt = attempts.next()
            return AsyncThrowingStream { continuation in
                switch attempt {
                case 0, 1:
                    continuation.finish(throwing: ControllerError(status: 502, code: "http_502", message: "Bad gateway"))
                case 2:
                    continuation.yield(.snapshot(list))
                    continuation.finish()
                default:
                    continuation.finish(throwing: SeyaliError.signedOut)
                }
            }
        }, onEvent: { event in
            await recorder.record(event: event)
        }, onStatus: { status in
            await recorder.record(status: status)
        }, sleep: { seconds in
            await recorder.record(sleep: seconds)
        })
        let statuses = await recorder.statuses
        XCTAssertEqual(statuses, [
            .connecting, .retrying(seconds: 1, reason: "Bad gateway"),
            .connecting, .retrying(seconds: 2, reason: "Bad gateway"),
            .connecting, .live, .retrying(seconds: 1, reason: "The connection to the console ended."),
            .connecting, .signedOut,
        ])
        let sleeps = await recorder.sleeps
        XCTAssertEqual(sleeps, [1, 2, 1])
        let events = await recorder.events
        XCTAssertEqual(events.count, 1)
    }
}

final class AttemptCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        count += 1
        return count - 1
    }
}

actor FeedRecorder {
    var statuses: [ControllerFeedStatus] = []
    var events: [ControllerStreamEvent] = []
    var sleeps: [Double] = []

    func record(status: ControllerFeedStatus) { statuses.append(status) }
    func record(event: ControllerStreamEvent) { events.append(event) }
    func record(sleep: Double) { sleeps.append(sleep) }
}
