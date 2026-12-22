import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// The runner against a real Seyali Admin Console, driven from the phone's endpoints. Runs when
/// `SEYALI_TEST_CONSOLE_URL` (for example `http://127.0.0.1:8799`) and `SEYALI_TEST_CONSOLE_KEY` (a member's personal
/// key) are set, and is skipped otherwise. The engine is a fake; everything between the phone and it is real: token,
/// event stream, work poll, claims, journal, acknowledgements, progress reports, session list and attach.
final class RunnerLiveConsoleTests: XCTestCase {
    private struct Phone {
        let console: URL
        let key: String

        func call(_ method: String, _ path: String, _ body: JSONValue? = nil) async throws -> JSONValue {
            var request = URLRequest(url: console.appendingPathComponent("api/den").appendingPathComponent(String(path.dropFirst())))
            request.httpMethod = method
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
            if let body = body {
                request.httpBody = try JSONEncoder().encode(body)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            let (data, response) = try await URLSessionTransport().send(request)
            guard (200..<300).contains(response.statusCode) else {
                throw RunnerHTTPError.from(status: response.statusCode, body: data)
            }
            return try JSONValue.parse(data)
        }
    }

    private func eventually(_ what: String, timeout: Double = 20, _ check: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await check() { return }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTFail("timed out waiting for \(what)")
        throw XCTSkip("timed out")
    }

    func testThePhoneStartsFollowsAnswersAndStopsASessionOnThisMac() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_CONSOLE_URL"], let console = URL(string: address), let key = environment["SEYALI_TEST_CONSOLE_KEY"] else {
            throw XCTSkip("Set SEYALI_TEST_CONSOLE_URL and SEYALI_TEST_CONSOLE_KEY to run")
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("runner-live-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = WorkspacePath.normalize(root.appendingPathComponent("Launch docs").path)
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        let workspaceId = RunnerWorkspaceID.make(folder)
        let engine = FakeRunnerEngine(folders: [RunnerFolder(path: folder, active: true)])
        engine.options = [ModelOption(engineRef: EngineModelRef(providerID: "paraframes", id: "qwen-coder"),
                                      automationRef: AutomationModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"), name: "Qwen Coder", isDefault: true)]
        engine.add(RunnerEngineSession(id: "ses_local1", title: "Quarterly numbers", directory: folder, updated: Double(Date().timeIntervalSince1970 * 1000)))
        let choice = ChoiceBox(.all)
        let runnerId = RunnerRegistration.newRunnerId()
        let settings = RunnerSettings(console: console, personalKey: key, runnerId: runnerId, appVersion: "1.0.0", label: { "Test Mac" },
                                      choice: { choice.value }, journalRoot: root.appendingPathComponent("remote"))
        let service = try RunnerService(settings: settings, engine: engine)
        await service.start()
        defer { Task { await service.stop() } }
        let phone = Phone(console: console, key: key)

        // The Mac shows up online with its folder, and the session started on it can be attached.
        try await eventually("the Mac online with its folder and session") {
            let list = try await phone.call("GET", "/v1/sessions")
            let computer = list["computers"]?.arrayValue?.first(where: { $0["computerId"]?.stringValue == runnerId })
            let local = list["sessions"]?.arrayValue?.first(where: { $0["sessionId"]?.stringValue == "ses_local1" })
            return computer?["online"]?.boolValue == true && computer?["workspaces"]?[0]?["name"]?.stringValue == "Launch docs"
                && local?["reach"]?.stringValue == "attachable"
        }

        // Start a session from the phone.
        let created = try await phone.call("POST", "/v1/remote-sessions/create", [
            "computerId": .string(runnerId), "workspaceId": .string(workspaceId), "prompt": "Draft the launch email",
            "model": ["providerId": "lpr_seyali", "modelId": "qwen-coder", "variant": nil], "waitMs": 15_000,
        ])
        XCTAssertEqual(created["state"]?.stringValue, "started", created.jsonString())
        let sessionRef = try XCTUnwrap(created["sessionRef"]?.stringValue)
        let sessionId = try XCTUnwrap(created["sessionId"]?.stringValue)
        XCTAssertEqual(engine.prompts.map(\.text), ["Draft the launch email"])
        XCTAssertEqual(engine.created.first?.model, EngineModelRef(providerID: "paraframes", id: "qwen-coder"))

        // The agent asks before running a command: the phone sees "Needs approval" and allows it once.
        engine.running = [sessionId]
        engine.permissionRows[sessionId] = [PermissionRequest(id: "per_live1", sessionID: sessionId, action: "bash", resources: ["npm test"], save: nil)]
        try await eventually("the approval on the phone") {
            let list = try await phone.call("GET", "/v1/sessions")
            let row = list["sessions"]?.arrayValue?.first(where: { $0["sessionRef"]?.stringValue == sessionRef })
            return row?["state"]?.stringValue == "waiting" && row?["pendingDetail"]?["command"]?.stringValue == "npm test"
        }
        let always = try? await phone.call("POST", "/v1/remote-sessions/answer", ["sessionRef": .string(sessionRef), "kind": "permission", "requestId": "per_live1", "decision": "always"])
        XCTAssertNil(always, "the console refuses always")
        let answered = try await phone.call("POST", "/v1/remote-sessions/answer", [
            "sessionRef": .string(sessionRef), "kind": "permission", "requestId": "per_live1", "decision": "once", "waitMs": 15_000,
        ])
        XCTAssertEqual(answered["state"]?.stringValue, "answered", answered.jsonString())
        XCTAssertEqual(engine.permissionReplies.map(\.1), [.once])

        // A follow-up from the phone reaches the session once, even when the phone retries it.
        for _ in 0..<2 {
            let sent = try await phone.call("POST", "/v1/remote-sessions/send", [
                "sessionRef": .string(sessionRef), "prompt": "Add a short PS", "messageId": "msg_livefollowup", "waitMs": 15_000,
            ])
            XCTAssertEqual(sent["state"]?.stringValue, "sent", sent.jsonString())
        }
        XCTAssertEqual(engine.prompts.map(\.text), ["Draft the launch email", "Add a short PS"])

        // Stop is pinned to the last message this Mac sent.
        let stopped = try await phone.call("POST", "/v1/remote-sessions/stop", ["sessionRef": .string(sessionRef), "waitMs": 15_000])
        XCTAssertEqual(stopped["state"]?.stringValue, "stopped", stopped.jsonString())
        XCTAssertEqual(stopped["stopped"]?.boolValue, true)

        // The agent answers; the phone reads it and sees the session idle with a preview.
        engine.running = []
        engine.permissionRows[sessionId] = []
        engine.messages[sessionId, default: []].append(try EngineFixture.message(
            #"{"id":"msg_reply1","type":"assistant","content":[{"type":"text","text":"Here is a draft with a PS."}],"time":{"created":10,"completed":11}}"#))
        try await eventually("the session idle with its answer") {
            let list = try await phone.call("GET", "/v1/sessions")
            let row = list["sessions"]?.arrayValue?.first(where: { $0["sessionRef"]?.stringValue == sessionRef })
            return row?["state"]?.stringValue == "idle" && row?["preview"]?.stringValue == "Here is a draft with a PS."
        }
        let read = try await phone.call("POST", "/v1/remote-sessions/read", ["sessionRef": .string(sessionRef), "waitMs": 15_000])
        XCTAssertEqual(read["state"]?.stringValue, "done", read.jsonString())
        XCTAssertEqual(read["messages"]?.arrayValue?.compactMap { $0["text"]?.stringValue },
                       ["Draft the launch email", "Add a short PS", "Here is a draft with a PS."])
        let tail = try await phone.call("GET", "/v1/remote-sessions/tail/\(sessionRef)")
        XCTAssertNotNil(tail["tail"]?["messages"]?.arrayValue)

        // Attach to the session started on the Mac, then narrow access: the phone is refused without touching it.
        let attached = try await phone.call("POST", "/v1/remote-sessions/attach", [
            "computerId": .string(runnerId), "workspaceId": .string(workspaceId), "sessionId": "ses_local1", "waitMs": 15_000,
        ])
        XCTAssertEqual(attached["state"]?.stringValue, "attached", attached.jsonString())
        let attachedRef = try XCTUnwrap(attached["sessionRef"]?.stringValue)
        choice.value = .created
        await service.choiceChanged()
        try await eventually("the narrower access on the phone") {
            let list = try await phone.call("GET", "/v1/sessions")
            return list["computers"]?.arrayValue?.first(where: { $0["computerId"]?.stringValue == runnerId })?["effectiveAccess"]?.stringValue == "created"
        }
        do {
            _ = try await phone.call("POST", "/v1/remote-sessions/read", ["sessionRef": .string(attachedRef), "waitMs": 5_000])
            XCTFail("an attached session is closed while only phone-started sessions are allowed")
        } catch let error as RunnerHTTPError {
            XCTAssertEqual(error.code, "session_access_denied")
        }

        // The journal is on disk, private, and holds no credential.
        let journals = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("remote"), includingPropertiesForKeys: nil)
        let journal = try Data(contentsOf: try XCTUnwrap(journals.first).appendingPathComponent("journal.json"))
        XCTAssertFalse(String(decoding: journal, as: UTF8.self).contains(key))
    }
}
