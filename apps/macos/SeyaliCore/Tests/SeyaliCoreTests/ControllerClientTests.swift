import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

final class ControllerClientTests: XCTestCase {
    let console = URL(string: "https://seyali-admin.internal.paraframes.org")!
    let ref = "srf_YRCLdpWzM0HGU79pIyitOymG8PtxMYhl"

    func client(_ transport: FakeTransport) -> ControllerClient {
        ControllerClient(console: console, token: "sey_phone", transport: transport)
    }

    func testListsSessionsWithThePhonesKey() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("controller-sessions.json"))
        let list = try await client(transport).sessions()
        XCTAssertEqual(list.sessions.count, 5)
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/api/den/v1/sessions")
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer sey_phone")
        XCTAssertEqual(request.value(forHTTPHeaderField: "User-Agent"), "SeyaliAgent-ios")
    }

    func testCreatesATaskWithFolderAndModel() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("controller-create.json"))
        let task = ControllerNewTask(computerId: "mac-1", workspaceId: "ws_docs", prompt: "Draft the launch email",
                                     model: ControllerModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"))
        let command = try await client(transport).create(task, waitMs: 60_000)
        XCTAssertEqual(command.state, "queued")
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.url?.path, "/api/den/v1/remote-sessions/create")
        XCTAssertEqual(request.bodyJSON, [
            "computerId": "mac-1", "workspaceId": "ws_docs", "prompt": "Draft the launch email", "title": nil,
            "model": ["providerId": "lpr_seyali", "modelId": "qwen-coder", "variant": nil], "waitMs": 20_000,
        ])
    }

    func testSessionRequestsNameTheSessionAndWait() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("controller-read.json"))
        transport.enqueue(data: try Fixture.data("controller-send.json"))
        transport.enqueue(data: try Fixture.data("controller-stop.json"))
        transport.enqueue(data: try Fixture.data("controller-answer.json"))
        transport.enqueue(data: try Fixture.data("controller-answer.json"))
        transport.enqueue(data: try Fixture.data("controller-answer.json"))
        let phone = client(transport)
        let read = try await phone.read(.sessionRef(ref), cursor: "c_3", limit: 500)
        XCTAssertEqual(read.page?.messages.count, 3)
        _ = try await phone.send(.sessionRef(ref), prompt: "Add a short PS", messageId: "msg_k3j2h1")
        _ = try await phone.stop(.command("rsc_1"))
        _ = try await phone.answer(.sessionRef(ref), .permission(requestId: "per_1", decision: .once))
        _ = try await phone.answer(.sessionRef(ref), .question(requestId: "q_1", answers: [["Friendly"]]))
        _ = try await phone.answer(.sessionRef(ref), .dismiss(requestId: "q_1"))
        let bodies = transport.recorded.map { $0.bodyJSON }
        XCTAssertEqual(transport.recorded.map { $0.url?.path ?? "" }, [
            "/api/den/v1/remote-sessions/read", "/api/den/v1/remote-sessions/send", "/api/den/v1/remote-sessions/stop",
            "/api/den/v1/remote-sessions/answer", "/api/den/v1/remote-sessions/answer", "/api/den/v1/remote-sessions/answer",
        ])
        XCTAssertEqual(bodies[0], ["sessionRef": .string(ref), "from": "end", "cursor": "c_3", "limit": 100, "waitMs": 10_000])
        XCTAssertEqual(bodies[1], ["sessionRef": .string(ref), "prompt": "Add a short PS", "messageId": "msg_k3j2h1", "model": nil, "waitMs": 10_000])
        XCTAssertEqual(bodies[2], ["commandId": "rsc_1", "messageId": nil, "waitMs": 10_000])
        XCTAssertEqual(bodies[3], ["sessionRef": .string(ref), "kind": "permission", "requestId": "per_1", "decision": "once", "waitMs": 10_000])
        XCTAssertEqual(bodies[4]?["answers"], [["Friendly"]])
        XCTAssertEqual(bodies[5]?["kind"], "dismiss")
    }

    func testAPhoneCanOnlyAllowOnceOrReject() {
        XCTAssertEqual(Set([ControllerDecision.once, .reject].map(\.rawValue)), ["once", "reject"])
        XCTAssertNil(ControllerDecision(rawValue: "always"))
    }

    func testSettlesAPendingRequestByPolling() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("controller-request-pending.json"))
        transport.enqueue(data: try Fixture.data("controller-answer.json"))
        let phone = client(transport)
        let pending = try await phone.answer(.sessionRef(ref), .permission(requestId: "per_1", decision: .reject), waitMs: 0)
        XCTAssertTrue(pending.isPending)
        let settled = try await phone.settle(pending)
        XCTAssertEqual(settled.state, "answered")
        let poll = try XCTUnwrap(transport.recorded.last?.url)
        XCTAssertEqual(poll.path, "/api/den/v1/remote-sessions/requests/" + pending.requestId)
        XCTAssertEqual(poll.query, "waitMs=20000")
    }

    func testErrorsCarryTheConsolesCodeAndMessage() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 409, data: try Fixture.data("controller-error-offline.json"))
        transport.enqueue(status: 400, data: try Fixture.data("controller-error-always.json"))
        transport.enqueue(status: 404, data: try Fixture.data("controller-error-unknown-session.json"))
        transport.enqueue(status: 401, json: "{\"error\":\"invalid_token\",\"message\":\"Sign in to Seyali again\"}")
        let phone = client(transport)
        do {
            _ = try await phone.create(ControllerNewTask(computerId: "pc", workspaceId: nil, prompt: "Anything"))
            XCTFail("expected desktop_offline")
        } catch let error as ControllerError {
            XCTAssertEqual(error, ControllerError(status: 409, code: "desktop_offline",
                                                  message: "This computer is offline. Open Seyali Agent on it, or try again when it's back.", retryable: true))
        }
        do {
            _ = try await phone.answer(.sessionRef(ref), .permission(requestId: "per_1", decision: .once))
            XCTFail("expected always_not_supported")
        } catch let error as ControllerError {
            XCTAssertEqual(error.code, "always_not_supported")
            XCTAssertFalse(error.retryable)
        }
        do {
            _ = try await phone.tail("srf_nothing")
            XCTFail("expected unknown_session")
        } catch let error as ControllerError {
            XCTAssertEqual([error.code, error.localizedDescription], ["unknown_session", "There's no such session."])
        }
        do {
            _ = try await phone.sessions()
            XCTFail("expected a sign-out")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .signedOut)
        }
    }

    func testRegistersMutesAndRemovesThePhone() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try Fixture.data("controller-device.json"))
        transport.enqueue(data: try Fixture.data("controller-device-muted.json"))
        transport.enqueue(status: 204, data: Data())
        let phone = client(transport)
        let device = try await phone.registerDevice(ControllerDeviceRegistration(token: "cd", environment: "sandbox", name: "Dev's iPhone", enabled: true))
        let muted = try await phone.setDevice(device.id, enabled: false)
        XCTAssertFalse(muted.enabled)
        try await phone.removeDevice(device.id)
        let requests = transport.recorded
        XCTAssertEqual(requests.map { $0.httpMethod ?? "" }, ["POST", "PATCH", "DELETE"])
        XCTAssertEqual(requests[0].bodyJSON, ["token": "cd", "platform": "ios", "environment": "sandbox", "name": "Dev's iPhone", "enabled": true])
        XCTAssertEqual(requests[1].url?.path, "/api/den/v1/push/devices/" + device.id)
        XCTAssertEqual(requests[1].bodyJSON, ["enabled": false])
    }

    func testTheStreamRequestAsksForEventsOfOneSession() throws {
        let request = try ControllerClient(console: console, token: "sey_phone").streamRequest(sessionRef: ref)
        XCTAssertEqual(request.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/api/den/v1/remote-sessions/stream?sessionRef=" + ref)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertThrowsError(try ControllerClient(console: console, token: "").streamRequest())
    }

    func testMessageIdsFitTheConsolesPattern() {
        let ids = (0..<20).map { _ in ControllerClient.newMessageId() }
        XCTAssertEqual(Set(ids).count, 20)
        for id in ids {
            XCTAssertTrue(id.hasPrefix("msg_"))
            XCTAssertTrue(id.dropFirst(4).allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) })
        }
    }
}
