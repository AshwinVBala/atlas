import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// The console restarts while a phone follows sessions on a Mac. Real console process on a SQLite file behind a proxy
/// that answers 502 while it is down, real `seyali serve`, the runner with the app's engine calls, the phone's client.
/// `node apps/macos/Scripts/restart-live.mts` prints the variables; skipped unless `SEYALI_TEST_CONSOLE_RESTART` is set.
final class ConsoleRestartLiveTests: XCTestCase {
    private func eventually(_ what: String, timeout: Double = 30, _ check: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if (try? await check()) == true { return }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        XCTFail("timed out waiting for \(what)")
        throw XCTSkip("timed out")
    }

    func testSessionsStayReadableAcrossAConsoleRestart() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_CONSOLE_URL"], let console = URL(string: address), let key = environment["SEYALI_TEST_CONSOLE_KEY"],
              let engineAddress = environment["SEYALI_TEST_ENGINE_URL"], let engineURL = URL(string: engineAddress),
              let password = environment["SEYALI_TEST_ENGINE_PASSWORD"], let directory = environment["SEYALI_TEST_DIRECTORY"],
              let restartAddress = environment["SEYALI_TEST_CONSOLE_RESTART"], let restartURL = URL(string: restartAddress) else {
            throw XCTSkip("Run apps/macos/Scripts/restart-live.mts and set the variables it prints")
        }
        let log = RestartLog()
        defer { print(log.text) }
        let client = EngineClient(baseURL: engineURL, password: password)
        let folder = WorkspacePath.normalize(directory)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("restart-live-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }

        let typed = try await client.createSession(directory: folder, title: "Model training")
        try await client.runnerPrompt(sessionID: typed.id, messageID: "msg_typed" + UUID().uuidString.replacingOccurrences(of: "-", with: ""), text: "Train the model")
        try await eventually("the Mac's turn to end") {
            let count = try await client.messages(sessionID: typed.id, limit: 10).count
            let busy = try await client.runnerSession(id: typed.id).busy
            return count >= 2 && !busy
        }

        let engine = EngineRunnerEngine(client: client, folders: [RunnerFolder(path: folder, active: true)])
        let runnerId = RunnerRegistration.newRunnerId()
        let settings = RunnerSettings(console: console, personalKey: key, runnerId: runnerId, appVersion: "1.0.0", label: { "Dev's MacBook Pro" },
                                      choice: { .all }, journalRoot: root.appendingPathComponent("remote"))
        var service = try RunnerService(settings: settings, engine: engine, http: LoggingTransport(log, "mac"), log: { log.add("mac: \($0)") })
        await service.start()

        let phone = ControllerClient(console: console, token: key, transport: LoggingTransport(log, "phone", ControllerClient.defaultTransport()))
        func row(_ sessionId: String) async throws -> ControllerSession? {
            try await phone.sessions().sessions.first { $0.computerId == runnerId && $0.sessionId == sessionId }
        }

        // Started on the Mac, opened on the phone.
        try await eventually("the Mac's session on the phone") {
            let found = try await row(typed.id)
            return found != nil
        }
        let typedRow = try await row(typed.id)
        let attached = try XCTUnwrap(typedRow)
        let opened = try await phone.open(attached)
        XCTAssertEqual(opened, .opened(sessionRef: attached.sessionRef))
        let typedRef = try XCTUnwrap(attached.sessionRef)

        // Started from the phone.
        let workspaceId = RunnerWorkspaceID.make(folder)
        let command = try await phone.create(ControllerNewTask(computerId: runnerId, workspaceId: workspaceId, prompt: "Scan the network"), waitMs: 15_000)
        XCTAssertTrue(command.isDelivered, "\(command)")
        let createdRef = try XCTUnwrap(command.sessionRef)
        let createdId = try XCTUnwrap(command.sessionId)
        try await eventually("the phone's session to go idle") {
            let found = try await row(createdId)
            return found?.state == "idle"
        }
        for ref in [typedRef, createdRef] {
            let before = try await phone.settle(try await phone.read(.sessionRef(ref), limit: 30))
            XCTAssertNotNil(before.page, "before the restart: \(before)")
        }

        // Read, from the phone, the way the app does: list, then read the transcript, all within the phone's deadline.
        func readable(_ label: String, _ sessionId: String, _ ref: String) async throws {
            try await eventually("\(label): \(sessionId) reachable", timeout: 45) {
                let listed = try await row(sessionId)
                return listed?.isReachable == true && listed?.sessionRef == ref
            }
            let started = Date()
            let result = try await phone.settled { try await phone.read(.sessionRef(ref), limit: 30) }
            log.add("\(label): read \(sessionId) -> \(result.state) in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
            XCTAssertNotNil(result.page, "\(label): \(result)")
            XCTAssertLessThan(Date().timeIntervalSince(started), ControllerClient.answerDeadline + 1)
        }
        func restartConsole(_ label: String, forget: Bool = false) async throws {
            var restart = URLRequest(url: restartURL.appending(queryItems: [URLQueryItem(name: "downMs", value: "3000"),
                                                                             URLQueryItem(name: "forget", value: forget ? "1" : "0")]))
            restart.httpMethod = "POST"
            log.add("=== \(label): restarting the console")
            let started = Date()
            _ = try await URLSessionTransport().send(restart)
            log.add("=== \(label): console back after \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
        }

        // The console restarts with the same database while the Mac keeps running: both sessions stay reachable, and
        // a follow-up from the phone reaches the Mac.
        try await restartConsole("console restart")
        try await readable("after the console restart", typed.id, typedRef)
        try await readable("after the console restart", createdId, createdRef)
        let before = try await client.messages(sessionID: createdId, limit: 50).count
        let sent = try await phone.settled {
            try await phone.send(.sessionRef(createdRef), prompt: "Also check the firewall", messageId: ControllerClient.newMessageId())
        }
        XCTAssertEqual(sent.state, "sent", "\(sent)")
        try await eventually("the follow-up answered on the Mac", timeout: 30) {
            let count = try await client.messages(sessionID: createdId, limit: 50).count
            return count >= before + 2
        }

        // The Mac app quits and opens again: same journal, same runner id.
        await service.stop()
        service = try RunnerService(settings: settings, engine: engine, http: LoggingTransport(log, "mac2"), log: { log.add("mac2: \($0)") })
        await service.start()
        try await readable("after the Mac restart", typed.id, typedRef)
        try await readable("after the Mac restart", createdId, createdRef)

        // A console that already lost which command held each session (as before it kept them): the sessions come
        // back attachable, and both open again from the phone, the one the phone started too.
        try await restartConsole("console restart without its holders", forget: true)
        for (sessionId, ref) in [(typed.id, typedRef), (createdId, createdRef)] {
            var listed: ControllerSession?
            try await eventually("\(sessionId) listed again", timeout: 45) {
                listed = try await row(sessionId)
                return listed != nil
            }
            let session = try XCTUnwrap(listed)
            if !session.isReachable {
                let opened = try await phone.open(session, firstWaitMs: 15_000)
                log.add("reopen \(sessionId): \(opened)")
                XCTAssertEqual(opened, .opened(sessionRef: ref))
            }
            try await readable("after reopening", sessionId, ref)
        }
        await service.stop()
    }
}

final class RestartLog: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    private let start = Date()
    func add(_ line: String) {
        lock.lock()
        let stamped = String(format: "%7.2f ", Date().timeIntervalSince(start)) + line
        lines.append(stamped)
        lock.unlock()
        if ProcessInfo.processInfo.environment["SEYALI_TEST_RESTART_TRACE"] != nil { print(stamped) }
    }
    var text: String { lock.lock(); defer { lock.unlock() }; return lines.joined(separator: "\n") }
}

struct LoggingTransport: HTTPTransport {
    let log: RestartLog
    let side: String
    let inner: any HTTPTransport

    init(_ log: RestartLog, _ side: String, _ inner: any HTTPTransport = RunnerConsole.defaultTransport()) {
        self.log = log
        self.side = side
        self.inner = inner
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        do {
            let (data, response) = try await inner.send(request)
            let summary = response.statusCode >= 300 ? " " + String(decoding: data.prefix(160), as: UTF8.self) : ""
            log.add("\(side) \(request.httpMethod ?? "GET") \(path) -> \(response.statusCode)\(summary)")
            return (data, response)
        } catch {
            log.add("\(side) \(request.httpMethod ?? "GET") \(path) -> error \(error.localizedDescription)")
            throw error
        }
    }
}
