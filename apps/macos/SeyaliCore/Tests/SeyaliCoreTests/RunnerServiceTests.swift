import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// One poll of the connection loop against the console's recorded answers: the token request, the work list,
/// reports of the Mac's folders and sessions, claims and acknowledgements, token refresh and refusals.
final class RunnerServiceTests: XCTestCase {
    private var root: URL!
    private var docs: String!
    private var engine: FakeRunnerEngine!
    private var http: RoutedTransport!
    private var statuses: StatusLog!
    private var choice: ChoiceBox!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("runner-service-\(UUID().uuidString)")
        docs = WorkspacePath.normalize(root.appendingPathComponent("Launch docs").path)
        try FileManager.default.createDirectory(atPath: docs, withIntermediateDirectories: true)
        engine = FakeRunnerEngine(folders: [RunnerFolder(path: docs, active: true)])
        http = RoutedTransport()
        statuses = StatusLog()
        choice = ChoiceBox(.all)
        http.route("POST /api/den/v1/session-runners/token") { _ in (200, try Fixture.data("runner-token.json")) }
        http.route("GET /api/den/v1/automation-runner/work") { _ in (200, try Fixture.data("runner-work-empty.json")) }
        http.route("PUT /api/den/v1/session-runners/sessions") { _ in (200, try Fixture.data("runner-sessions.json")) }
        http.route("PUT /api/den/v1/automation-runner/inventory") { _ in (200, try Fixture.data("runner-inventory.json")) }
        http.route("GET /api/den/v1/remote-session-requests/pending") { _ in (200, Data(#"{"items":[]}"#.utf8)) }
        http.route("POST /api/den/v1/remote-session-commands/*/complete") { _ in (200, try Fixture.data("runner-complete.json")) }
        http.route("POST /api/den/v1/remote-session-commands/*/session") { _ in (200, try Fixture.data("runner-report.json")) }
        http.route("POST /api/den/v1/remote-session-requests/*/complete") { _ in (200, try Fixture.data("runner-request-complete.json")) }
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private func service(runnerIds: RunnerIdLog = RunnerIdLog()) throws -> RunnerService {
        let choice = self.choice!
        let statuses = self.statuses!
        let settings = RunnerSettings(console: URL(string: "https://seyali-admin.internal.paraframes.org")!, personalKey: "sey_member",
                                      runnerId: "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", appVersion: "1.0.0",
                                      label: { "Dev's MacBook Pro" }, choice: { choice.value }, journalRoot: nil)
        return try RunnerService(settings: settings, engine: engine, http: http, clock: { RunnerServiceTests.recordedAt },
                                 onStatus: { statuses.append($0) }, onRunnerIdChange: { runnerIds.append($0) })
    }

    /// When the fixtures were recorded, half an hour before `runner-token.json` expires, so the recorded token stays
    /// valid however much later the tests run.
    static let recordedAt: Int64 = 1_797_975_011_833 - 30 * 60_000

    /// The recorded create claim, pointed at this test's folder.
    private func createClaim() throws -> Data {
        let text = try Fixture.text("runner-claim-create.json").replacingOccurrences(of: "ws_5b1e0c7d2a9f4e3b8c6d1a2f", with: RunnerWorkspaceID.make(docs))
            .replacingOccurrences(of: #""expiresAt": 1797972011851"#, with: #""expiresAt": 9000000000000"#)
        return Data(text.utf8)
    }

    func testAPollMintsATokenDescribesTheMacAndRunsTheAnnouncedCommand() async throws {
        http.route("GET /api/den/v1/automation-runner/work") { _ in (200, try Fixture.data("runner-work.json")) }
        http.route("POST /api/den/v1/remote-session-commands/*/claim") { _ in (200, try self.createClaim()) }
        let service = try service()
        try await service.pollOnce()

        let token = try XCTUnwrap(http.requests(matching: "POST /api/den/v1/session-runners/token").first)
        XCTAssertEqual(token.value(forHTTPHeaderField: "Authorization"), "Bearer sey_member", "the token is minted with the personal key")
        let registration = try JSONDecoder().decode(RunnerRegistration.self, from: token.httpBody ?? Data())
        XCTAssertEqual(registration, RunnerRegistration(runnerId: "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", appVersion: "1.0.0"))
        let work = try XCTUnwrap(http.requests(matching: "GET /api/den/v1/automation-runner/work").first)
        XCTAssertTrue(work.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer eyJ") == true, "everything else uses the runner token")

        let report = try JSONDecoder().decode(RunnerSessionReport.self, from: http.requests(matching: "PUT /api/den/v1/session-runners/sessions").first?.httpBody ?? Data())
        XCTAssertEqual(report.access, .all)
        XCTAssertTrue(report.chosen)
        let inventory = try JSONDecoder().decode(RunnerInventory.self, from: http.requests(matching: "PUT /api/den/v1/automation-runner/inventory").first?.httpBody ?? Data())
        XCTAssertEqual(inventory.computer.label, "Dev's MacBook Pro")
        XCTAssertEqual(inventory.workspaces.map(\.name), ["Launch docs"])

        XCTAssertEqual(engine.prompts.map(\.messageID), ["msg_rsc4c27753f81ae3d02d7bb3edea43377fc"])
        XCTAssertEqual(engine.started, ["ses_rsc4c27753f81ae3d02d7bb3edea43377fc"])
        let complete = try XCTUnwrap(http.requests(matching: "POST /api/den/v1/remote-session-commands/*/complete").first)
        XCTAssertEqual(try JSONDecoder().decode(RunnerCompletion.self, from: complete.httpBody ?? Data()),
                       .delivered(RunnerReceipt(sessionId: "ses_rsc4c27753f81ae3d02d7bb3edea43377fc", workspaceId: RunnerWorkspaceID.make(docs))))
        XCTAssertFalse(http.requests(matching: "POST /api/den/v1/remote-session-commands/*/session").isEmpty, "progress is reported in the same poll")
        XCTAssertEqual(statuses.last?.connection, .connected)
        XCTAssertNotNil(statuses.last?.lastConnectedAt)
        XCTAssertEqual(statuses.last?.access, .all)

        // A second poll reuses the token, does not report unchanged folders again, lists the new session, and a
        // repeated work item does not start it twice.
        try await service.pollOnce()
        XCTAssertEqual(http.requests(matching: "POST /api/den/v1/session-runners/token").count, 1)
        XCTAssertEqual(http.requests(matching: "PUT /api/den/v1/automation-runner/inventory").count, 1)
        let listed = try JSONDecoder().decode(RunnerSessionReport.self, from: http.requests(matching: "PUT /api/den/v1/session-runners/sessions").last?.httpBody ?? Data())
        XCTAssertEqual(listed.sessions.map(\.sessionId), ["ses_rsc4c27753f81ae3d02d7bb3edea43377fc"])
        XCTAssertEqual(engine.prompts.count, 1)
        XCTAssertEqual(http.requests(matching: "POST /api/den/v1/remote-session-commands/*/complete").count, 1)
    }

    func testAnUnauthorizedRunnerTokenIsMintedAgainOnce() async throws {
        var refused = false
        http.route("GET /api/den/v1/automation-runner/work") { _ in
            if !refused {
                refused = true
                return (401, try Fixture.data("runner-unauthorized.json"))
            }
            return (200, try Fixture.data("runner-work-empty.json"))
        }
        try await service().pollOnce()
        XCTAssertEqual(http.requests(matching: "POST /api/den/v1/session-runners/token").count, 2)
    }

    func testAnIdentityConflictTakesANewRunnerId() async throws {
        var conflicted = false
        http.route("POST /api/den/v1/session-runners/token") { _ in
            if !conflicted {
                conflicted = true
                return (409, try Fixture.data("runner-token-conflict.json"))
            }
            return (200, try Fixture.data("runner-token.json"))
        }
        let ids = RunnerIdLog()
        try await service(runnerIds: ids).pollOnce()
        let minted = http.requests(matching: "POST /api/den/v1/session-runners/token").compactMap { try? JSONDecoder().decode(RunnerRegistration.self, from: $0.httpBody ?? Data()) }
        XCTAssertEqual(minted.count, 2)
        XCTAssertNotEqual(minted[0].runnerId, minted[1].runnerId)
        XCTAssertEqual(ids.values, [minted[1].runnerId], "the app keeps the new id")
    }

    func testADisconnectedComputerStopsUntilTheMemberSignsInAgain() async throws {
        http.route("GET /api/den/v1/automation-runner/work") { _ in
            (403, Data(#"{"error":"computer_disconnected","message":"Disconnected by your organization"}"#.utf8))
        }
        let service = try service()
        do {
            try await service.pollOnce()
            XCTFail("a disconnected computer does nothing")
        } catch {}
        XCTAssertEqual(statuses.last?.connection, .disconnected)
        do {
            try await service.pollOnce()
            XCTFail("and keeps doing nothing")
        } catch {}
        XCTAssertEqual(http.requests(matching: "GET /api/den/v1/automation-runner/work").count, 1)
    }

    func testWithAccessOffTheReportIsEmptyAndCommandsAreRefusedWithoutTouchingTheEngine() async throws {
        choice.value = .off
        engine.add(RunnerEngineSession(id: "ses_local", title: "Local", directory: docs, updated: 1))
        http.route("GET /api/den/v1/automation-runner/work") { _ in (200, try Fixture.data("runner-work.json")) }
        http.route("POST /api/den/v1/remote-session-commands/*/claim") { _ in (200, try self.createClaim()) }
        try await service().pollOnce()
        let report = try JSONDecoder().decode(RunnerSessionReport.self, from: http.requests(matching: "PUT /api/den/v1/session-runners/sessions").first?.httpBody ?? Data())
        XCTAssertEqual(report.access, .off)
        XCTAssertTrue(report.sessions.isEmpty)
        let complete = try JSONDecoder().decode(RunnerCompletion.self, from: http.requests(matching: "POST /api/den/v1/remote-session-commands/*/complete").first?.httpBody ?? Data())
        XCTAssertEqual(complete.error?.code, "remote_access_off")
        XCTAssertTrue(engine.created.isEmpty)
        XCTAssertTrue(engine.prompts.isEmpty)
    }

    func testSessionsStartedOnTheMacAreListedOnlyWhileAllSessionsAreAllowed() async throws {
        engine.add(RunnerEngineSession(id: "ses_local", title: "Quarterly numbers", directory: docs, updated: 1_766_400_000_000))
        choice.value = .created
        let service = try service()
        try await service.pollOnce()
        var report = try JSONDecoder().decode(RunnerSessionReport.self, from: http.requests(matching: "PUT /api/den/v1/session-runners/sessions").last?.httpBody ?? Data())
        XCTAssertEqual(report.access, .created)
        XCTAssertTrue(report.sessions.isEmpty)

        choice.value = .all
        await service.choiceChanged()
        try await service.pollOnce()
        report = try JSONDecoder().decode(RunnerSessionReport.self, from: http.requests(matching: "PUT /api/den/v1/session-runners/sessions").last?.httpBody ?? Data())
        XCTAssertEqual(report.access, .all)
        XCTAssertEqual(report.sessions.map(\.sessionId), ["ses_local"])
        XCTAssertEqual(report.sessions.first?.workspaceId, RunnerWorkspaceID.make(docs))
    }

    func testAfterTheConsoleWasUnreachableTheMacSendsWhatItKnowsAgain() async throws {
        let service = try service()
        try await service.pollOnce()
        try await service.pollOnce()
        XCTAssertEqual(http.requests(matching: "PUT /api/den/v1/session-runners/sessions").count, 1, "an unchanged list is sent once")
        XCTAssertEqual(http.requests(matching: "PUT /api/den/v1/automation-runner/inventory").count, 1)

        // The console restarts: its proxy answers 502, and it comes back without what it kept in memory.
        http.route("GET /api/den/v1/automation-runner/work") { _ in (502, Data()) }
        do {
            try await service.pollOnce()
            XCTFail("expected the 502")
        } catch {
            XCTAssertEqual(error.localizedDescription, ConsoleTransient.reconnecting, "never a raw proxy status")
        }
        http.route("GET /api/den/v1/automation-runner/work") { _ in (200, try Fixture.data("runner-work-empty.json")) }
        try await service.pollOnce()
        XCTAssertEqual(http.requests(matching: "PUT /api/den/v1/session-runners/sessions").count, 2, "the sessions are sent again")
        XCTAssertEqual(http.requests(matching: "PUT /api/den/v1/automation-runner/inventory").count, 2, "and the folders")
    }

    func testRequestsArePickedUpFromThePendingList() async throws {
        http.route("GET /api/den/v1/automation-runner/work") { _ in (200, try Fixture.data("runner-work.json")) }
        http.route("POST /api/den/v1/remote-session-commands/*/claim") { _ in (200, try self.createClaim()) }
        let service = try service()
        try await service.pollOnce()
        http.route("GET /api/den/v1/automation-runner/work") { _ in
            (200, Data(#"{"items":[{"kind":"remote_session_request","requestId":"rsr_820770c1b9d779aeb9d9cbb79475e6bf"}],"sessionAccess":{"ceiling":"all","optIn":false}}"#.utf8))
        }
        http.route("GET /api/den/v1/remote-session-requests/pending") { _ in (200, try Fixture.data("runner-pending.json")) }
        http.route("POST /api/den/v1/remote-session-requests/*/claim") { _ in
            let text = try Fixture.text("runner-claim-send.json")
                .replacingOccurrences(of: "ses_new1", with: "ses_rsc4c27753f81ae3d02d7bb3edea43377fc")
                .replacingOccurrences(of: "ws_5b1e0c7d2a9f4e3b8c6d1a2f", with: RunnerWorkspaceID.make(self.docs))
                .replacingOccurrences(of: #""expiresAt": 1797971531900"#, with: #""expiresAt": 9000000000000"#)
            return (200, Data(text.utf8))
        }
        try await service.pollOnce()
        XCTAssertEqual(engine.prompts.map(\.text), ["Draft the launch email", "Add a short PS"])
        let complete = try XCTUnwrap(http.requests(matching: "POST /api/den/v1/remote-session-requests/*/complete").first)
        XCTAssertEqual(try JSONDecoder().decode(RunnerRequestCompletion.self, from: complete.httpBody ?? Data()),
                       .done(.send(messageId: "msg_k3j2h1", alreadyPresent: false)))
    }
}

// MARK: Fakes

/// Answers each request from a handler chosen by method and path (`*` matches one path segment), and records it.
final class RoutedTransport: HTTPTransport, @unchecked Sendable {
    typealias Handler = (URLRequest) throws -> (Int, Data)
    private let lock = NSLock()
    private var routes: [(String, Handler)] = []
    private var recorded: [URLRequest] = []

    func route(_ pattern: String, _ handler: @escaping Handler) {
        lock.lock()
        routes.removeAll { $0.0 == pattern }
        routes.append((pattern, handler))
        lock.unlock()
    }

    func requests(matching pattern: String) -> [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return recorded.filter { RoutedTransport.matches(pattern, $0) }
    }

    static func matches(_ pattern: String, _ request: URLRequest) -> Bool {
        let parts = pattern.split(separator: " ", maxSplits: 1).map(String.init)
        guard parts.count == 2, request.httpMethod == parts[0], let path = request.url?.path else { return false }
        let want = parts[1].split(separator: "/")
        let have = path.split(separator: "/")
        return want.count == have.count && zip(want, have).allSatisfy { $0 == "*" || $0 == $1 }
    }

    private func handler(for request: URLRequest) -> Handler? {
        lock.lock()
        defer { lock.unlock() }
        recorded.append(request)
        return routes.last(where: { RoutedTransport.matches($0.0, request) })?.1
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let handler = self.handler(for: request)
        guard let handler = handler else { throw URLError(.unsupportedURL) }
        let (status, body) = try handler(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        return (body, response)
    }
}

final class StatusLog: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [RunnerServiceStatus] = []
    func append(_ status: RunnerServiceStatus) { lock.lock(); values.append(status); lock.unlock() }
    var last: RunnerServiceStatus? { lock.lock(); defer { lock.unlock() }; return values.last }
}

final class RunnerIdLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [String] = []
    func append(_ id: String) { lock.lock(); stored.append(id); lock.unlock() }
    var values: [String] { lock.lock(); defer { lock.unlock() }; return stored }
}

final class ChoiceBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: RunnerAccess?
    init(_ value: RunnerAccess?) { stored = value }
    var value: RunnerAccess? {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
}
