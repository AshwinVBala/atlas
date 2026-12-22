import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// The phone's client against a real Seyali Admin Console over HTTP, with a simulated computer on the other side:
/// `node apps/ios/Scripts/live-console.mts` prints `SEYALI_TEST_PHONE_CONSOLE_URL` and `SEYALI_TEST_PHONE_CONSOLE_KEY`.
/// Skipped when they are not set. The console closes a revoked key's stream at its next keepalive, within 25 seconds.
final class ControllerLiveConsoleTests: XCTestCase {
    private func eventually(_ what: String, timeout: Double = 15, _ check: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await check() { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("timed out waiting for \(what)")
        throw XCTSkip("timed out")
    }

    func testThePhoneStartsFollowsApprovesSendsStopsAndSignsOut() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_PHONE_CONSOLE_URL"], let console = URL(string: address),
              let key = environment["SEYALI_TEST_PHONE_CONSOLE_KEY"] else {
            throw XCTSkip("Run apps/ios/Scripts/live-console.mts and set SEYALI_TEST_PHONE_CONSOLE_URL and SEYALI_TEST_PHONE_CONSOLE_KEY")
        }
        let phone = ControllerClient(console: console, token: key)

        let list = try await phone.sessions()
        let mac = try XCTUnwrap(list.computers.first { $0.label == "Live Mac" })
        XCTAssertTrue(mac.takesTasks)

        let live = LiveState()
        let request = try phone.streamRequest()
        let feed = Task {
            await ControllerFeed.run(connect: { ControllerEventStream().events(for: request) },
                                     onEvent: { event in await live.apply(event) },
                                     onStatus: { status in await live.record(status) })
        }
        defer { feed.cancel() }
        try await eventually("the first snapshot") { await live.state.loaded }

        let detail = try await phone.computer(mac.computerId)
        let folder = try XCTUnwrap(detail.defaultFolder)
        XCTAssertEqual(folder.name, "Launch docs")
        let task = ControllerNewTask(computerId: mac.computerId, workspaceId: folder.workspaceId, prompt: "Run the tests\nand report",
                                     model: folder.defaultModel)
        let command = try await phone.create(task, waitMs: 10_000)
        XCTAssertTrue(command.isDelivered, "the computer picked the task up: \(command.state)")
        let ref = try XCTUnwrap(command.sessionRef)

        let watched = LiveConversation()
        let sessionRequest = try phone.streamRequest(sessionRef: ref)
        let watcher = Task {
            await ControllerFeed.run(connect: { ControllerEventStream().events(for: sessionRequest) },
                                     onEvent: { event in await watched.apply(event, ref: ref) },
                                     onStatus: { _ in })
        }
        defer { watcher.cancel() }

        try await eventually("the approval to show up") { await live.state.session(key: ref)?.status == .needsApproval }
        let waiting = await live.state
        XCTAssertGreaterThanOrEqual(waiting.waitingCount, 1)
        let permission = try XCTUnwrap(waiting.session(key: ref)?.permission)
        XCTAssertEqual([permission.title, permission.command], ["Run a command", "npm test"])
        try await eventually("the transcript tail on the session's stream") { await watched.conversation.messages.count >= 2 }

        let answered = try await phone.settle(try await phone.answer(.sessionRef(ref), .permission(requestId: permission.requestId, decision: .once)))
        XCTAssertEqual([answered.state, answered.answeredRequestId], ["answered", permission.requestId])
        try await eventually("the session to finish") { await live.state.session(key: ref)?.status == .idle }
        try await eventually("the reply in the live transcript") {
            await watched.conversation.messages.contains { $0.text == "Done. The tests pass." }
        }

        let read = try await phone.settle(try await phone.read(.sessionRef(ref)))
        var conversation = ControllerConversation()
        conversation.applyNewest(try XCTUnwrap(read.page))
        let replies = ChatTurn.turns(conversation.transcript).compactMap { turn -> String? in
            if case .agent(let agent) = turn.kind { return agent.replyText }
            return nil
        }
        XCTAssertEqual(replies, ["Done. The tests pass."])

        let messageId = ControllerClient.newMessageId()
        let sent = try await phone.settle(try await phone.send(.sessionRef(ref), prompt: "Add a short PS", messageId: messageId))
        XCTAssertEqual([sent.state, sent.messageId], ["sent", messageId])
        try await eventually("the follow-up's reply") {
            await watched.conversation.messages.contains { $0.text == "Added: Add a short PS" }
        }
        let keptId = await watched.conversation.messages.contains { $0.id == messageId }
        XCTAssertTrue(keptId, "the computer kept the phone's message id")

        let stopped = try await phone.settle(try await phone.stop(.sessionRef(ref)))
        XCTAssertEqual(stopped.stopped, true)

        let listed = await live.state.sessions
        let local = try XCTUnwrap(listed.first { $0.origin == "local" })
        XCTAssertEqual(local.reach, "attachable")
        let attached = try await phone.attach(computerId: mac.computerId, workspaceId: try XCTUnwrap(local.workspaceId),
                                              sessionId: try XCTUnwrap(local.sessionId), waitMs: 10_000)
        XCTAssertEqual(attached.state, "attached")
        try await eventually("the attached session to become reachable") { await live.state.session(key: local.key)?.isReachable == true }

        let token = String(repeating: "ab", count: 32)
        let device = try await phone.registerDevice(ControllerDeviceRegistration(token: token, environment: "sandbox", name: "Live iPhone", enabled: true))
        XCTAssertEqual([device.environment, device.tokenSuffix], ["sandbox", "abababab"])
        let muted = try await phone.setDevice(device.id, enabled: false)
        XCTAssertFalse(muted.enabled)
        let devices = try await phone.devices()
        XCTAssertTrue(devices.contains { $0.id == device.id && !$0.enabled })
        try await phone.removeDevice(device.id)
        let remaining = try await phone.devices()
        XCTAssertFalse(remaining.contains { $0.id == device.id })

        do {
            _ = try await phone.create(ControllerNewTask(computerId: "not-mine", workspaceId: nil, prompt: "Anything"))
            XCTFail("expected unknown_computer")
        } catch let error as ControllerError {
            XCTAssertEqual(error.status, 404)
            XCTAssertEqual(error.code, "unknown_computer")
        }

        try await phone.signOut()
        do {
            _ = try await phone.sessions()
            XCTFail("a revoked key is refused")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .signedOut)
        }
        try await eventually("the live feed to stop for good", timeout: 45) { await live.statuses.last == .signedOut }
    }
}

private actor LiveState {
    var state = ControllerState()
    var statuses: [ControllerFeedStatus] = []

    func apply(_ event: ControllerStreamEvent) { state.apply(event) }
    func record(_ status: ControllerFeedStatus) { statuses.append(status) }
}

private actor LiveConversation {
    var conversation = ControllerConversation()

    func apply(_ event: ControllerStreamEvent, ref: String) {
        guard case .session(let session, let tail) = event, session.sessionRef == ref, let tail = tail else { return }
        conversation.applyNewest(tail)
    }
}
