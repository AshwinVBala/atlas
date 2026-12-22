import XCTest
@testable import SeyaliCore

/// The durable side: journal before acting, acknowledgements that are repeated but never redone, replay after a
/// crash, the owner's access choice, receipts, stop guards, answer replay and progress reporting.
final class RunnerCoreTests: XCTestCase {
    private var adapter: FakeAdapter!
    private var transport: FakeCoreTransport!
    private var store: RunnerMemoryJournal!
    private var clock: FakeClock!
    private var access: AccessBox!

    override func setUp() {
        adapter = FakeAdapter()
        transport = FakeCoreTransport()
        store = RunnerMemoryJournal()
        clock = FakeClock()
        access = AccessBox(.created)
    }

    private func core(adapter: FakeAdapter? = nil) -> RunnerCore {
        let clock = self.clock!
        let access = self.access!
        return RunnerCore(adapter: adapter ?? self.adapter, store: store, transport: transport, access: { access.value },
                          clock: { clock.now }, operationTimeout: 5, tailInterval: 0)
    }

    private func create(_ id: String = "rsc_one", prompt: String? = "Draft the launch email", expiresIn: Int64 = 600_000) -> RunnerCommand {
        RunnerCommand(commandId: id, kind: .create, title: "Draft", prompt: prompt, model: nil, expiresAt: clock.now + expiresIn, workspaceId: "ws_docs")
    }

    private func request(_ id: String, command: String = "rsc_one", session: String = "ses_rscone", _ call: RunnerCall) -> RunnerRequest {
        RunnerRequest(requestId: id, commandId: command, sessionId: session, workspaceId: "ws_docs", expiresAt: clock.now + 120_000, call: call)
    }

    func testCreateJournalsSendsTheFirstPromptUnderItsStableIdAndAcknowledgesOnce() async throws {
        let core = core()
        let completion = try await core.accept(create())
        XCTAssertEqual(completion, .delivered(RunnerReceipt(sessionId: "ses_rscone", workspaceId: "ws_docs")))
        XCTAssertEqual(adapter.calls, ["create rsc_one", "observe", "send ses_rscone msg_rscone"])
        XCTAssertEqual(transport.completes.map(\.0), ["rsc_one"])
        let entry = try XCTUnwrap(store.journal.commands.first)
        XCTAssertEqual(entry.phase, .delivered)
        XCTAssertTrue(entry.completionAcknowledged)
        XCTAssertEqual(entry.turn?.messageId, "msg_rscone")
        XCTAssertEqual(entry.lastMessageId, "msg_rscone")

        // The console answers a repeated claim with the same assignment: nothing happens twice.
        let again = try await core.accept(create())
        XCTAssertEqual(again, completion)
        XCTAssertEqual(adapter.calls.count, 3)
        XCTAssertEqual(transport.completes.count, 1)
    }

    func testAChangedCommandUnderTheSameIdIsRefused() async throws {
        let core = core()
        try await core.accept(create())
        do {
            try await core.accept(create(prompt: "Something else"))
            XCTFail("expected a conflict")
        } catch let failure as RunnerFailure {
            XCTAssertEqual(failure.code, "command_conflict")
        }
    }

    func testALostAcknowledgementIsResentNotRedone() async throws {
        transport.failCompletes = true
        let core = core()
        do {
            try await core.accept(create())
            XCTFail("the acknowledgement was lost")
        } catch {}
        XCTAssertEqual(store.journal.commands.first?.completionAcknowledged, false)
        transport.failCompletes = false
        try await core.reconcile()
        XCTAssertEqual(transport.completes.map(\.0), ["rsc_one"])
        XCTAssertEqual(adapter.calls.filter { $0.hasPrefix("create") }.count, 1)
        XCTAssertEqual(adapter.calls.filter { $0.hasPrefix("send") }.count, 1)
    }

    func testARestartNeverRunsACommandOrRequestTwice() async throws {
        try await core().accept(create())
        try await core().execute(request("rsr_send", .send(RunnerSendInput(prompt: "Add a PS", messageId: "msg_ps", model: nil))))
        let restarted = FakeAdapter()
        let after = core(adapter: restarted)
        try await after.accept(create())
        try await after.execute(request("rsr_send", .send(RunnerSendInput(prompt: "Add a PS", messageId: "msg_ps", model: nil))))
        XCTAssertFalse(restarted.calls.contains(where: { $0.hasPrefix("create") || $0.hasPrefix("send") }))
        XCTAssertEqual(transport.completes.count, 1)
        XCTAssertEqual(transport.requestCompletes.count, 1)
    }

    func testACrashAfterTheSendIntentReplaysTheSameMessageId() async throws {
        var entry = try await interruptedEntry()
        store = RunnerMemoryJournal(RunnerJournal(commands: [entry]))
        try await core().reconcile()
        XCTAssertEqual(adapter.calls.first, "send ses_rscone msg_rscone")
        XCTAssertFalse(adapter.calls.contains(where: { $0.hasPrefix("create") }))
        XCTAssertEqual(store.journal.commands.first?.phase, .delivered)

        // A runner that cannot replay a send reports it as ambiguous instead of sending again.
        entry.sendReplayable = false
        store = RunnerMemoryJournal(RunnerJournal(commands: [entry]))
        let careful = FakeAdapter()
        careful.replayableSend = false
        try await core(adapter: careful).reconcile()
        XCTAssertTrue(careful.calls.isEmpty)
        XCTAssertEqual(store.journal.commands.first?.completion?.error?.code, "ambiguous_send")
        XCTAssertEqual(transport.completes.last?.1.error?.code, "ambiguous_send")
    }

    /// A command whose session was created and whose first prompt's send intent was saved, as a crash leaves it.
    private func interruptedEntry() async throws -> RunnerCommandEntry {
        RunnerCommandEntry(command: create(), creationReplayable: true, sendReplayable: true, intendedSessionId: "ses_rscone",
                           lastObservedAt: nil, phase: .created, receipt: RunnerReceipt(sessionId: "ses_rscone", workspaceId: "ws_docs"),
                           promptMessageId: "msg_rscone", turn: RunnerTurn(messageId: "msg_rscone", baselineMessageCount: 0, seenActive: false),
                           lastMessageId: "msg_rscone", completion: nil, completionAcknowledged: false, progress: nil, reportedProgress: nil,
                           retirement: nil)
    }

    func testAnInterruptedCreationThatCannotBeReplayedIsAmbiguous() async throws {
        var entry = try await interruptedEntry()
        entry.phase = .prepared
        entry.receipt = nil
        entry.turn = nil
        entry.creationReplayable = false
        store = RunnerMemoryJournal(RunnerJournal(commands: [entry]))
        try await core().reconcile()
        XCTAssertTrue(adapter.calls.isEmpty)
        XCTAssertEqual(transport.completes.first?.1.error?.code, "ambiguous_creation")

        // With a replayable creation the same session id is asked for again.
        entry.creationReplayable = true
        store = RunnerMemoryJournal(RunnerJournal(commands: [entry]))
        let replaying = FakeAdapter()
        try await core(adapter: replaying).reconcile()
        XCTAssertEqual(replaying.calls.first, "create rsc_one")
        XCTAssertEqual(store.journal.commands.first?.phase, .delivered)
    }

    func testAnExpiredCommandIsNeverStarted() async throws {
        let completion = try await core().accept(create(expiresIn: -1))
        XCTAssertEqual(completion.error?.code, "expired")
        XCTAssertTrue(adapter.calls.isEmpty)
    }

    func testWithAccessOffNothingReachesTheEngine() async throws {
        access.value = .off
        let core = core()
        let completion = try await core.accept(create())
        XCTAssertEqual(completion.error?.code, "remote_access_off")
        let attach = try await core.accept(RunnerCommand(commandId: "rsc_att", kind: .attach, title: "Local", prompt: nil, model: nil,
                                                         expiresAt: clock.now + 1000, workspaceId: "ws_docs", sessionId: "ses_local"))
        XCTAssertEqual(attach.error?.code, "remote_access_off")
        let read = try await core.execute(request("rsr_read", .read(RunnerReadInput())))
        XCTAssertEqual(read.error?.code, "remote_access_off")
        try await core.reconcile()
        XCTAssertTrue(adapter.calls.isEmpty)
        XCTAssertTrue(transport.reports.isEmpty, "nothing is reported while off")
    }

    func testAttachNeedsAllSessionsAndTheNewestAttachHoldsTheSession() async throws {
        let attach = { (id: String) in
            RunnerCommand(commandId: id, kind: .attach, title: "Local", prompt: nil, model: nil, expiresAt: self.clock.now + 1000,
                          workspaceId: "ws_docs", sessionId: "ses_local")
        }
        let core = core()
        let refused = try await core.accept(attach("rsc_a0"))
        XCTAssertEqual(refused.error?.code, "session_access_denied")
        XCTAssertTrue(adapter.calls.isEmpty)
        access.value = .all
        let value1 = try await core.accept(attach("rsc_a1"))
        XCTAssertEqual(value1, .delivered(RunnerReceipt(sessionId: "ses_local", workspaceId: "ws_docs")))
        XCTAssertEqual(adapter.calls, ["attach ses_local"])
        try await core.accept(attach("rsc_a2"))
        let held = store.journal.commands.filter { $0.phase == .delivered }.map(\.command.commandId)
        XCTAssertEqual(held, ["rsc_a2"], "the earlier attach is superseded")

        // Narrowing access to sessions a phone started closes attached sessions at once.
        access.value = .created
        let read = try await core.execute(request("rsr_r", command: "rsc_a2", session: "ses_local", .read(RunnerReadInput())))
        XCTAssertEqual(read.error?.code, "session_access_denied")
        XCTAssertFalse(adapter.calls.contains("read"))
    }

    func testRequestsOnlyReachSessionsThisMacDelivered() async throws {
        let completion = try await core().execute(request("rsr_x", command: "rsc_unknown", .read(RunnerReadInput())))
        XCTAssertEqual(completion.error?.code, "unknown_receipt")
        XCTAssertTrue(adapter.calls.isEmpty)
        XCTAssertEqual(transport.requestCompletes.map(\.0), ["rsr_x"])
    }

    func testSendsAreIdempotentByMessageId() async throws {
        let core = core()
        try await core.accept(create())
        let first = try await core.execute(request("rsr_1", .send(RunnerSendInput(prompt: "Add a PS", messageId: "msg_ps", model: nil))))
        XCTAssertEqual(first, .done(.send(messageId: "msg_ps", alreadyPresent: false)))
        let retry = try await core.execute(request("rsr_2", .send(RunnerSendInput(prompt: "Add a PS", messageId: "msg_ps", model: nil))))
        XCTAssertEqual(retry, .done(.send(messageId: "msg_ps", alreadyPresent: true)))
        let changed = try await core.execute(request("rsr_3", .send(RunnerSendInput(prompt: "Different", messageId: "msg_ps", model: nil))))
        XCTAssertEqual(changed.error?.code, "message_conflict")
        let generated = try await core.execute(request("rsr_4-x", .send(RunnerSendInput(prompt: "No id", messageId: nil, model: nil))))
        XCTAssertEqual(generated, .done(.send(messageId: "msg_rsr4x", alreadyPresent: false)))
        XCTAssertEqual(adapter.calls.filter { $0.hasPrefix("send") }, ["send ses_rscone msg_rscone", "send ses_rscone msg_ps", "send ses_rscone msg_rsr4x"])
        XCTAssertEqual(store.journal.commands.first?.lastMessageId, "msg_rsr4x")
    }

    func testAnswersAreGivenOnceAndAReplayAfterACrashReportsAlreadyAnswered() async throws {
        let core = core()
        try await core.accept(create())
        let answer = RunnerCall.answer(.permission(requestId: "per_1", decision: "once"))
        let value2 = try await core.execute(request("rsr_a", answer))
        XCTAssertEqual(value2, .done(.answer(requestId: "per_1", alreadyAnswered: false)))
        XCTAssertEqual(adapter.answers, [.permission(requestId: "per_1", decision: "once")])
        // A second request for the same open request does not answer it again.
        let value3 = try await core.execute(request("rsr_b", answer))
        XCTAssertEqual(value3, .done(.answer(requestId: "per_1", alreadyAnswered: true)))
        XCTAssertEqual(adapter.answers.count, 1)

        // The reply was dispatched, then the app crashed: the request is gone from the engine.
        var journal = store.journal
        journal.requests.append(RunnerRequestEntry(request: request("rsr_c", .answer(.permission(requestId: "per_2", decision: "reject"))),
                                                   sendReplayable: true, messageId: "per_2", turn: nil, completion: nil, completionAcknowledged: false))
        store = RunnerMemoryJournal(journal)
        let replaying = FakeAdapter()
        replaying.answerError = RunnerFailure("stale_request", "No longer pending.")
        try await self.core(adapter: replaying).reconcile()
        XCTAssertEqual(store.journal.requests.last?.completion, .done(.answer(requestId: "per_2", alreadyAnswered: true)))
    }

    func testAnAnswerThatNoLongerFitsIsRefusedWithTheAdaptersReason() async throws {
        let core = core()
        try await core.accept(create())
        adapter.answerError = RunnerFailure("stale_request", "That request was already answered on the computer.")
        let completion = try await core.execute(request("rsr_a", .answer(.permission(requestId: "per_9", decision: "once"))))
        XCTAssertEqual(completion.error, RunnerError(code: "stale_request", message: "That request was already answered on the computer."))
    }

    func testStopIsPinnedToTheLastMessageThisMacSent() async throws {
        let core = core()
        try await core.accept(create())
        let value4 = try await core.execute(request("rsr_s", .stop(messageId: nil)))
        XCTAssertEqual(value4, .done(.stop(stopped: true, reason: nil)))
        XCTAssertEqual(adapter.calls.last, "stop msg_rscone")
        adapter.stopResult = RunnerStopResult(stopped: false, reason: "different_turn")
        let value5 = try await core.execute(request("rsr_t", .stop(messageId: "msg_local")))
        XCTAssertEqual(value5, .done(.stop(stopped: false, reason: "different_turn")))
        XCTAssertEqual(adapter.calls.last, "stop msg_local")
    }

    func testProgressIsReportedWithATailOnceAndAgainWhenItChanges() async throws {
        let core = core()
        try await core.accept(create())
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .running, messageCount: 1, observedAt: clock.now))
        try await core.reconcile()
        XCTAssertEqual(transport.reports.map(\.1.progress.status), [.running])
        XCTAssertNotNil(transport.reports.first?.1.tail, "the phone gets the newest page with each report")

        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .waiting, waitingFor: .permission, messageCount: 2,
                                                                         pending: .permission(requestId: "per_1", title: "Run a command", detail: "", command: "ls"),
                                                                         observedAt: clock.now), lastUserMessageId: "msg_rscone", repliedAfterLastUser: true)
        try await core.reconcile()
        XCTAssertEqual(transport.reports.last?.1.progress.waitingFor, .permission)

        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, finalText: "Here is a draft", messageCount: 3, observedAt: clock.now),
                                                lastUserMessageId: "msg_rscone", repliedAfterLastUser: true)
        try await core.reconcile()
        try await core.reconcile()
        let observed = transport.reports.map(\.1.progress.observedAt)
        XCTAssertEqual(transport.reports.last?.1.progress.finalText, "Here is a draft")
        XCTAssertEqual(observed, observed.sorted(), "observedAt never goes backwards")
        XCTAssertEqual(Set(observed).count, observed.count, "and moves forward even within one millisecond")
        XCTAssertEqual(transport.reports.filter { $0.1.progress.status == .idle }.count, 1, "an unchanged idle session is not reported again")
    }

    func testAFreshTurnIsReportedRunningUntilItShowsUp() async throws {
        let core = core()
        // The engine still shows the previous turn's answer, and the new message has not appeared.
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, finalText: "Old answer", messageCount: 0, observedAt: clock.now))
        try await core.accept(create())
        try await core.reconcile()
        XCTAssertEqual(transport.reports.last?.1.progress.status, .running)
        XCTAssertNil(transport.reports.last?.1.progress.finalText)
        // Two new messages: the reply to this turn.
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, finalText: "New answer", messageCount: 2, observedAt: clock.now))
        try await core.reconcile()
        XCTAssertEqual(transport.reports.last?.1.progress.status, .idle)
        XCTAssertEqual(transport.reports.last?.1.progress.finalText, "New answer")
    }

    func testRetiredAndUnknownCommandsStopReportingAndStaleReportsMoveTheClockForward() async throws {
        let core = core()
        try await core.accept(create())
        transport.rejection = RunnerReportRejection(code: "command_session_stale", lastObservedAt: clock.now + 50_000)
        try await core.reconcile()
        XCTAssertEqual(store.journal.commands.first?.lastObservedAt, clock.now + 50_000)
        transport.rejection = nil
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .running, messageCount: 5, observedAt: clock.now))
        try await core.reconcile()
        XCTAssertGreaterThan(transport.reports.last?.1.progress.observedAt ?? 0, clock.now + 50_000)

        transport.rejection = RunnerReportRejection(code: "command_session_retired", lastObservedAt: nil)
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, messageCount: 6, observedAt: clock.now))
        try await core.reconcile()
        XCTAssertEqual(store.journal.commands.first?.retirement, "command_session_retired")
        let observed = adapter.calls.filter { $0 == "observe" }.count
        transport.rejection = nil
        try await core.reconcile()
        XCTAssertEqual(adapter.calls.filter { $0 == "observe" }.count, observed, "a retired command is not observed again")
        // Requests for it are refused too; the session itself stays on the Mac.
        let value6 = try await core.execute(request("rsr_r", .read(RunnerReadInput()))).error?.code
        XCTAssertEqual(value6, "command_session_retired")
    }

    func testFastPollingLastsWhileASessionIsActive() async throws {
        let core = core()
        try await core.accept(create())
        let value7 = await core.needsFastPoll()
        XCTAssertTrue(value7)
        adapter.observation = RunnerObservation(progress: RunnerProgress(status: .idle, finalText: "Done", messageCount: 2, observedAt: clock.now),
                                                lastUserMessageId: "msg_rscone", repliedAfterLastUser: true)
        try await core.reconcile()
        let value8 = await core.needsFastPoll()
        XCTAssertFalse(value8)
    }

    func testAJournalThatCannotBeReadFailsClosed() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("runner-journal-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = RunnerFileJournal(directory: directory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data("not json".utf8).write(to: file.fileURL)
        let core = RunnerCore(adapter: adapter, store: file, transport: transport, access: { .all })
        do {
            try await core.accept(create())
            XCTFail("an unreadable journal is never replaced")
        } catch {}
        XCTAssertEqual(try Data(contentsOf: file.fileURL), Data("not json".utf8))
        XCTAssertTrue(adapter.calls.isEmpty)
    }

    func testTheFileJournalIsPrivateAndSurvivesARestart() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("runner-root-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let key = RunnerPartition.key(console: "https://console", organizationId: "org_seyali", memberId: "mem_1", runnerId: "mac-1")
        XCTAssertNotEqual(key, RunnerPartition.key(console: "https://console", organizationId: "org_seyali", memberId: "mem_2", runnerId: "mac-1"))
        let file = RunnerFileJournal(directory: root.appendingPathComponent(key))
        let clock = self.clock!
        try await RunnerCore(adapter: adapter, store: file, transport: transport, access: { .created }, clock: { clock.now }).accept(create())
        let attributes = try FileManager.default.attributesOfItem(atPath: file.fileURL.path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let folder = try FileManager.default.attributesOfItem(atPath: file.directory.path)
        XCTAssertEqual((folder[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        let reloaded = try RunnerFileJournal(directory: root.appendingPathComponent(key)).load()
        XCTAssertEqual(reloaded.commands.first?.phase, .delivered)
        XCTAssertFalse(String(decoding: try Data(contentsOf: file.fileURL), as: UTF8.self).contains("Bearer"))
    }

    func testPruningKeepsUnfinishedWork() async throws {
        let core = core()
        for index in 0..<4 { try await core.accept(create("rsc_\(index)", prompt: nil, expiresIn: 1)) }
        clock.now += 10
        var journal = store.journal
        journal.commands[0].reportedProgress = RunnerProgress(status: .idle, observedAt: 1)
        journal.commands[1].reportedProgress = RunnerProgress(status: .idle, observedAt: 1)
        journal.commands[2].completionAcknowledged = false
        store = RunnerMemoryJournal(journal)
        let pruned = try await self.core().prune(retainCommands: 0, retainRequests: 0)
        XCTAssertEqual(pruned.commands.map(\.command.commandId), ["rsc_2", "rsc_3"], "unacknowledged and still running commands stay")
    }
}

// MARK: Fakes

final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int64 = 1_766_400_000_000
    var now: Int64 {
        get { lock.lock(); defer { lock.unlock() }; return value }
        set { lock.lock(); value = newValue; lock.unlock() }
    }
}

final class AccessBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: RunnerAccess
    init(_ value: RunnerAccess) { stored = value }
    var value: RunnerAccess {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
}

final class FakeAdapter: RunnerAdapter, @unchecked Sendable {
    private let lock = NSLock()
    private var _calls: [String] = []
    private var _answers: [RunnerAnswer] = []
    var replayableCreation = true
    var replayableSend = true
    var answerError: Error?
    var stopResult = RunnerStopResult(stopped: true, reason: nil)
    private var _observation = RunnerObservation(progress: RunnerProgress(status: .running, messageCount: 0, observedAt: 0))

    var calls: [String] { lock.lock(); defer { lock.unlock() }; return _calls }
    var answers: [RunnerAnswer] { lock.lock(); defer { lock.unlock() }; return _answers }
    var observation: RunnerObservation {
        get { lock.lock(); defer { lock.unlock() }; return _observation }
        set { lock.lock(); _observation = newValue; lock.unlock() }
    }

    private func record(_ call: String) {
        lock.lock()
        _calls.append(call)
        lock.unlock()
    }

    func create(_ command: RunnerCommand) async throws -> RunnerReceipt {
        record("create \(command.commandId)")
        return RunnerReceipt(sessionId: RunnerCore.sessionId(forCommand: command.commandId), workspaceId: command.workspaceId ?? "ws_active")
    }

    func attach(_ command: RunnerCommand) async throws -> RunnerReceipt {
        record("attach \(command.sessionId ?? "")")
        return RunnerReceipt(sessionId: command.sessionId ?? "", workspaceId: command.workspaceId ?? "")
    }

    func send(_ receipt: RunnerReceipt, prompt: String, messageId: String, model: RunnerModel?) async throws -> RunnerSendResult {
        record("send \(receipt.sessionId) \(messageId)")
        return RunnerSendResult(messageId: messageId, alreadyPresent: false)
    }

    func read(_ receipt: RunnerReceipt, _ input: RunnerReadInput) async throws -> RunnerReadResult {
        record("read")
        return RunnerReadResult(title: "Draft", status: .idle, waitingFor: nil, lastError: nil, messageCount: 0, from: input.from, messages: [], nextCursor: nil)
    }

    func readTail(_ receipt: RunnerReceipt, limit: Int) async throws -> RunnerReadResult {
        RunnerReadResult(title: "Draft", status: observation.progress.status, waitingFor: nil, lastError: nil,
                         messageCount: observation.progress.messageCount ?? 0, from: "end", messages: [], nextCursor: nil)
    }

    func stop(_ receipt: RunnerReceipt, messageId: String) async throws -> RunnerStopResult {
        record("stop \(messageId)")
        return stopResult
    }

    func observe(_ receipt: RunnerReceipt) async throws -> RunnerObservation {
        record("observe")
        return observation
    }

    func answer(_ receipt: RunnerReceipt, _ answer: RunnerAnswer) async throws {
        record("answer")
        if let error = answerError { throw error }
        keep(answer)
    }

    private func keep(_ answer: RunnerAnswer) {
        lock.lock()
        _answers.append(answer)
        lock.unlock()
    }
}

final class FakeCoreTransport: RunnerTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var _completes: [(String, RunnerCompletion)] = []
    private var _reports: [(String, RunnerProgressReport)] = []
    private var _requestCompletes: [(String, RunnerRequestCompletion)] = []
    private var _failCompletes = false
    private var _rejection: RunnerReportRejection?

    var completes: [(String, RunnerCompletion)] { lock.lock(); defer { lock.unlock() }; return _completes }
    var reports: [(String, RunnerProgressReport)] { lock.lock(); defer { lock.unlock() }; return _reports }
    var requestCompletes: [(String, RunnerRequestCompletion)] { lock.lock(); defer { lock.unlock() }; return _requestCompletes }
    var failCompletes: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _failCompletes }
        set { lock.lock(); _failCompletes = newValue; lock.unlock() }
    }
    var rejection: RunnerReportRejection? {
        get { lock.lock(); defer { lock.unlock() }; return _rejection }
        set { lock.lock(); _rejection = newValue; lock.unlock() }
    }

    func complete(commandId: String, _ body: RunnerCompletion) async throws {
        if failCompletes { throw URLError(.networkConnectionLost) }
        locked { $0._completes.append((commandId, body)) }
    }

    private func locked(_ body: (FakeCoreTransport) -> Void) {
        lock.lock()
        body(self)
        lock.unlock()
    }

    func report(commandId: String, _ report: RunnerProgressReport) async throws {
        if let rejection = rejection { throw rejection }
        locked { $0._reports.append((commandId, report)) }
    }

    func completeRequest(requestId: String, _ body: RunnerRequestCompletion) async throws {
        locked { $0._requestCompletes.append((requestId, body)) }
    }
}
