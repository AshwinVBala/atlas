import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import SeyaliCore

/// Cloud handoff end to end: a real console with its cloud engine, a real "Mac" engine and a scripted model, started
/// by `apps/macos/Scripts/handoff-live.mts`, whose printed variables (`SEYALI_TEST_HANDOFF=1` and the console and
/// engine ones) this test reads. Skipped otherwise. A task starts on the Mac, is saved after its first step, moves on
/// quit, changes files in the cloud, and comes back: files applied with one conflict, the session replaced and
/// continued, the cloud copy deleted.
final class HandoffLiveTests: XCTestCase {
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
            guard (200..<300).contains(response.statusCode) else { throw RunnerHTTPError.from(status: response.statusCode, body: data) }
            return try JSONValue.parse(data)
        }
    }

    private func eventually<T>(_ what: String, timeout: Double = 60, _ probe: () async throws -> T?) async throws -> T {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let value = try await probe() { return value }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        XCTFail("timed out waiting for \(what)")
        throw XCTSkip("timed out")
    }

    private func mint(_ console: URL, key: String, runnerId: String) async throws -> String {
        try await RunnerConsole(console: console).mint(personalKey: key, registration: RunnerRegistration(runnerId: runnerId, appVersion: "1.0.0")).token
    }

    func testATaskMovesOnQuitContinuesInTheCloudAndComesBack() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard environment["SEYALI_TEST_HANDOFF"] == "1", let address = environment["SEYALI_TEST_CONSOLE_URL"], let console = URL(string: address),
              let key = environment["SEYALI_TEST_CONSOLE_KEY"], let engineAddress = environment["SEYALI_TEST_ENGINE_URL"],
              let engineURL = URL(string: engineAddress), let password = environment["SEYALI_TEST_ENGINE_PASSWORD"],
              let directory = environment["SEYALI_TEST_DIRECTORY"] else {
            throw XCTSkip("Run apps/macos/Scripts/handoff-live.mts and set the variables it prints")
        }
        let folder = WorkspacePath.normalize(URL(fileURLWithPath: directory).appendingPathComponent("launch-\(UUID().uuidString.prefix(6))").path)
        try FileManager.default.createDirectory(atPath: folder + "/src", withIntermediateDirectories: true)
        try Data("export const version = 1\n".utf8).write(to: URL(fileURLWithPath: folder + "/src/app.ts"))
        try Data("readme\n".utf8).write(to: URL(fileURLWithPath: folder + "/README.md"))
        let workspaceId = RunnerWorkspaceID.make(folder)
        let runnerId = RunnerRegistration.newRunnerId()
        let store = HandoffStore(root: URL(fileURLWithPath: directory).appendingPathComponent("store-\(runnerId)"))
        let engine = EngineClient(baseURL: engineURL, password: password)
        let phone = Phone(console: console, key: key)

        // The Mac: handoff on, a task that finishes one step and is in the middle of the next.
        let macConsole = try HandoffConsole(console: console, tokens: HandoffFixedToken(try await mint(console, key: key, runnerId: runnerId)))
        let settings = try await macConsole.setEnabled(true)
        XCTAssertTrue(settings.savesCheckpoints)
        let model = try await eventually("the engine's models") {
            try await engine.models(directory: folder).first { $0.providerID == ModelCatalog.engineProviderID }
        }
        let session = try await engine.createSession(directory: folder, title: "Update the files", model: model.ref)
        try await engine.prompt(sessionID: session.id, text: "Update the files")
        let stepAt: Int64 = try await eventually("the Mac's first step") {
            let export = try JSONValue.parse(try await engine.exportSession(sessionID: session.id))
            let done = export["messages"]?.arrayValue?.contains { $0["type"]?.stringValue == "assistant" && $0["time"]?["completed"] != nil } ?? false
            return done && FileManager.default.fileExists(atPath: folder + "/step1.txt") ? Int64(Date().timeIntervalSince1970 * 1000) : nil
        }
        let busy = try await engine.isRunning(sessionID: session.id)
        XCTAssertTrue(busy, "the Mac is in the middle of its second step")
        let input = HandoffCheckpointInput(workspaceId: workspaceId, sessionId: session.id, folder: folder, folderName: "launch", status: .running, stepAt: stepAt)
        let status = try await macConsole.report(HandoffStatusReport(workspaceId: workspaceId, sessionId: session.id, folderName: "launch", status: .running, lastStepAt: stepAt))
        XCTAssertEqual(status?.state, .local)
        let checkpointer = HandoffCheckpointer(console: macConsole, engine: engine, store: store)
        guard case .saved(let first, let uploaded, _) = try await checkpointer.checkpoint(input, settings: settings) else { return XCTFail("the first checkpoint is saved") }
        XCTAssertEqual(uploaded, 4, "three files and the session")
        XCTAssertEqual(Set(first.entries.map(\.path)), ["README.md", "src/app.ts", "step1.txt"])

        // Quit: a last checkpoint (nothing changed, so nothing is sent) and the request to move now.
        let quit = await HandoffQuit.leave([input], checkpointer: checkpointer, console: macConsole, settings: settings, timeout: 8)
        XCTAssertFalse(quit.timedOut)
        XCTAssertEqual(quit.moving, [session.id])
        _ = try await engine.interrupt(sessionID: session.id)
        try Data("the Mac's own readme\n".utf8).write(to: URL(fileURLWithPath: folder + "/README.md"))

        // The cloud continues and the phone sees it under Cloud.
        let cloudRef: String = try await eventually("the cloud to change the files", timeout: 120) {
            let listed = try await phone.call("GET", "/v1/sessions")
            guard let cloud = listed["computers"]?.arrayValue?.first(where: { $0["kind"]?.stringValue == "cloud" })?["computerId"]?.stringValue,
                  let ref = listed["sessions"]?.arrayValue?.first(where: { $0["computerId"]?.stringValue == cloud && $0["sessionId"]?.stringValue == session.id })?["sessionRef"]?.stringValue
            else { return nil }
            let read = try await phone.call("POST", "/v1/remote-sessions/read", .object(["sessionRef": .string(ref), "waitMs": .number(5_000)]))
            return read.jsonString().contains("printf 'cloud") ? ref : nil
        }
        XCTAssertFalse(cloudRef.isEmpty)

        // The Mac opens again: a new runner token for the same Mac brings the session back.
        let reopened = try HandoffConsole(console: console, tokens: HandoffFixedToken(try await mint(console, key: key, runnerId: runnerId)))
        let ready: Handoff = try await eventually("the return package", timeout: 90) {
            try await reopened.returns(waitMs: 20_000).first { $0.sessionId == session.id && $0.returnReady }
        }
        let package = try await reopened.returnPackage(handoffId: ready.handoffId)
        XCTAssertTrue(package.resume, "the cloud was mid-task when it paused")
        let outcome = try await HandoffReturner(console: reopened, engine: engine, store: store).bringBack(handoffId: ready.handoffId, folder: folder)
        XCTAssertEqual(outcome.conflicts, [HandoffConflict(path: "README.md", cloudCopy: "README.cloud.md")])
        XCTAssertEqual(outcome.changed, 2)
        XCTAssertTrue(outcome.resumed)
        XCTAssertEqual(try String(contentsOfFile: folder + "/out.txt"), "cloud\n")
        XCTAssertEqual(try String(contentsOfFile: folder + "/src/app.ts"), "export const version = 2\n")
        XCTAssertEqual(try String(contentsOfFile: folder + "/README.md"), "the Mac's own readme\n")
        XCTAssertEqual(try String(contentsOfFile: folder + "/README.cloud.md"), "cloud readme\n")

        // The Mac's session is the cloud's, and it continues here.
        let text = try await eventually("the Mac to continue") { () -> String? in
            let text = String(decoding: try await engine.exportSession(sessionID: session.id), as: UTF8.self)
            return text.contains("Back on the Mac, all done.") ? text : nil
        }
        XCTAssertTrue(text.contains("printf 'cloud"), "the cloud's step is in the Mac's conversation")
        XCTAssertTrue(text.contains("Files both changed: README.cloud.md."))

        // The console deleted the cloud copy.
        let after = try await reopened.sessions().first { $0.handoffId == ready.handoffId }
        XCTAssertEqual(after?.state, .returned)
        XCTAssertNil(after?.checkpoint, "content is deleted, only the record stays")
        do {
            _ = try await reopened.download(sha256: package.session.sha256)
            XCTFail("the package's blobs are gone")
        } catch let error as RunnerHTTPError {
            XCTAssertEqual(error.status, 404)
        }
        let listed = try await phone.call("GET", "/v1/sessions")
        XCTAssertFalse(listed["computers"]?.arrayValue?.contains { $0["kind"]?.stringValue == "cloud" } ?? true, "the Cloud left the phone")
    }
}
