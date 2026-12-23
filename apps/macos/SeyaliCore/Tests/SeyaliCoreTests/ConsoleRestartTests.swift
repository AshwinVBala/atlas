import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// What the phone and the Mac do while the console restarts: its proxy answers 502, 503 or 504 or refuses the
/// connection for a while, and the console comes back without what it only kept in memory.
final class ConsoleRestartTests: XCTestCase {
    let console = URL(string: "https://seyali-admin.internal.paraframes.org")!
    let ref = "srf_YRCLdpWzM0HGU79pIyitOymG8PtxMYhl"

    /// A clock that moves only when the code under test sleeps or waits on the console.
    final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var value = Date(timeIntervalSince1970: 1_800_000_000)
        private(set) var sleeps: [Double] = []
        var now: Date { lock.lock(); defer { lock.unlock() }; return value }
        func advance(_ seconds: Double, sleeping: Bool = false) {
            lock.lock()
            value = value.addingTimeInterval(seconds)
            if sleeping { sleeps.append(seconds) }
            lock.unlock()
        }
        var retry: ConsoleRetry {
            ConsoleRetry(sleep: { [self] seconds in advance(seconds, sleeping: true) }, now: { [self] in now })
        }
    }

    final class Waiting: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: [Bool] = []
        func add(_ value: Bool) { lock.lock(); stored.append(value); lock.unlock() }
        var values: [Bool] { lock.lock(); defer { lock.unlock() }; return stored }
    }

    func testThePhoneWaitsOutARestartingConsoleAndSaysItIsReconnecting() async throws {
        let clock = Clock()
        let transport = FakeTransport()
        transport.enqueue(status: 502, data: Data())
        transport.enqueue(status: 503, data: Data())
        transport.enqueue(data: try Fixture.data("controller-read.json"))
        let waiting = Waiting()
        let phone = ControllerClient(console: console, token: "sey_phone", transport: transport, retry: clock.retry, reconnecting: { waiting.add($0) })
        let read = try await phone.read(.sessionRef(ref))
        XCTAssertNotNil(read.page)
        XCTAssertEqual(transport.recorded.count, 3)
        XCTAssertEqual(clock.sleeps, [0.5, 1])
        XCTAssertEqual(waiting.values, [true, false], "the app shows Reconnecting… while it waits, and stops once the console answers")
    }

    func testThePhoneGivesUpAfterAboutThirtySecondsWithAPlainSentence() async throws {
        let clock = Clock()
        let transport = FakeTransport()
        for _ in 0..<20 { transport.enqueue(status: 502, data: Data("<html>Bad Gateway</html>".utf8)) }
        let phone = ControllerClient(console: console, token: "sey_phone", transport: transport, retry: clock.retry)
        do {
            _ = try await phone.sessions()
            XCTFail("expected the console to stay unavailable")
        } catch let error as ControllerError {
            XCTAssertEqual(error.code, ControllerError.consoleUnavailable)
            XCTAssertEqual(error.message, "The console is restarting. Try again in a moment.")
            XCTAssertTrue(error.retryable)
            XCTAssertFalse(error.message.contains("502"))
        }
        XCTAssertLessThanOrEqual(clock.sleeps.reduce(0, +), 30)
        XCTAssertGreaterThan(clock.sleeps.reduce(0, +), 20)
    }

    func testARefusedConnectionIsWaitedOutButANewTaskIsSentOnce() async throws {
        let clock = Clock()
        let refused = RefusingTransport(failures: 2, then: try Fixture.data("controller-sessions.json"))
        let phone = ControllerClient(console: console, token: "sey_phone", transport: refused, retry: clock.retry)
        _ = try await phone.sessions()
        XCTAssertEqual(refused.calls, 3)

        let transport = FakeTransport()
        transport.enqueue(status: 502, data: Data())
        let creating = ControllerClient(console: console, token: "sey_phone", transport: transport, retry: clock.retry)
        do {
            _ = try await creating.create(ControllerNewTask(computerId: "mac-1", workspaceId: nil, prompt: "Scan the network"))
            XCTFail("expected the 502")
        } catch let error as ControllerError {
            XCTAssertEqual(error.code, ControllerError.consoleUnavailable)
        }
        XCTAssertEqual(transport.recorded.count, 1, "a new task is never sent twice")
    }

    func testAProxyErrorNeverReachesThePersonAsARawStatus() {
        XCTAssertEqual(RunnerHTTPError.from(status: 502, body: Data()).localizedDescription, ConsoleTransient.reconnecting)
        XCTAssertTrue(RunnerHTTPError.from(status: 504, body: Data()).isTransient)
        XCTAssertEqual(SeyaliError.from(status: 503, body: Data("upstream unavailable".utf8)).localizedDescription, ConsoleTransient.message)
        XCTAssertTrue(ConsoleTransient.isTransient(URLError(.cannotConnectToHost)))
        XCTAssertTrue(ConsoleTransient.isTransient(URLError(.networkConnectionLost)))
        XCTAssertFalse(ConsoleTransient.isTransient(URLError(.cannotFindHost)))
        XCTAssertFalse(ConsoleTransient.isTransient(RunnerHTTPError(status: 409, code: "desktop_offline", message: "Offline")))
    }

    func testAnUnansweredRequestStopsWaitingAtTheDeadline() async throws {
        let clock = Clock()
        let transport = PendingTransport(clock: clock, body: try Fixture.data("controller-request-pending.json"))
        let phone = ControllerClient(console: console, token: "sey_phone", transport: transport, retry: clock.retry)
        let started = clock.now
        let result = try await phone.settled { try await phone.read(.sessionRef(ref)) }
        XCTAssertTrue(result.isPending, "the phone stops waiting and says so instead of spinning")
        XCTAssertLessThanOrEqual(clock.now.timeIntervalSince(started), ControllerClient.answerDeadline)
        XCTAssertEqual(transport.waits, [10_000, 15_000], "the read waits ten seconds, then the rest of the deadline")
        XCTAssertEqual(ControllerClient.noAnswer(computer: "Dev's MacBook Pro"), "Dev's MacBook Pro didn't answer. Is Seyali Agent open on it?")
        XCTAssertEqual(ControllerClient.noAnswer(computer: nil), "The computer didn't answer. Is Seyali Agent open on it?")
    }

    func testAfterAResyncEveryHeldSessionIsReportedAgainAndOneTheConsoleForgotIsRetired() async throws {
        let adapter = FakeAdapter()
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, messageCount: 2, observedAt: 1))
        let transport = FakeCoreTransport()
        let store = RunnerMemoryJournal()
        let clock = FakeClock()
        let core = RunnerCore(adapter: adapter, store: store, transport: transport, access: { .all }, clock: { clock.now },
                              operationTimeout: 5, tailInterval: 0)
        try await core.accept(RunnerCommand(commandId: "rsc_one", kind: .create, title: "Scan", prompt: "Scan the network", model: nil,
                                            expiresAt: clock.now + 600_000, workspaceId: "ws_docs"))
        try await core.reconcile()
        let first = transport.reports.count
        XCTAssertGreaterThan(first, 0)
        try await core.reconcile()
        XCTAssertEqual(transport.reports.count, first, "an idle session is reported once")

        try await core.resync()
        try await core.reconcile()
        XCTAssertEqual(transport.reports.count, first + 1, "after a resync it is reported again, so a restarted console learns its state")

        try await core.resync()
        transport.rejection = RunnerReportRejection(code: "command_not_found", lastObservedAt: nil)
        try await core.reconcile()
        XCTAssertEqual(store.journal.commands.first?.retirement, "command_not_found",
                       "a command the console no longer knows is let go, so the phone can open the session again")
        let reopened = try await core.accept(RunnerCommand(commandId: "rsc_two", kind: .attach, title: "Scan", prompt: nil, model: nil,
                                                           expiresAt: clock.now + 600_000, workspaceId: "ws_docs", sessionId: "ses_rscone"))
        XCTAssertEqual(reopened, .delivered(RunnerReceipt(sessionId: "ses_rscone", workspaceId: "ws_docs")))
    }
}

/// Refuses the connection a few times, then answers.
final class RefusingTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var failures: Int
    private let body: Data
    private(set) var calls = 0

    init(failures: Int, then body: Data) {
        self.failures = failures
        self.body = body
    }

    private func take() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        calls += 1
        failures -= 1
        return failures >= 0
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let refuse = take()
        if refuse { throw URLError(.cannotConnectToHost) }
        return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }
}

/// A console whose computer never answers: every request stays pending after the time it was asked to wait.
final class PendingTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let clock: ConsoleRestartTests.Clock
    private let body: Data
    private(set) var waits: [Int] = []

    init(clock: ConsoleRestartTests.Clock, body: Data) {
        self.clock = clock
        self.body = body
    }

    private func record(_ wait: Int) {
        lock.lock()
        waits.append(wait)
        lock.unlock()
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        var wait = 0
        if let data = request.httpBody, let value = try? JSONValue.parse(data) {
            wait = Int(value["waitMs"]?.doubleValue ?? 0)
        } else if let url = request.url, let item = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "waitMs" }) {
            wait = Int(item.value ?? "0") ?? 0
        }
        record(wait)
        clock.advance(Double(wait) / 1000)
        return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }
}
