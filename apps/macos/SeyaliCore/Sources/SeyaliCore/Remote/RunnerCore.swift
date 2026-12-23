import Foundation

// The durable side of remote sessions, ported from the OpenWork core the Electron app uses
// (`packages/remote-sessions/src/runner.ts`). It owns the journal, stable message ids, acknowledgement and progress
// outboxes, monotonic observation clocks, replay after a crash, expiry, receipt checks, the owner's access choice,
// stop guards and answer replay. The adapter owns the engine; the transport owns HTTP. Every operation runs one at a
// time, and every state change is saved before the next native effect or acknowledgement.

/// A definitive answer from the adapter: a rejection whose outcome is known (nothing happened), or an explicit
/// `ambiguous_send`. Any other error (network loss, timeout, cancellation) leaves the outcome uncertain.
public struct RunnerFailure: Error, Equatable, LocalizedError, Sendable {
    public var code: String
    public var message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }

    /// Timeouts and malformed native answers prove nothing about what happened.
    var isDefinitive: Bool { code != "operation_timeout" && code != "invalid_data" }

    public static let unreachable = RunnerFailure("openwork_unreachable", "Seyali Agent's engine isn't running on this Mac. Open Seyali Agent and try again.")
}

public struct RunnerSendResult: Hashable, Sendable {
    public var messageId: String?
    public var alreadyPresent: Bool

    public init(messageId: String?, alreadyPresent: Bool) {
        self.messageId = messageId
        self.alreadyPresent = alreadyPresent
    }
}

public struct RunnerStopResult: Hashable, Sendable {
    public var stopped: Bool
    /// `different_turn` when another turn runs.
    public var reason: String?

    public init(stopped: Bool, reason: String?) {
        self.stopped = stopped
        self.reason = reason
    }
}

/// One look at a session: the report, and which user message is the latest with whether anything answered it, so
/// a new turn is recognized even when the message count is capped.
public struct RunnerObservation: Hashable, Sendable {
    public var progress: RunnerProgress
    public var lastUserMessageId: String?
    public var repliedAfterLastUser: Bool

    public init(progress: RunnerProgress, lastUserMessageId: String? = nil, repliedAfterLastUser: Bool = false) {
        self.progress = progress
        self.lastUserMessageId = lastUserMessageId
        self.repliedAfterLastUser = repliedAfterLastUser
    }
}

/// The native side: sessions in the engine. No journal, acknowledgements or timers.
public protocol RunnerAdapter: Sendable {
    /// Creation reuses the session it created before for the same command (caller-chosen session id).
    var replayableCreation: Bool { get }
    /// Sending the same message id again never adds a second message.
    var replayableSend: Bool { get }
    /// Creates an empty session; the core sends the first prompt afterwards.
    func create(_ command: RunnerCommand) async throws -> RunnerReceipt
    /// Confirms the session exists in that folder. Changes nothing.
    func attach(_ command: RunnerCommand) async throws -> RunnerReceipt
    func send(_ receipt: RunnerReceipt, prompt: String, messageId: String, model: RunnerModel?) async throws -> RunnerSendResult
    func read(_ receipt: RunnerReceipt, _ input: RunnerReadInput) async throws -> RunnerReadResult
    /// The newest page, for a progress report.
    func readTail(_ receipt: RunnerReceipt, limit: Int) async throws -> RunnerReadResult
    /// Stops the current turn only when its user message is `messageId`.
    func stop(_ receipt: RunnerReceipt, messageId: String) async throws -> RunnerStopResult
    func observe(_ receipt: RunnerReceipt) async throws -> RunnerObservation
    /// Throws `stale_request` when the request is no longer open and `invalid_answer` when the answer does not fit.
    func answer(_ receipt: RunnerReceipt, _ answer: RunnerAnswer) async throws
}

/// The console's acknowledgement and progress routes.
public protocol RunnerTransport: Sendable {
    func complete(commandId: String, _ body: RunnerCompletion) async throws
    func report(commandId: String, _ report: RunnerProgressReport) async throws
    func completeRequest(requestId: String, _ body: RunnerRequestCompletion) async throws
}

/// A progress report the console refused for a reason it named.
public struct RunnerReportRejection: Error, Equatable, Sendable {
    /// `command_not_found`, `command_session_retired` or `command_session_stale`.
    public var code: String
    public var lastObservedAt: Int64?

    public init(code: String, lastObservedAt: Int64?) {
        self.code = code
        self.lastObservedAt = lastObservedAt
    }
}

public actor RunnerCore {
    private let adapter: any RunnerAdapter
    private let store: any RunnerJournalStore
    private let transport: any RunnerTransport
    private let access: @Sendable () -> RunnerAccess
    private let clock: @Sendable () -> Int64
    private let operationTimeout: Double
    /// How often a running session's tail is read again for the phone.
    private let tailInterval: Int64

    private var journal: RunnerJournal?
    private var poisoned = false
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var refreshedAt: [String: Int64] = [:]
    private var tailPush: [String: (digest: Data, at: Int64)] = [:]
    private var reportBackoff: [String: (attempts: Int, retryAt: Int64)] = [:]

    public init(adapter: any RunnerAdapter, store: any RunnerJournalStore, transport: any RunnerTransport,
                access: @escaping @Sendable () -> RunnerAccess,
                clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
                operationTimeout: Double = 15, tailInterval: Int64 = 3_000) {
        self.adapter = adapter
        self.store = store
        self.transport = transport
        self.access = access
        self.clock = clock
        self.operationTimeout = operationTimeout
        self.tailInterval = tailInterval
    }

    // MARK: Public operations

    /// Journals a claimed command, runs it and acknowledges the result. A lost acknowledgement throws; the result
    /// stays queued and `reconcile` sends it.
    @discardableResult
    public func accept(_ command: RunnerCommand) async throws -> RunnerCompletion {
        try await serialized {
            try Task.checkCancellation()
            let existing = try self.state().commands.first(where: { $0.command.commandId == command.commandId })
            if let existing = existing, existing.command != command {
                throw RunnerFailure("command_conflict", "A command id cannot be reused with different input.")
            }
            if existing == nil {
                guard try self.state().commands.count < RunnerJournal.maxCommands else {
                    throw RunnerFailure("journal_full", "Prune acknowledged commands before accepting more work.")
                }
                let expired = command.kind == .create && command.expiresAt <= self.clock()
                var journal = try self.state()
                journal.commands.append(RunnerCommandEntry(
                    command: command, creationReplayable: self.adapter.replayableCreation, sendReplayable: self.adapter.replayableSend,
                    intendedSessionId: command.kind == .attach ? (command.sessionId ?? "") : RunnerCore.sessionId(forCommand: command.commandId),
                    lastObservedAt: nil, phase: expired ? .failed : .prepared, receipt: nil,
                    promptMessageId: command.prompt == nil ? nil : RunnerCore.stableMessageId(command.commandId),
                    turn: nil, lastMessageId: nil,
                    completion: expired ? .failed(RunnerError(code: "expired", message: "The command expired before creation.")) : nil,
                    completionAcknowledged: false, progress: nil, reportedProgress: nil, retirement: nil))
                try self.persist(journal)
            }
            try await self.createPrepared(command.commandId, firstAttempt: existing == nil)
            try Task.checkCancellation()
            let completion = try await self.deliver(command.commandId)
            try await self.flushCommand(command.commandId)
            return completion
        }
    }

    /// Journals a claimed request, runs it and acknowledges the result.
    @discardableResult
    public func execute(_ request: RunnerRequest) async throws -> RunnerRequestCompletion {
        try await serialized {
            try Task.checkCancellation()
            let existing = try self.state().requests.first(where: { $0.request.requestId == request.requestId })
            if let existing = existing, existing.request != request {
                throw RunnerFailure("request_conflict", "A request id cannot be reused with different input.")
            }
            if existing == nil {
                guard try self.state().requests.count < RunnerJournal.maxRequests else {
                    throw RunnerFailure("journal_full", "Prune acknowledged requests before accepting more work.")
                }
                try self.admit(request)
            }
            let completion = try await self.performRequest(request.requestId)
            try await self.flushRequest(request.requestId)
            return completion
        }
    }

    /// Finishes interrupted work, resends unacknowledged results and reports progress for every held session. Call
    /// it on every poll. Independent entries are all tried; the first error is thrown at the end.
    public func reconcile() async throws {
        try await serialized {
            var firstError: Error?
            func attempt(_ operation: () async throws -> Void) async throws {
                try Task.checkCancellation()
                do {
                    try await operation()
                } catch {
                    let poisoned = self.poisoned
                    if Task.isCancelled || poisoned { throw error }
                    if firstError == nil { firstError = error }
                }
            }
            for id in try self.state().commands.map(\.command.commandId) {
                try await attempt {
                    try await self.createPrepared(id, firstAttempt: false)
                    _ = try await self.deliver(id)
                    try await self.flushCommand(id)
                }
            }
            for id in try self.state().requests.map(\.request.requestId) {
                try await attempt {
                    _ = try await self.performRequest(id)
                    try await self.flushRequest(id)
                }
            }
            for id in try self.state().commands.map(\.command.commandId) {
                try await attempt { try await self.watch(id) }
            }
            if let error = firstError { throw error }
        }
    }

    /// Reports every held session again on the next `reconcile`, as if nothing had been reported: after the console
    /// was unreachable it may have restarted and lost what it knew. A command it no longer knows is retired by its
    /// answer, so the phone can attach to the session again.
    public func resync() async throws {
        try await serialized {
            var journal = try self.state()
            var changed = false
            for index in journal.commands.indices {
                let entry = journal.commands[index]
                guard entry.phase == .delivered, entry.retirement == nil, entry.reportedProgress != nil else { continue }
                journal.commands[index].reportedProgress = nil
                changed = true
            }
            self.reportBackoff = [:]
            self.tailPush = [:]
            if changed { try self.persist(journal) }
        }
    }

    /// A copy of the journal.
    public func inspect() async throws -> RunnerJournal {
        try await serialized { try self.state() }
    }

    /// True while a held session is active, a report is queued or a result waits for its acknowledgement: then the
    /// app polls every two seconds instead of every minute.
    public func needsFastPoll() async -> Bool {
        guard let journal = try? await inspect() else { return false }
        let access = self.access()
        if journal.commands.contains(where: { $0.completion != nil && !$0.completionAcknowledged }) { return true }
        if journal.requests.contains(where: { $0.completion == nil || !$0.completionAcknowledged }) { return true }
        return journal.commands.contains { entry in
            guard entry.phase == .delivered, entry.completionAcknowledged, entry.retirement == nil else { return false }
            if access == .off || (entry.command.kind == .attach && access != .all) { return false }
            if let backoff = reportBackoff[entry.command.commandId], backoff.retryAt > clock() { return false }
            if entry.progress != nil { return true }
            guard let status = entry.reportedProgress?.status else { return true }
            return status == .running || status == .waiting
        }
    }

    /// Removes the oldest acknowledged, expired, settled entries until at most this many remain.
    @discardableResult
    public func prune(retainCommands: Int = 128, retainRequests: Int = 128) async throws -> RunnerJournal {
        try await serialized {
            let now = self.clock()
            let access = self.access()
            var journal = try self.state()
            var excess = max(0, journal.requests.count - retainRequests)
            let requests = journal.requests.filter { entry in
                if excess > 0 && entry.completionAcknowledged && entry.request.expiresAt <= now {
                    excess -= 1
                    return false
                }
                return true
            }
            excess = max(0, journal.commands.count - retainCommands)
            let commands = journal.commands.filter { entry in
                let revoked = entry.command.kind == .attach && access != .all
                let terminal = entry.retirement != nil || entry.phase == .failed
                    || entry.reportedProgress?.status == .idle || entry.reportedProgress?.status == .error
                let settled = revoked || (terminal && entry.progress == nil)
                if excess > 0 && settled && entry.completionAcknowledged && entry.command.expiresAt <= now
                    && !requests.contains(where: { $0.request.commandId == entry.command.commandId }) {
                    excess -= 1
                    return false
                }
                return true
            }
            if commands.count != journal.commands.count || requests.count != journal.requests.count {
                journal.commands = commands
                journal.requests = requests
                try self.persist(journal)
            }
            return try self.state()
        }
    }

    // MARK: Ids

    /// `msg_` and the letters and digits of a command or request id: the first prompt's and a follow-up's message id.
    public static func stableMessageId(_ id: String) -> String {
        "msg_" + String(id.unicodeScalars.filter { $0.isASCII && CharacterSet.alphanumerics.contains($0) })
    }

    /// `ses_` and the letters and digits of a command id: the session an idempotent creation makes.
    public static func sessionId(forCommand id: String) -> String {
        "ses_" + String(id.unicodeScalars.filter { $0.isASCII && CharacterSet.alphanumerics.contains($0) })
    }

    // MARK: Serialization and storage

    private func serialized<T>(_ body: () async throws -> T) async throws -> T {
        if busy {
            await withCheckedContinuation { waiters.append($0) }
        } else {
            busy = true
        }
        defer {
            if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
        }
        try load()
        return try await body()
    }

    private func state() throws -> RunnerJournal {
        guard let journal = journal, !poisoned else {
            throw RunnerFailure("journal_unavailable", "The remote session journal must be reloaded before continuing.")
        }
        return journal
    }

    private func persist(_ next: RunnerJournal) throws {
        do {
            try store.save(next)
        } catch {
            poisoned = true
            throw error
        }
        journal = next
        let live = Set(next.commands.filter { $0.retirement == nil }.map(\.command.commandId))
        refreshedAt = refreshedAt.filter { live.contains($0.key) }
        tailPush = tailPush.filter { live.contains($0.key) }
        reportBackoff = reportBackoff.filter { live.contains($0.key) }
    }

    private func load() throws {
        if poisoned { _ = try state() }
        if journal != nil { return }
        do {
            journal = try store.load()
        } catch {
            poisoned = true
            throw error
        }
        var current = try state()
        var changed = false
        for index in current.commands.indices where current.commands[index].phase == .prepared && !canReplayCreation(current.commands[index]) {
            current.commands[index].phase = .failed
            current.commands[index].completion = .failed(ambiguousCreation())
            changed = true
        }
        for index in current.commands.indices {
            let entry = current.commands[index]
            guard entry.phase == .created, entry.turn != nil, let receipt = entry.receipt, !canReplaySend(entry.sendReplayable) else { continue }
            current.commands[index].phase = .failed
            current.commands[index].completion = .failed(ambiguousSend(receipt))
            changed = true
        }
        for index in current.requests.indices {
            let entry = current.requests[index]
            guard entry.completion == nil, case .send = entry.request.call, let turn = entry.turn, !canReplaySend(entry.sendReplayable) else { continue }
            current.requests[index].completion = .failed(ambiguousSend(RunnerReceipt(sessionId: entry.request.sessionId, workspaceId: entry.request.workspaceId)))
            if let commandIndex = current.commands.firstIndex(where: { $0.command.commandId == entry.request.commandId }),
               current.commands[commandIndex].phase == .delivered, current.commands[commandIndex].retirement == nil,
               current.commands[commandIndex].lastMessageId != entry.messageId {
                current.commands[commandIndex].turn = turn
                current.commands[commandIndex].lastMessageId = entry.messageId
                current.commands[commandIndex].progress = nil
                current.commands[commandIndex].reportedProgress = nil
            }
            changed = true
        }
        if changed { try persist(current) }
    }

    private func command(_ id: String) throws -> RunnerCommandEntry {
        guard let entry = try state().commands.first(where: { $0.command.commandId == id }) else {
            throw RunnerFailure("unknown_command", "The command is not in this account's journal.")
        }
        return entry
    }

    private func request(_ id: String) throws -> RunnerRequestEntry {
        guard let entry = try state().requests.first(where: { $0.request.requestId == id }) else {
            throw RunnerFailure("unknown_request", "The request is not in this account's journal.")
        }
        return entry
    }

    private func saveCommand(_ entry: RunnerCommandEntry) throws {
        var journal = try state()
        journal.commands = journal.commands.map { $0.command.commandId == entry.command.commandId ? entry : $0 }
        try persist(journal)
    }

    private func saveRequest(_ entry: RunnerRequestEntry) throws {
        var journal = try state()
        journal.requests = journal.requests.map { $0.request.requestId == entry.request.requestId ? entry : $0 }
        try persist(journal)
    }

    private func local<T: Sendable>(_ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        try await RunnerTimeout.run(seconds: operationTimeout, operation)
    }

    // MARK: Rules

    private func canReplayCreation(_ entry: RunnerCommandEntry) -> Bool {
        entry.command.kind == .attach || (entry.creationReplayable && adapter.replayableCreation)
    }

    private func canReplaySend(_ pinned: Bool) -> Bool {
        pinned && adapter.replayableSend
    }

    /// Why nothing may happen to this command's session now, or nil.
    private func closed(_ entry: RunnerCommandEntry?) -> RunnerError? {
        let access = self.access()
        if access == .off { return RunnerError(code: "remote_access_off", message: "This computer no longer takes anything from other devices.") }
        if entry?.command.kind == .attach && access != .all { return accessRevoked() }
        if entry?.retirement != nil { return RunnerError(code: "command_session_retired", message: "This remote session is no longer connected.") }
        return nil
    }

    private func definitive(_ error: Error) -> RunnerError? {
        guard let failure = error as? RunnerFailure, failure.isDefinitive else { return nil }
        return RunnerError(code: failure.code, message: failure.message)
    }

    private func ambiguousSend(_ receipt: RunnerReceipt) -> RunnerError {
        RunnerError(code: "ambiguous_send", message: "The computer couldn't confirm the message was sent to session \(receipt.sessionId). Check the session on the computer before sending it again; it will not be sent again automatically.")
    }

    private func ambiguousAnswer() -> RunnerError {
        RunnerError(code: "ambiguous_answer", message: "The answer may already have reached the session. Check it on the computer before answering again; it will not be sent again automatically.")
    }

    private func ambiguousCreation() -> RunnerError {
        RunnerError(code: "ambiguous_creation", message: "Starting the session was interrupted before it was recorded. Check the computer; this command will not start another session.")
    }

    private func unknownReceipt() -> RunnerError {
        RunnerError(code: "unknown_receipt", message: "Connect to this session again.")
    }

    private func accessRevoked() -> RunnerError {
        RunnerError(code: "session_access_denied", message: "This computer no longer allows sessions that were started on it.")
    }

    private func tasksOff() -> RunnerError {
        RunnerError(code: "remote_access_off", message: "This computer doesn't take tasks from other devices.")
    }

    // MARK: Commands

    private func flushCommand(_ id: String) async throws {
        let entry = try command(id)
        guard let completion = entry.completion, !entry.completionAcknowledged else { return }
        let transport = self.transport
        try await local { try await transport.complete(commandId: id, completion) }
        var latest = try command(id)
        latest.completionAcknowledged = true
        try saveCommand(latest)
    }

    private func flushRequest(_ id: String) async throws {
        let entry = try request(id)
        guard let completion = entry.completion, !entry.completionAcknowledged else { return }
        let transport = self.transport
        try await local { try await transport.completeRequest(requestId: id, completion) }
        var latest = try request(id)
        latest.completionAcknowledged = true
        try saveRequest(latest)
    }

    private func fail(_ id: String, _ error: RunnerError) throws {
        var entry = try command(id)
        entry.phase = .failed
        entry.completion = .failed(error)
        try saveCommand(entry)
    }

    private func attachPrepared(_ value: RunnerCommand) async throws {
        let id = value.commandId
        try Task.checkCancellation()
        do {
            if value.expiresAt <= clock() { throw RunnerFailure("expired", "The command expired before the session could be attached.") }
            let access = self.access()
            if access == .off { throw RunnerFailure("remote_access_off", tasksOff().message) }
            if access != .all { throw RunnerFailure("session_access_denied", "This computer only allows sessions that were started remotely.") }
            guard let sessionId = value.sessionId, let workspaceId = value.workspaceId else {
                throw RunnerFailure("session_unavailable", "That session is not in this folder on this computer.")
            }
            if let creator = try state().commands.first(where: {
                $0.command.kind == .create && $0.phase != .failed && $0.retirement == nil
                    && $0.receipt?.sessionId == sessionId && $0.receipt?.workspaceId == workspaceId
            }) {
                throw RunnerFailure("session_already_attached", creator.phase == .delivered
                    ? "This session is already reachable through another command."
                    : "Another command on this computer still holds this session.")
            }
            let adapter = self.adapter
            let receipt = try await local { try await adapter.attach(value) }
            guard receipt.sessionId == sessionId, receipt.workspaceId == workspaceId else {
                throw RunnerFailure("invalid_receipt", "The computer answered for a different session than the one to attach.")
            }
            // The newest attach holds the session: earlier attaches to it are dropped, and what they had not
            // finished fails, so the session is never touched again for them.
            var current = try state()
            let position = current.commands.firstIndex(where: { $0.command.commandId == id }) ?? current.commands.count
            let superseded = Set(current.commands[..<position].filter {
                $0.command.kind == .attach && $0.command.sessionId == sessionId && $0.command.workspaceId == workspaceId
            }.map(\.command.commandId))
            current.commands = current.commands.filter { !superseded.contains($0.command.commandId) }.map { entry in
                guard entry.command.commandId == id else { return entry }
                var delivered = entry
                delivered.phase = .delivered
                delivered.receipt = receipt
                delivered.completion = .delivered(receipt)
                return delivered
            }
            current.requests = current.requests.compactMap { entry in
                guard superseded.contains(entry.request.commandId) else { return entry }
                if case .failed? = entry.completion { return entry }
                if entry.completion != nil { return nil }
                var failed = entry
                let dispatchedSend: Bool
                if case .send = entry.request.call { dispatchedSend = entry.turn != nil } else { dispatchedSend = false }
                let dispatchedAnswer: Bool
                if case .answer = entry.request.call { dispatchedAnswer = entry.messageId != nil } else { dispatchedAnswer = false }
                failed.completion = .failed(dispatchedSend ? ambiguousSend(receipt) : dispatchedAnswer ? ambiguousAnswer() : unknownReceipt())
                return failed
            }
            try persist(current)
        } catch {
            if Task.isCancelled || poisoned { throw error }
            guard let proven = definitive(error) else { throw error }
            try fail(id, proven)
        }
    }

    private func createPrepared(_ id: String, firstAttempt: Bool) async throws {
        let entry = try command(id)
        guard entry.phase == .prepared else { return }
        if entry.command.kind == .attach { return try await attachPrepared(entry.command) }
        if !firstAttempt && !canReplayCreation(entry) { return try fail(id, ambiguousCreation()) }
        try Task.checkCancellation()
        if entry.command.expiresAt <= clock() {
            return try fail(id, RunnerError(code: "expired", message: "The command expired before the session could be started."))
        }
        if access() == .off { return try fail(id, tasksOff()) }
        do {
            let adapter = self.adapter
            let command = entry.command
            let receipt = try await local { try await adapter.create(command) }
            if let workspaceId = command.workspaceId, receipt.workspaceId != workspaceId {
                throw RunnerFailure("invalid_data", "The session was started in a different folder.")
            }
            if entry.creationReplayable && receipt.sessionId != entry.intendedSessionId {
                throw RunnerFailure("invalid_data", "A replayable start must use the journal's session id.")
            }
            var latest = try self.command(id)
            latest.phase = .created
            latest.receipt = receipt
            try saveCommand(latest)
        } catch {
            if Task.isCancelled { throw error }
            guard let proven = definitive(error) else { throw error }
            try fail(id, proven)
        }
    }

    private func deliver(_ id: String) async throws -> RunnerCompletion {
        var entry = try command(id)
        if let completion = entry.completion { return completion }
        if entry.turn != nil, let receipt = entry.receipt, !canReplaySend(entry.sendReplayable) {
            try fail(id, ambiguousSend(receipt))
            return try command(id).completion!
        }
        if entry.command.expiresAt <= clock() {
            try fail(id, RunnerError(code: "expired", message: "The command expired before its next step."))
            return try command(id).completion!
        }
        if access() == .off {
            if entry.turn != nil, let receipt = entry.receipt { try fail(id, ambiguousSend(receipt)) } else { try fail(id, tasksOff()) }
            return try command(id).completion!
        }
        guard let receipt = entry.receipt else {
            throw RunnerFailure("ambiguous_creation", "A missing session receipt cannot be replayed.")
        }
        if let prompt = entry.command.prompt, let messageId = entry.promptMessageId {
            let adapter = self.adapter
            if entry.turn == nil {
                let baseline = try await local { try await adapter.observe(receipt) }
                try Task.checkCancellation()
                entry = try command(id)
                entry.sendReplayable = canReplaySend(entry.sendReplayable)
                entry.turn = RunnerTurn(messageId: messageId, baselineMessageCount: baseline.progress.messageCount, seenActive: false)
                entry.lastMessageId = messageId
                try saveCommand(entry)
            }
            do {
                try Task.checkCancellation()
                if entry.command.expiresAt <= clock() || access() == .off { return try await deliver(id) }
                let model = entry.command.model
                let result = try await local { try await adapter.send(receipt, prompt: prompt, messageId: messageId, model: model) }
                if let returned = result.messageId, returned != messageId {
                    throw RunnerFailure("invalid_data", "The engine returned a different message id.")
                }
            } catch {
                if poisoned { throw error }
                let proven = definitive(error)
                let uncertain = proven?.code == "ambiguous_send" || (!canReplaySend(entry.sendReplayable) && (Task.isCancelled || proven == nil))
                if !uncertain && (Task.isCancelled || proven == nil) { throw error }
                try fail(id, uncertain ? ambiguousSend(receipt) : proven!)
                try Task.checkCancellation()
                return try command(id).completion!
            }
        }
        var latest = try command(id)
        latest.phase = .delivered
        latest.completion = .delivered(receipt)
        try saveCommand(latest)
        return latest.completion!
    }

    // MARK: Requests

    private func admit(_ value: RunnerRequest) throws {
        var journal = try state()
        let holder = journal.commands.first(where: {
            $0.command.commandId == value.commandId && $0.phase == .delivered
                && $0.receipt?.sessionId == value.sessionId && $0.receipt?.workspaceId == value.workspaceId
        })
        var completion: RunnerRequestCompletion? = closed(holder).map { .failed($0) } ?? (holder == nil ? .failed(unknownReceipt()) : nil)
        var messageId: String?
        switch value.call {
        case .send(let input):
            messageId = input.messageId ?? RunnerCore.stableMessageId(value.requestId)
            if let holder = holder, completion == nil {
                let prior = journal.requests.first(where: {
                    guard case .send = $0.request.call else { return false }
                    return $0.request.commandId == value.commandId && $0.messageId == messageId
                })
                let original: (String?, RunnerModel?)? = holder.promptMessageId == messageId ? (holder.command.prompt, holder.command.model) : nil
                var fingerprint = original
                if fingerprint == nil, let prior = prior, case .send(let previous) = prior.request.call { fingerprint = (previous.prompt, previous.model) }
                if let fingerprint = fingerprint, fingerprint.0 != input.prompt || fingerprint.1 != input.model {
                    completion = .failed(RunnerError(code: "message_conflict", message: "A message id cannot be reused with a different message."))
                } else if original != nil || RunnerCore.isDone(prior?.completion) {
                    completion = .done(.send(messageId: messageId, alreadyPresent: true))
                }
            }
        case .stop(let pinned):
            messageId = pinned ?? holder?.lastMessageId
        case .answer(let answer):
            if holder != nil, completion == nil, journal.requests.contains(where: {
                guard case .answer(let earlier) = $0.request.call, case .done? = $0.completion else { return false }
                return $0.request.commandId == value.commandId && earlier.requestId == answer.requestId
            }) {
                completion = .done(.answer(requestId: answer.requestId, alreadyAnswered: true))
            }
        case .read:
            break
        }
        journal.requests.append(RunnerRequestEntry(request: value, sendReplayable: adapter.replayableSend, messageId: messageId, turn: nil,
                                                   completion: completion, completionAcknowledged: false))
        try persist(journal)
    }

    private static func isDone(_ completion: RunnerRequestCompletion?) -> Bool {
        if case .done? = completion { return true }
        return false
    }

    private func holder(of entry: RunnerRequestEntry) throws -> RunnerCommandEntry? {
        try state().commands.first(where: {
            $0.command.commandId == entry.request.commandId && $0.phase == .delivered
                && $0.receipt?.sessionId == entry.request.sessionId && $0.receipt?.workspaceId == entry.request.workspaceId
        })
    }

    private func performRequest(_ id: String) async throws -> RunnerRequestCompletion {
        var entry = try request(id)
        if let completion = entry.completion { return completion }
        try Task.checkCancellation()
        let receiptOf = { (e: RunnerRequestEntry) in RunnerReceipt(sessionId: e.request.sessionId, workspaceId: e.request.workspaceId) }
        var completion: RunnerRequestCompletion
        var applyTurn = false
        let holder = try self.holder(of: entry)
        let refusal = closed(holder)
        let isSend: Bool
        if case .send = entry.request.call { isSend = true } else { isSend = false }
        let isAnswer: Bool
        if case .answer = entry.request.call { isAnswer = true } else { isAnswer = false }
        if isSend && entry.turn != nil && !canReplaySend(entry.sendReplayable) {
            completion = .failed(ambiguousSend(receiptOf(entry)))
            applyTurn = true
        } else if entry.request.expiresAt <= clock() {
            completion = .failed(isAnswer && entry.messageId != nil ? ambiguousAnswer()
                : RunnerError(code: "expired", message: "The request expired before the computer could act on it."))
            applyTurn = entry.turn != nil
        } else if let refusal = refusal {
            completion = .failed(isAnswer && entry.messageId != nil ? ambiguousAnswer()
                : isSend && entry.turn != nil ? ambiguousSend(receiptOf(entry)) : refusal)
            applyTurn = entry.turn != nil
        } else if let holder = holder, let receipt = holder.receipt {
            let earlier = try state().requests.prefix(while: { $0.request.requestId != id }).contains(where: {
                if case .read = $0.request.call { return false }
                return $0.request.commandId == entry.request.commandId && $0.completion == nil
            })
            var isRead = false
            if case .read = entry.request.call { isRead = true }
            if earlier && !isRead {
                throw RunnerFailure("request_in_progress", "An earlier request for this session must finish first.")
            }
            let adapter = self.adapter
            do {
                switch entry.request.call {
                case .read(let input):
                    let page = try await local { try await adapter.read(receipt, input) }
                    completion = .done(.read(page))
                case .send(let input):
                    guard let messageId = entry.messageId else { throw RunnerFailure("invalid_data", "A send needs a message id.") }
                    if entry.turn == nil {
                        let baseline = try await local { try await adapter.observe(receipt) }
                        try Task.checkCancellation()
                        entry = try request(id)
                        entry.sendReplayable = canReplaySend(entry.sendReplayable)
                        entry.turn = RunnerTurn(messageId: messageId, baselineMessageCount: baseline.progress.messageCount, seenActive: false)
                        try saveRequest(entry)
                    }
                    try Task.checkCancellation()
                    if entry.request.expiresAt <= clock() || closed(holder) != nil { return try await performRequest(id) }
                    let result = try await local { try await adapter.send(receipt, prompt: input.prompt, messageId: messageId, model: input.model) }
                    if let returned = result.messageId, returned != messageId {
                        throw RunnerFailure("invalid_data", "The engine returned a different message id.")
                    }
                    completion = .done(.send(messageId: result.messageId ?? messageId, alreadyPresent: result.alreadyPresent))
                    applyTurn = true
                case .answer(let answer):
                    let replay = entry.messageId != nil
                    if !replay {
                        entry.messageId = answer.requestId
                        try saveRequest(entry)
                    }
                    try Task.checkCancellation()
                    if closed(holder) != nil { return try await performRequest(id) }
                    do {
                        try await local { try await adapter.answer(receipt, answer) }
                        completion = .done(.answer(requestId: answer.requestId, alreadyAnswered: false))
                    } catch let failure as RunnerFailure where replay && failure.code == "stale_request" {
                        completion = .done(.answer(requestId: answer.requestId, alreadyAnswered: true))
                    }
                case .stop(let explicit):
                    if explicit == nil, let pinned = entry.messageId, holder.lastMessageId != pinned {
                        completion = .done(.stop(stopped: false, reason: "different_turn"))
                    } else if let pinned = entry.messageId {
                        let result = try await local { try await adapter.stop(receipt, messageId: pinned) }
                        completion = .done(.stop(stopped: result.stopped, reason: result.reason))
                    } else {
                        completion = .done(.stop(stopped: false, reason: nil))
                    }
                }
            } catch {
                if poisoned { throw error }
                let latest = try request(id)
                let proven = definitive(error)
                let latestIsSend: Bool
                if case .send = latest.request.call { latestIsSend = true } else { latestIsSend = false }
                let uncertainSend = latestIsSend && latest.turn != nil
                    && (proven?.code == "ambiguous_send" || (!canReplaySend(latest.sendReplayable) && (Task.isCancelled || proven == nil)))
                if uncertainSend {
                    completion = .failed(ambiguousSend(receipt))
                    applyTurn = true
                } else {
                    if Task.isCancelled { throw error }
                    guard let proven = proven else { throw error }
                    completion = .failed(proven)
                }
            }
        } else {
            completion = .failed(unknownReceipt())
        }
        entry = try request(id)
        var journal = try state()
        if applyTurn, let holder = holder, holder.retirement == nil, let turn = entry.turn, holder.lastMessageId != entry.messageId,
           let index = journal.commands.firstIndex(where: { $0.command.commandId == holder.command.commandId }) {
            journal.commands[index].turn = turn
            journal.commands[index].lastMessageId = entry.messageId
            journal.commands[index].progress = nil
            journal.commands[index].reportedProgress = nil
        }
        entry.completion = completion
        journal.requests = journal.requests.map { $0.request.requestId == id ? entry : $0 }
        try persist(journal)
        try Task.checkCancellation()
        return completion
    }

    // MARK: Progress

    private func reportProgress(_ id: String, _ progress: RunnerProgress, refresh: Bool) async throws -> Bool {
        let entry = try command(id)
        guard let receipt = entry.receipt, closed(entry) == nil else { return false }
        let adapter = self.adapter
        let transport = self.transport
        do {
            if refresh {
                let previous = tailPush[id]
                if let previous = previous, clock() - previous.at < tailInterval { return false }
                let tail = try await local { try await adapter.readTail(receipt, limit: 20) }
                let digest = (try? JSONEncoder().encode(tail.messages)) ?? Data()
                if previous?.digest == digest {
                    tailPush[id] = (digest, clock())
                    return false
                }
                try await local { try await transport.report(commandId: id, RunnerProgressReport(progress: progress, tail: tail)) }
                tailPush[id] = (digest, clock())
                refreshedAt[id] = progress.observedAt
            } else {
                let tail = try? await local { try await adapter.readTail(receipt, limit: 20) }
                try await local { try await transport.report(commandId: id, RunnerProgressReport(progress: progress, tail: tail)) }
                if let tail = tail { tailPush[id] = ((try? JSONEncoder().encode(tail.messages)) ?? Data(), clock()) }
            }
            reportBackoff[id] = nil
        } catch let rejection as RunnerReportRejection {
            var latest = try command(id)
            switch rejection.code {
            case "command_not_found", "command_session_retired":
                latest.progress = nil
                latest.retirement = rejection.code
                try saveCommand(latest)
            case "command_session_stale":
                let last = max(latest.lastObservedAt ?? -1, rejection.lastObservedAt ?? -1)
                if latest.progress != nil || last != (latest.lastObservedAt ?? -1) {
                    latest.progress = nil
                    latest.lastObservedAt = last < 0 ? nil : last
                    try saveCommand(latest)
                }
            default:
                if latest.progress != nil {
                    latest.progress = nil
                    try saveCommand(latest)
                }
            }
            return false
        } catch {
            if Task.isCancelled { throw error }
            let attempts = min(5, (reportBackoff[id]?.attempts ?? 0) + 1)
            let delay = min(Int64(60_000), Int64(5_000) << Int64(attempts - 1))
            reportBackoff[id] = (attempts, clock() + delay)
            throw error
        }
        if !refresh {
            var latest = try command(id)
            latest.progress = nil
            latest.reportedProgress = progress
            try saveCommand(latest)
        }
        return true
    }

    private func watch(_ id: String) async throws {
        var entry = try command(id)
        guard entry.phase == .delivered, let receipt = entry.receipt, entry.completionAcknowledged, closed(entry) == nil else { return }
        if try state().requests.contains(where: {
            guard case .send = $0.request.call else { return false }
            return $0.request.commandId == id && $0.completion == nil
        }) { return }
        if let backoff = reportBackoff[id], backoff.retryAt > clock() { return }
        if let queued = entry.progress {
            guard try await reportProgress(id, queued, refresh: false) else { return }
            entry = try command(id)
        }
        if closed(entry) != nil { return }
        let adapter = self.adapter
        let observation = try await local { try await adapter.observe(receipt) }
        var progress = observation.progress
        var turn = entry.turn
        if var current = turn {
            let active = progress.status == .running || progress.status == .waiting
            if active && !current.seenActive { current.seenActive = true }
            let knownCounts = current.baselineMessageCount != nil && progress.messageCount != nil
            let counted = knownCounts && progress.messageCount! >= current.baselineMessageCount! + 2
            let answered = observation.lastUserMessageId == current.messageId && observation.repliedAfterLastUser
            let newMessages = counted || answered
            if !active && !current.seenActive && !newMessages {
                progress.status = .running
                progress.waitingFor = nil
                progress.finalText = nil
                progress.error = nil
            } else if !active && knownCounts && !newMessages {
                progress.finalText = nil
            }
            turn = current
        }
        if progress.status == .running || progress.status == .waiting {
            progress.finalText = nil
            progress.error = nil
        }
        let nextObservedAt = { (observed: Int64) -> Int64 in
            max(observed, max(entry.lastObservedAt ?? -1, self.refreshedAt[id] ?? -1) + 1)
        }
        if !progress.sameObservation(as: entry.reportedProgress) {
            progress.observedAt = nextObservedAt(progress.observedAt)
            entry.turn = turn
            entry.progress = progress
            entry.lastObservedAt = progress.observedAt
            try saveCommand(entry)
            _ = try await reportProgress(id, progress, refresh: false)
        } else {
            if turn != entry.turn {
                entry.turn = turn
                try saveCommand(entry)
            }
            if progress.status == .running || progress.status == .waiting {
                progress.observedAt = nextObservedAt(progress.observedAt)
                _ = try await reportProgress(id, progress, refresh: true)
            }
        }
    }
}

/// Bounds one native or HTTP operation. On timeout the caller goes on with `operation_timeout` while the operation
/// is cancelled; its outcome stays uncertain.
enum RunnerTimeout {
    static func run<T: Sendable>(seconds: Double, _ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        let gate = RunnerOnce<T>()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
                gate.start(continuation)
                let work = Task {
                    do { gate.finish(.success(try await operation())) } catch { gate.finish(.failure(error)) }
                }
                let timer = Task {
                    try? await Task.sleep(nanoseconds: UInt64(max(0.001, seconds) * 1_000_000_000))
                    gate.finish(.failure(RunnerFailure("operation_timeout", "The computer took too long to answer.")))
                }
                gate.onFinish {
                    work.cancel()
                    timer.cancel()
                }
            }
        } onCancel: {
            gate.finish(.failure(CancellationError()))
        }
    }
}

/// Resumes a continuation once, whichever of the operation, the timer or cancellation comes first.
final class RunnerOnce<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?
    private var early: Result<T, Error>?
    private var done = false
    private var cleanup: (() -> Void)?

    func start(_ continuation: CheckedContinuation<T, Error>) {
        lock.lock()
        if let early = early {
            lock.unlock()
            continuation.resume(with: early)
            return
        }
        self.continuation = continuation
        lock.unlock()
    }

    func onFinish(_ action: @escaping () -> Void) {
        lock.lock()
        if done {
            lock.unlock()
            action()
            return
        }
        cleanup = action
        lock.unlock()
    }

    func finish(_ result: Result<T, Error>) {
        lock.lock()
        guard !done else {
            lock.unlock()
            return
        }
        done = true
        let continuation = self.continuation
        self.continuation = nil
        if continuation == nil { early = result }
        let cleanup = self.cleanup
        self.cleanup = nil
        lock.unlock()
        continuation?.resume(with: result)
        cleanup?()
    }
}
