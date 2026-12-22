import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// "Open on this iPhone" for a session typed on the Mac, with nothing faked: a real console, a real `seyali serve`,
/// the runner with the app's engine calls, and the phone's client. Runs when `SEYALI_TEST_CONSOLE_URL`,
/// `SEYALI_TEST_CONSOLE_KEY`, `SEYALI_TEST_ENGINE_URL`, `SEYALI_TEST_ENGINE_PASSWORD` and `SEYALI_TEST_DIRECTORY` are
/// set, and is skipped otherwise.
final class RunnerAttachLiveTests: XCTestCase {
    private func eventually(_ what: String, timeout: Double = 20, _ check: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await check() { return }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTFail("timed out waiting for \(what)")
        throw XCTSkip("timed out")
    }

    func testThePhoneOpensASessionTypedOnTheMac() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_CONSOLE_URL"], let console = URL(string: address), let key = environment["SEYALI_TEST_CONSOLE_KEY"],
              let engineAddress = environment["SEYALI_TEST_ENGINE_URL"], let engineURL = URL(string: engineAddress),
              let password = environment["SEYALI_TEST_ENGINE_PASSWORD"], let directory = environment["SEYALI_TEST_DIRECTORY"] else {
            throw XCTSkip("Set SEYALI_TEST_CONSOLE_URL, SEYALI_TEST_CONSOLE_KEY, SEYALI_TEST_ENGINE_URL, SEYALI_TEST_ENGINE_PASSWORD and SEYALI_TEST_DIRECTORY to run")
        }
        let client = EngineClient(baseURL: engineURL, password: password)
        let folder = WorkspacePath.normalize(directory)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("attach-live-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }

        // Typed on the Mac: the chat creates sessions in the sidebar's folder, straight on the engine.
        let typed = try await client.createSession(directory: folder, title: "Typed on the Mac")
        let slow = try await client.createSession(directory: folder, title: "Slow to open")
        let gone = try await client.createSession(directory: folder, title: "Deleted on the Mac")
        defer { Task { for id in [typed.id, slow.id] { try? await client.delete(sessionID: id) } } }

        let engine = EngineRunnerEngine(client: client, folders: [RunnerFolder(path: folder, active: true)])
        let runnerId = RunnerRegistration.newRunnerId()
        let settings = RunnerSettings(console: console, personalKey: key, runnerId: runnerId, appVersion: "1.0.0", label: { "Live Mac" },
                                      choice: { .all }, journalRoot: root.appendingPathComponent("remote"))
        let service = try RunnerService(settings: settings, engine: engine)
        await service.start()
        defer { Task { await service.stop() } }

        let phone = ControllerClient(console: console, token: key)
        func listed(_ sessionId: String) async throws -> ControllerSession {
            var found: ControllerSession?
            try await eventually("\(sessionId) on the phone") {
                found = try await phone.sessions().sessions.first { $0.computerId == runnerId && $0.sessionId == sessionId }
                return found != nil
            }
            return try XCTUnwrap(found)
        }

        // Opened: the session flips to reachable under the same row, and the phone reads it.
        let session = try await listed(typed.id)
        XCTAssertEqual(session.reach, "attachable")
        XCTAssertEqual(session.workspaceId, RunnerWorkspaceID.make(folder))
        let seen = StatesSeen()
        let opened = try await phone.open(session) { seen.add($0) }
        XCTAssertEqual(opened, .opened(sessionRef: session.sessionRef))
        XCTAssertEqual(seen.states, [.opening])
        let row = try await phone.sessions().sessions.first { $0.key == session.key }
        XCTAssertEqual(row?.isReachable, true)
        let read = try await phone.settle(try await phone.read(.sessionRef(try XCTUnwrap(session.sessionRef)), limit: 30))
        XCTAssertNotNil(read.page, "\(read)")

        // Waiting: a Mac slower than the first wait shows as waiting, and the phone keeps polling until it opens.
        let slowRow = try await listed(slow.id)
        engine.delay = 3
        let slowSeen = StatesSeen()
        let slowOpened = try await phone.open(slowRow, firstWaitMs: 1_000) { slowSeen.add($0) }
        engine.delay = 0
        XCTAssertEqual(slowOpened, .opened(sessionRef: slowRow.sessionRef))
        XCTAssertEqual(slowSeen.states, [.opening, .waiting])

        // Failed: a session deleted on the Mac after it was listed comes back with the Mac's reason.
        let goneRow = try await listed(gone.id)
        try await client.delete(sessionID: gone.id)
        let refused = try await phone.open(goneRow)
        XCTAssertEqual(refused, .failed("That session is not in this folder on this computer."))
    }
}

private final class StatesSeen: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [ControllerAttachState] = []
    func add(_ state: ControllerAttachState) { lock.lock(); stored.append(state); lock.unlock() }
    var states: [ControllerAttachState] { lock.lock(); defer { lock.unlock() }; return stored }
}

/// The app's `MacRunnerEngine`, with a fixed sidebar: every engine call goes through `EngineClient` as in the app.
final class EngineRunnerEngine: RunnerEngine, @unchecked Sendable {
    let client: EngineClient
    let sidebar: [RunnerFolder]
    /// Seconds each session lookup takes, for a Mac that is slow to answer.
    var delay: Double {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
    private let lock = NSLock()
    private var stored: Double = 0

    init(client: EngineClient, folders: [RunnerFolder]) {
        self.client = client
        self.sidebar = folders
    }

    func folders() async -> [RunnerFolder] { sidebar }
    func includeFolder(_ path: String) async -> Bool { false }
    func modelOptions() async -> [ModelOption] { [] }
    func sessionStarted(_ session: RunnerEngineSession) async {}

    func session(id: String) async throws -> RunnerEngineSession {
        if delay > 0 { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
        return try await client.runnerSession(id: id)
    }

    func sessions(directory: String, limit: Int) async throws -> [RunnerEngineSession] {
        try await client.runnerSessions(directory: directory, limit: limit)
    }

    func createSession(directory: String, id: String, title: String, model: EngineModelRef?, metadata: [String: JSONValue]) async throws -> RunnerEngineSession {
        try await client.runnerCreateSession(directory: directory, id: id, title: title, model: model, metadata: metadata)
    }

    func messages(sessionID: String, limit: Int) async throws -> [EngineMessage] { try await client.messages(sessionID: sessionID, limit: limit) }

    func isRunning(sessionID: String) async throws -> Bool {
        do {
            return try await client.runnerActiveSessions().contains(sessionID)
        } catch SeyaliError.http(404, _, _) {
            return try await client.runnerSession(id: sessionID).busy
        }
    }

    func switchModel(sessionID: String, model: EngineModelRef) async throws { try await client.switchModel(sessionID: sessionID, model: model) }
    func prompt(sessionID: String, messageID: String, text: String) async throws { try await client.runnerPrompt(sessionID: sessionID, messageID: messageID, text: text) }
    func interrupt(sessionID: String) async throws -> Bool { try await client.interrupt(sessionID: sessionID) }
    func permissions(sessionID: String) async throws -> [PermissionRequest] { try await client.permissions(sessionID: sessionID) }
    func forms(sessionID: String) async throws -> [JSONValue] { try await client.runnerForms(sessionID: sessionID) }

    func replyPermission(sessionID: String, requestID: String, decision: PermissionDecision) async throws {
        try await client.reply(sessionID: sessionID, requestID: requestID, decision: decision)
    }

    func replyForm(sessionID: String, formID: String, values: [String: JSONValue]) async throws {
        try await client.runnerReplyForm(sessionID: sessionID, formID: formID, values: values)
    }

    func cancelForm(sessionID: String, formID: String) async throws { try await client.runnerCancelForm(sessionID: sessionID, formID: formID) }
}
