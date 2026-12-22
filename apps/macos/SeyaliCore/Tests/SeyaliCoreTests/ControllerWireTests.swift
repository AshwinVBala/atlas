import XCTest
@testable import SeyaliCore

/// The phone's models against answers recorded from the real console (`apps/ios/Scripts/record-fixtures.mts`).
final class ControllerWireTests: XCTestCase {
    let mac = "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1"
    let launch = "srf_YRCLdpWzM0HGU79pIyitOymG8PtxMYhl"

    func decode<T: Decodable>(_ type: T.Type, _ fixture: String) throws -> T {
        try JSONDecoder().decode(T.self, from: try Fixture.data(fixture))
    }

    func testDecodesTheSessionList() throws {
        let list = try decode(ControllerSessionList.self, "controller-sessions.json")
        XCTAssertEqual(list.ceiling, "all")
        XCTAssertEqual(list.computers.map(\.label), ["Dev's MacBook Pro", "Dev's PC"])
        let pc = list.computers[1]
        XCTAssertEqual(pc.platformKind, .windows)
        XCTAssertFalse(pc.online)
        XCTAssertFalse(pc.takesTasks)
        XCTAssertNotNil(pc.lastSeen)
        XCTAssertEqual(list.computers[0].platformKind, .mac)
        XCTAssertEqual(list.computers[0].workspaces.map(\.name), ["Launch docs", "Website"])
        XCTAssertTrue(list.computers[0].takesTasks)

        let statuses = list.sessions.map { "\($0.displayTitle): \($0.status.label)" }
        XCTAssertEqual(statuses, [
            "Summarize the changelog: Error",
            "Broken links: Starting",
            "Pick a tone for the homepage: Has a question",
            "Draft the launch email: Needs approval",
            "Quarterly numbers: Idle",
        ])
        let starting = list.sessions[1]
        XCTAssertTrue(starting.key.hasPrefix("command:"))
        XCTAssertNil(starting.sessionRef)
        XCTAssertFalse(starting.isReachable)
        XCTAssertEqual(list.sessions[0].error?.message, "The model provider is unavailable.")

        let approval = list.sessions[3]
        XCTAssertEqual(approval.sessionRef, launch)
        XCTAssertTrue(approval.isReachable)
        XCTAssertEqual(approval.pending?.line, "Run a command")
        XCTAssertEqual(approval.permission, ControllerPermission(requestId: "per_1", title: "Run a command", detail: "In Launch docs", command: "npm test"))
        XCTAssertNotNil(approval.updated)

        let question = list.sessions[2]
        XCTAssertEqual(question.pending?.line, "Which tone should the homepage use?")
        guard case .question(let requestId, let questions) = question.pendingDetail else { return XCTFail("no question") }
        XCTAssertEqual(requestId, "q_1")
        XCTAssertEqual(questions.first?.options.map(\.label), ["Formal", "Friendly"])
        XCTAssertEqual(questions.first?.custom, true)

        let local = list.sessions[4]
        XCTAssertEqual([local.origin, local.reach], ["local", "attachable"])
        XCTAssertFalse(local.isReachable)
    }

    func testDecodesAComputersFoldersAndModels() throws {
        let detail = try decode(ControllerComputerDetail.self, "controller-computer.json")
        XCTAssertEqual(detail.computer.computerId, mac)
        XCTAssertEqual(detail.defaultFolder?.name, "Launch docs")
        XCTAssertEqual(detail.defaultFolder?.defaultModel, ControllerModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"))
        XCTAssertEqual(detail.workspaces[1].defaultModel, nil)
        XCTAssertEqual(detail.workspaces[1].models.map(\.name), ["Qwen Coder", "GPT-5"])
    }

    func testDecodesCommandViews() throws {
        let queued = try decode(ControllerCommand.self, "controller-create.json")
        XCTAssertEqual([queued.kind, queued.state], ["create", "queued"])
        XCTAssertNil(queued.sessionRef)
        XCTAssertFalse(queued.isDelivered)
        let started = try decode(ControllerCommand.self, "controller-command-started.json")
        XCTAssertTrue(started.isDelivered)
        XCTAssertEqual(started.sessionRef, launch)
        let attach = try decode(ControllerCommand.self, "controller-attach.json")
        XCTAssertEqual([attach.kind, attach.state, attach.sessionId], ["attach", "queued", "ses_local1"])
    }

    func testDecodesTranscriptPagesWithStepsInOrder() throws {
        let tail = try decode(ControllerTail.self, "controller-tail.json")
        XCTAssertEqual(tail.sessionRef, launch)
        let page = try XCTUnwrap(tail.tail)
        XCTAssertEqual(page.status, "waiting")
        XCTAssertEqual(page.nextCursor, "c_3")
        XCTAssertEqual(page.pending?.requestId, "per_1")
        XCTAssertEqual(page.messages.map(\.role), ["user", "assistant", "assistant"])
        let reply = page.messages[1]
        guard case .reasoning(let thought)? = reply.parts?.first else { return XCTFail("no reasoning part") }
        XCTAssertEqual(thought, "The notes are in notes.md.")
        guard case .tool(let call)? = reply.parts?[1] else { return XCTFail("no tool part") }
        XCTAssertEqual([call.name, call.status, call.title], ["read", "completed", "notes.md"])

        let read = try decode(ControllerRequestResult.self, "controller-read.json")
        XCTAssertEqual([read.state, read.action], ["done", "read"])
        XCTAssertEqual(read.page?.messages.count, 3)
        XCTAssertNil(read.failure)
    }

    func testDecodesRequestAnswersAndFailures() throws {
        let answered = try decode(ControllerRequestResult.self, "controller-answer.json")
        XCTAssertEqual([answered.state, answered.answeredRequestId], ["answered", "per_1"])
        XCTAssertEqual(answered.alreadyAnswered, false)
        XCTAssertNil(answered.page)
        let sent = try decode(ControllerRequestResult.self, "controller-send.json")
        XCTAssertEqual([sent.state, sent.messageId], ["sent", "msg_k3j2h1"])
        let stopped = try decode(ControllerRequestResult.self, "controller-stop.json")
        XCTAssertEqual(stopped.stopped, true)
        let pending = try decode(ControllerRequestResult.self, "controller-request-pending.json")
        XCTAssertTrue(pending.isPending)
        XCTAssertTrue(pending.requestId.hasPrefix("rsr_"))
        let failed = try decode(ControllerRequestResult.self, "controller-request-failed.json")
        XCTAssertEqual(failed.failure?.code, "ambiguous_send")
        XCTAssertEqual(failed.failure?.retryable, false)
        XCTAssertTrue(failed.failure?.message.hasPrefix("The computer couldn't confirm") == true)
    }

    func testDecodesPushDevicesAndTheContentFreeNotification() throws {
        let device = try JSONDecoder().decode(ControllerDeviceEnvelope.self, from: try Fixture.data("controller-device.json")).device
        XCTAssertEqual([device.platform, device.environment, device.tokenSuffix], ["ios", "production", "cdcdcdcd"])
        XCTAssertTrue(device.enabled)
        let muted = try JSONDecoder().decode(ControllerDeviceEnvelope.self, from: try Fixture.data("controller-device-muted.json")).device
        XCTAssertFalse(muted.enabled)
        XCTAssertEqual(try JSONDecoder().decode(ControllerDeviceList.self, from: try Fixture.data("controller-devices.json")).devices.count, 2)

        let pushes = try XCTUnwrap(try JSONValue.parse(try Fixture.data("controller-push.json")).arrayValue)
        XCTAssertEqual(pushes.first?["topic"]?.stringValue, "org.paraframes.seyali-agent.ios")
        let kinds = try pushes.map { push -> ControllerPushPayload in
            let payload = try XCTUnwrap(push["payload"])
            let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(payload.jsonString().utf8)) as? [String: Any])
            var userInfo: [AnyHashable: Any] = [:]
            for (key, value) in raw { userInfo[key] = value }
            return try XCTUnwrap(ControllerPushPayload(userInfo: userInfo))
        }
        XCTAssertEqual(kinds.map(\.kind), [.permission, .question, .failed, .finished])
        XCTAssertEqual(kinds.first?.sessionRef, launch)
        XCTAssertEqual(kinds.first?.computerId, mac)
        XCTAssertEqual(pushes.first?["payload"]?["aps"]?["thread-id"]?.stringValue, launch)
        XCTAssertNil(ControllerPushPayload(userInfo: ["aps": ["alert": "Hello"]]), "a notification from elsewhere is ignored")
        XCTAssertNil(ControllerPushPayload(userInfo: ["kind": "test", "sessionRef": NSNull()])?.sessionRef)
    }

    func testParsesTheRecordedEventStream() throws {
        var parser = SSEParser()
        let events = try parser.feed(try Fixture.data("controller-stream.sse")).map(ControllerStreamEvent.parse)
        guard case .snapshot(let first)? = events.first else { return XCTFail("the stream starts with a snapshot") }
        XCTAssertEqual(first.computers.count, 2)
        var state = ControllerState()
        for event in events { state.apply(event) }
        XCTAssertTrue(state.loaded)
        XCTAssertEqual(state.session(key: launch)?.displayTitle, "Draft the launch email")
        let tails = events.compactMap { event -> ControllerReadResult? in
            if case .session(_, let tail) = event { return tail }
            return nil
        }
        XCTAssertTrue(tails.isEmpty, "the unfiltered stream carries no transcript")
        let requests = events.compactMap { event -> ControllerRequestEvent? in
            if case .request(let request) = event { return request }
            return nil
        }
        XCTAssertTrue(requests.contains { $0.action == "answer" && $0.state == "answered" })
        XCTAssertTrue(events.contains { event in
            if case .command(let command) = event { return command.state == "started" }
            return false
        })
        XCTAssertEqual(try ControllerStreamEvent.parse(SSEMessage(event: "later", data: "{}")), .other("later"))
        XCTAssertThrowsError(try ControllerStreamEvent.parse(SSEMessage(event: "session", data: "{\"nope\":1}")))
    }
}
