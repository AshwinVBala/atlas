import XCTest
@testable import SeyaliCore

/// The runner's wire shapes against answers recorded from the real console (`runner-*.json`, captured with
/// `apps/seyali-admin/test/helpers.ts`), and the bodies it sends against the contract in
/// `apps/seyali-admin/docs/remote-sessions.md`.
final class RunnerWireTests: XCTestCase {
    private func object(_ value: some Encodable) throws -> [String: Any] {
        let data = try JSONEncoder().encode(value)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testRegistrationBodyIsTheMacRunnersRegistration() throws {
        let body = try object(RunnerRegistration(runnerId: "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", appVersion: "1.0.0"))
        XCTAssertEqual(body["runnerId"] as? String, "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1")
        XCTAssertEqual(body["protocolVersion"] as? Int, 1)
        XCTAssertEqual(body["supportedExecutionTargets"] as? [String], ["desktop"])
        XCTAssertEqual(body["capabilities"] as? [String], [
            "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1",
            "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1",
        ])
        XCTAssertEqual(body["platform"] as? String, "darwin")
        XCTAssertEqual(body["appVersion"] as? String, "1.0.0")
        XCTAssertEqual(body["concurrency"] as? Int, 1)
        XCTAssertEqual(Set(body.keys).count, 7)
        let id = RunnerRegistration.newRunnerId()
        XCTAssertTrue(id.hasPrefix("mac-"))
        XCTAssertTrue((8...240).contains(id.count))
    }

    func testTokenAndItsClaims() throws {
        let grant = try JSONDecoder().decode(RunnerTokenGrant.self, from: Fixture.data("runner-token.json"))
        XCTAssertEqual(grant.eventsPath, "/v1/automation-runners/events")
        XCTAssertGreaterThan(grant.expiresAt, 1_700_000_000_000)
        let claims = try XCTUnwrap(RunnerTokenClaims.read(grant.token))
        XCTAssertEqual(claims.r, "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1")
        XCTAssertEqual(claims.o, "org_seyali")
        XCTAssertEqual(claims.a, "https://seyali-admin.internal.paraframes.org/api/den")
        XCTAssertEqual(claims.c?.contains("remote_session_access_v1"), true)
        XCTAssertNotNil(claims.m)
    }

    func testWorkListAndPolicy() throws {
        let work = try JSONDecoder().decode(RunnerWork.self, from: Fixture.data("runner-work.json"))
        XCTAssertEqual(work.items.count, 1)
        XCTAssertTrue(work.items[0].isCommand)
        XCTAssertEqual(work.sessionAccess, RunnerAccessPolicy(ceiling: .all, optIn: false))
        let empty = try JSONDecoder().decode(RunnerWork.self, from: Fixture.data("runner-work-empty.json"))
        XCTAssertTrue(empty.items.isEmpty)
        let pending = try JSONDecoder().decode([String: [RunnerWorkItem]].self, from: Fixture.data("runner-pending.json"))
        XCTAssertEqual(pending["items"]?.first?.isRequest, true)
        let unknown = try JSONDecoder().decode(RunnerWork.self, from: Data(#"{"items":[{"runId":"run_1","executionTarget":"desktop","kind":"x"}],"sessionAccess":{"ceiling":"everything"}}"#.utf8))
        XCTAssertFalse(unknown.items[0].isCommand || unknown.items[0].isRequest)
        XCTAssertEqual(unknown.sessionAccess?.ceiling, .off, "a ceiling this app does not know is the narrowest")
    }

    func testEffectiveAccessIsTheNarrowerOfChoiceAndCeiling() {
        let all = RunnerAccessPolicy(ceiling: .all, optIn: false)
        let created = RunnerAccessPolicy(ceiling: .created, optIn: false)
        let optIn = RunnerAccessPolicy(ceiling: .all, optIn: true)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: .all, policy: all), .all)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: .all, policy: created), .created)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: nil, policy: all), .created)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: nil, policy: optIn), .off)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: .off, policy: all), .off)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: .all, policy: nil), .created)
        XCTAssertEqual(RunnerAccessPolicy.effective(choice: .all, policy: all, accessCapable: false), .created)
    }

    func testClaimedCommands() throws {
        struct Claim: Decodable { var assignment: RunnerCommand }
        let create = try JSONDecoder().decode(Claim.self, from: Fixture.data("runner-claim-create.json")).assignment
        XCTAssertEqual(create.kind, .create)
        XCTAssertEqual(create.prompt, "Draft the launch email")
        XCTAssertEqual(create.model, RunnerModel(providerId: "lpr_seyali", modelId: "qwen-coder"))
        XCTAssertEqual(create.workspaceId, "ws_5b1e0c7d2a9f4e3b8c6d1a2f")
        XCTAssertNil(create.sessionId)
        let attach = try JSONDecoder().decode(Claim.self, from: Fixture.data("runner-claim-attach.json")).assignment
        XCTAssertEqual(attach.kind, .attach)
        XCTAssertEqual(attach.sessionId, "ses_local1")
        XCTAssertNil(attach.prompt)
        // The journal keeps commands as they were claimed.
        XCTAssertEqual(try JSONDecoder().decode(RunnerCommand.self, from: JSONEncoder().encode(create)), create)
    }

    func testClaimedRequestsOfEveryKind() throws {
        func claim(_ name: String) throws -> RunnerRequest {
            let data = try Fixture.data("runner-claim-\(name).json")
            return try JSONDecoder().decode(RunnerRequestClaim.self, from: data).assignment
        }
        XCTAssertEqual(try claim("answer").call, .answer(.permission(requestId: "per_1", decision: "once")))
        XCTAssertEqual(try claim("question").call, .answer(.question(requestId: "frm_2", answers: [["Friendly"]])))
        XCTAssertEqual(try claim("dismiss").call, .answer(.dismiss(requestId: "frm_1")))
        XCTAssertEqual(try claim("send").call, .send(RunnerSendInput(prompt: "Add a short PS", messageId: "msg_k3j2h1", model: nil)))
        XCTAssertEqual(try claim("read").call, .read(RunnerReadInput(from: "end", cursor: nil, limit: 30)))
        XCTAssertEqual(try claim("stop").call, .stop(messageId: nil))
        let send = try claim("send")
        XCTAssertEqual(send.sessionId, "ses_new1")
        XCTAssertEqual(try JSONDecoder().decode(RunnerRequest.self, from: JSONEncoder().encode(send)), send)
    }

    func testErrorAnswersKeepTheirCodes() throws {
        let stale = RunnerHTTPError.from(status: 409, body: try Fixture.data("runner-report-stale.json"))
        XCTAssertEqual(stale.code, "command_session_stale")
        XCTAssertEqual(stale.lastObservedAt, 1_766_400_005_000)
        XCTAssertEqual(RunnerHTTPError.from(status: 409, body: try Fixture.data("runner-report-retired.json")).code, "command_session_retired")
        XCTAssertEqual(RunnerHTTPError.from(status: 404, body: try Fixture.data("runner-report-not-found.json")).code, "command_not_found")
        XCTAssertEqual(RunnerHTTPError.from(status: 404, body: try Fixture.data("runner-claim-not-found.json")).code, "command_not_found")
        XCTAssertEqual(RunnerHTTPError.from(status: 409, body: try Fixture.data("runner-claim-completed.json")).code, "command_completed")
        XCTAssertEqual(RunnerHTTPError.from(status: 409, body: try Fixture.data("runner-claim-request-completed.json")).code, "request_completed")
        XCTAssertEqual(RunnerHTTPError.from(status: 409, body: try Fixture.data("runner-token-conflict.json")).code, "automation_runner_identity_conflict")
        XCTAssertEqual(RunnerHTTPError.from(status: 401, body: try Fixture.data("runner-unauthorized.json")).code, "invalid_token")
    }

    func testCompletionBodies() throws {
        let delivered = try object(RunnerCompletion.delivered(RunnerReceipt(sessionId: "ses_new1", workspaceId: "ws_7d1c")))
        XCTAssertEqual(delivered as NSDictionary, ["status": "delivered", "sessionId": "ses_new1", "workspaceId": "ws_7d1c"] as NSDictionary)
        let failed = try object(RunnerCompletion.failed(RunnerError(code: "workspace_unavailable", message: "The folder Docs is no longer on this Mac.")))
        XCTAssertEqual(failed as NSDictionary, ["status": "failed", "error": ["code": "workspace_unavailable", "message": "The folder Docs is no longer on this Mac."]] as NSDictionary)
        XCTAssertEqual(RunnerError(code: String(repeating: "x", count: 80), message: " ").code.count, 60, "the console takes codes of at most 60 characters")
        XCTAssertFalse(RunnerError(code: "x", message: " ").message.isEmpty, "and needs a message")
    }

    func testProgressBodySendsNullsTheConsoleRequiresAndLeavesOutTheRest() throws {
        let progress = RunnerProgress(status: .waiting, waitingFor: .permission, engine: "v2", model: RunnerModel(providerId: "lpr_seyali", modelId: "qwen-coder"),
                                      messageCount: 14, latestStep: "Ran the tests",
                                      pending: .permission(requestId: "per_1", title: "Run a command", detail: "", command: "npm test"),
                                      observedAt: 1_766_400_005_000)
        let tail = RunnerReadResult(title: "Launch email", status: .waiting, waitingFor: .permission, lastError: nil, messageCount: 2,
                                    from: "end", messages: [], nextCursor: nil)
        let body = try object(RunnerProgressReport(progress: progress, tail: tail))
        XCTAssertEqual(body["status"] as? String, "waiting")
        XCTAssertEqual(body["waitingFor"] as? String, "permission")
        XCTAssertNil(body["finalText"], "finalText is optional, never null")
        XCTAssertTrue(body["error"] is NSNull)
        XCTAssertEqual((body["pending"] as? [String: Any])?["command"] as? String, "npm test")
        XCTAssertEqual((body["tail"] as? [String: Any])?["messageCount"] as? Int, 14, "the tail never counts fewer messages than the report")
        XCTAssertTrue((body["tail"] as? [String: Any])?["nextCursor"] is NSNull)
        let idle = try object(RunnerProgressReport(progress: RunnerProgress(status: .idle, finalText: "Done", observedAt: 1), tail: nil))
        XCTAssertEqual(idle["finalText"] as? String, "Done")
        XCTAssertNil(idle["tail"])
        XCTAssertNil(idle["engine"])
        XCTAssertTrue(idle["waitingFor"] is NSNull)
    }

    func testRequestCompletionBodies() throws {
        let answer = try object(RunnerRequestCompletion.done(.answer(requestId: "per_1", alreadyAnswered: false)))
        XCTAssertEqual(answer as NSDictionary, ["status": "done", "outcome": ["action": "answer", "result": ["requestId": "per_1", "alreadyAnswered": false]]] as NSDictionary)
        let stop = try object(RunnerRequestCompletion.done(.stop(stopped: false, reason: "different_turn")))
        XCTAssertEqual(stop as NSDictionary, ["status": "done", "outcome": ["action": "stop", "result": ["stopped": false, "reason": "different_turn"]]] as NSDictionary)
        let send = try object(RunnerRequestCompletion.done(.send(messageId: "msg_k3j2h1", alreadyPresent: true)))
        XCTAssertEqual(send as NSDictionary, ["status": "done", "outcome": ["action": "send", "result": ["messageId": "msg_k3j2h1", "alreadyPresent": true]]] as NSDictionary)
        let failed = try object(RunnerRequestCompletion.failed(RunnerError(code: "stale_request", message: "Gone.")))
        XCTAssertEqual(failed as NSDictionary, ["status": "failed", "error": ["code": "stale_request", "message": "Gone."]] as NSDictionary)
        let read = RunnerRequestCompletion.done(.read(RunnerReadResult(title: nil, status: .idle, waitingFor: nil, lastError: nil, messageCount: 0, from: "end", messages: [], nextCursor: nil)))
        let readBody = try object(read)
        let result = try XCTUnwrap((readBody["outcome"] as? [String: Any])?["result"] as? [String: Any])
        XCTAssertTrue(result["title"] is NSNull)
        XCTAssertTrue(result["lastError"] is NSNull)
        XCTAssertEqual(try JSONDecoder().decode(RunnerRequestCompletion.self, from: JSONEncoder().encode(read)), read)
    }

    func testSessionReportAndInventoryBodies() throws {
        let report = try object(RunnerSessionReport(access: .all, chosen: true, sessions: [
            .init(workspaceId: "ws_7d1c", sessionId: "ses_local1", title: "Quarterly numbers", engine: "v2", updatedAt: 1_766_400_000_000, working: false),
        ]))
        XCTAssertEqual(report as NSDictionary, ["access": "all", "chosen": true, "sessions": [
            ["workspaceId": "ws_7d1c", "sessionId": "ses_local1", "title": "Quarterly numbers", "engine": "v2", "updatedAt": 1_766_400_000_000, "working": false],
        ]] as NSDictionary)
        let inventory = try object(RunnerInventory(computer: .init(label: "Dev's MacBook Pro", platform: "darwin", appVersion: "1.0.0"), workspaces: [
            .init(workspaceId: "ws_7d1c", name: "Launch docs", active: true, engine: "v2", defaultModel: nil, models: []),
        ]))
        let workspace = try XCTUnwrap((inventory["workspaces"] as? [[String: Any]])?.first)
        XCTAssertTrue(workspace["defaultModel"] is NSNull, "defaultModel is null, not missing")
        let answer = try JSONDecoder().decode(RunnerSessionReportAnswer.self, from: Fixture.data("runner-sessions.json"))
        XCTAssertEqual(answer.sessionAccess, RunnerAccessPolicy(ceiling: .all, optIn: false))
    }

    func testWorkAnnouncementOnTheEventStream() throws {
        var parser = SSEParser()
        let messages = parser.feed(try Fixture.text("runner-events.sse"))
        XCTAssertEqual(messages.map(\.event), ["remote_session_work_available"])
    }

    func testConsoleRequestsGoUnderApiDenWithTheRunnerToken() throws {
        let console = try RunnerConsole(console: URL(string: "https://seyali-admin.internal.paraframes.org")!, transport: FakeTransport())
        let request = try console.eventsRequest(token: "tok")
        XCTAssertEqual(request.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/api/den/v1/automation-runners/events")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-openwork-remote-session-push"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertThrowsError(try RunnerConsole(console: URL(string: "http://seyali-admin.internal.paraframes.org")!), "plain HTTP only to this Mac")
        XCTAssertNoThrow(try RunnerConsole(console: URL(string: "http://127.0.0.1:8787")!))
    }

    func testHashesAndIds() {
        XCTAssertEqual(RunnerSHA256.hex(Data()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        XCTAssertEqual(RunnerSHA256.hex(Data("abc".utf8)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(RunnerSHA256.hex(Data(String(repeating: "a", count: 1000).utf8)), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3")
        XCTAssertEqual(RunnerCore.stableMessageId("rsc_4b0d-ab"), "msg_rsc4b0dab")
        XCTAssertEqual(RunnerCore.sessionId(forCommand: "rsc_4b0d"), "ses_rsc4b0d")
        XCTAssertEqual(RunnerWorkspaceID.make("/Users/dev/Docs"), RunnerWorkspaceID.make("/Users/dev/Docs"))
        XCTAssertNotEqual(RunnerWorkspaceID.make("/Users/dev/Docs"), RunnerWorkspaceID.make("/Users/dev/Other"))
        XCTAssertFalse(RunnerWorkspaceID.make("/Users/dev/Docs").contains("Docs"), "the console never learns the path")
    }
}
