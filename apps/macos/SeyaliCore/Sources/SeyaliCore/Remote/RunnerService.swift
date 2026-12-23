import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// How the Mac's connection to the console is doing, for Settings.
public struct RunnerServiceStatus: Equatable, Sendable {
    public enum Connection: Equatable, Sendable {
        case stopped
        case connecting
        case connected
        /// The console could not be reached; the runner keeps trying.
        case offline(String)
        /// An admin disconnected this Mac. Nothing happens until the member signs in again.
        case disconnected
        /// The personal key no longer works.
        case signedOut
    }

    public var connection: Connection = .stopped
    public var lastConnectedAt: Date?
    /// What phones can reach now: the owner's choice narrowed by the organization.
    public var access: RunnerAccess = .created
    /// The most the organization lets the owner allow, once the console said.
    public var ceiling: RunnerAccess?

    public init() {}
}

/// What the runner needs from the app.
public struct RunnerSettings: Sendable {
    public var console: URL
    public var personalKey: String
    public var runnerId: String
    public var appVersion: String
    /// The Mac's name (System Settings, General, Sharing).
    public var label: @Sendable () -> String
    /// The owner's choice for this organization, or nil when they never chose. Read before every native call and
    /// every report.
    public var choice: @Sendable () -> RunnerAccess?
    /// Where journals live (`~/Library/Application Support/Seyali Agent/remote`); nil keeps them in memory.
    public var journalRoot: URL?
    public var userAgent: String

    public init(console: URL, personalKey: String, runnerId: String, appVersion: String, label: @escaping @Sendable () -> String,
                choice: @escaping @Sendable () -> RunnerAccess?, journalRoot: URL?, userAgent: String = "SeyaliAgent-mac") {
        self.console = console
        self.personalKey = personalKey
        self.runnerId = runnerId
        self.appVersion = appVersion
        self.label = label
        self.choice = choice
        self.journalRoot = journalRoot
        self.userAgent = userAgent
    }
}

/// The access in force, read by the core before every native call and report.
final class RunnerAccessState: @unchecked Sendable {
    private let lock = NSLock()
    private let choice: @Sendable () -> RunnerAccess?
    private var policy: RunnerAccessPolicy?
    private var capable = true
    private(set) var policyRead = false

    init(choice: @escaping @Sendable () -> RunnerAccess?) {
        self.choice = choice
    }

    func update(policy: RunnerAccessPolicy?, read: Bool = true) {
        lock.lock()
        self.policy = policy
        if read { policyRead = true }
        lock.unlock()
    }

    func update(capable: Bool) {
        lock.lock()
        self.capable = capable
        lock.unlock()
    }

    var currentPolicy: RunnerAccessPolicy? {
        lock.lock()
        defer { lock.unlock() }
        return policy
    }

    var hasPolicy: Bool {
        lock.lock()
        defer { lock.unlock() }
        return policyRead
    }

    func current() -> RunnerAccess {
        let chosen = choice()
        lock.lock()
        defer { lock.unlock() }
        return RunnerAccessPolicy.effective(choice: chosen, policy: policy, accessCapable: capable)
    }
}

/// Connects this Mac to the console as a remote-session computer: keeps a runner token, listens for work
/// announcements with a poll every minute as the fallback, claims commands and requests and hands them to the core,
/// and publishes the Mac's folders and sessions. Every two seconds while a phone is following a session, it reports
/// progress and picks up requests.
public actor RunnerService {
    public static let pollInterval: Double = 60
    public static let fastInterval: Double = 2
    /// How long after the last command or request the fast poll continues.
    public static let activeWindow: Int64 = 30 * 60_000
    static let tokenRefresh: Int64 = 30 * 60_000
    static let sessionReportInterval: Int64 = 55_000
    static let inventoryInterval: Int64 = 2 * 60_000
    /// While the console restarts, the poll tries again after at most this many seconds.
    static let transientRetry: Double = 5
    /// How long a restarting console shows as "connecting" before Settings says it can't be reached.
    static let transientGrace: Double = 30
    /// An event stream open at least this long was healthy: its end starts the backoff from the beginning.
    static let healthyStream: Double = 20

    private var settings: RunnerSettings
    private let engine: any RunnerEngine
    private let console: RunnerConsole
    private let events: any RunnerEventSource
    private let clock: @Sendable () -> Int64
    private let onStatus: @Sendable (RunnerServiceStatus) -> Void
    private let onRunnerIdChange: @Sendable (String) -> Void
    private let log: @Sendable (String) -> Void
    let access: RunnerAccessState

    private var status = RunnerServiceStatus()
    private var token: String?
    private var tokenMintedAt: Int64 = 0
    private var tokenExpiresAt: Int64 = 0
    private var minting: Task<String, Error>?
    private var eventsPath = "/v1/automation-runners/events"
    private(set) var core: RunnerCore?
    private(set) var adapter: RunnerEngineAdapter?
    private var partition: String?
    private var running = false
    private var halted = false
    private var loops: [Task<Void, Never>] = []
    private var eventLoop: Task<Void, Never>?
    private var pollRequested = false
    private var lastActivity: Int64 = 0
    private var lastSessionReport: RunnerSessionReport?
    private var lastSessionStance: String?
    private var lastSessionCheck: Int64 = 0
    private var sessionsDirty = false
    private var sessionsBlockedUntil: Int64 = 0
    private var lastInventory: RunnerInventory?
    private var lastInventoryCheck: Int64 = -1
    private var inventoryDirty = false
    /// The console may have lost what this Mac told it (it restarted, or this is the first contact): send the
    /// folders, the sessions and every held session's progress again on the next successful poll.
    private var needsResync = true

    public init(settings: RunnerSettings, engine: any RunnerEngine, http: any HTTPTransport = RunnerConsole.defaultTransport(),
                events: any RunnerEventSource = RunnerEventStream(),
                clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
                onStatus: @escaping @Sendable (RunnerServiceStatus) -> Void = { _ in },
                onRunnerIdChange: @escaping @Sendable (String) -> Void = { _ in },
                log: @escaping @Sendable (String) -> Void = { _ in }) throws {
        self.settings = settings
        self.engine = engine
        self.console = try RunnerConsole(console: settings.console, transport: http, userAgent: settings.userAgent)
        self.events = events
        self.clock = clock
        self.onStatus = onStatus
        self.onRunnerIdChange = onRunnerIdChange
        self.log = log
        access = RunnerAccessState(choice: settings.choice)
    }

    // MARK: Lifecycle

    public func start() {
        guard !running else { return }
        running = true
        halted = false
        status.connection = .connecting
        publish()
        loops = [
            Task { [weak self] in await self?.pollLoop() },
            Task { [weak self] in await self?.fastLoop() },
        ]
        openEvents()
    }

    public func stop() {
        running = false
        loops.forEach { $0.cancel() }
        loops = []
        eventLoop?.cancel()
        eventLoop = nil
        status.connection = .stopped
        publish()
    }

    /// Asks for work now: a work announcement, the owner changed their choice, the network came back.
    public func pollNow() {
        pollRequested = true
    }

    /// Closes the event stream, for example before the Mac sleeps. The poll keeps the computer listed.
    public func suspend() {
        eventLoop?.cancel()
        eventLoop = nil
    }

    /// Reopens the event stream and polls at once: after waking from sleep or a network change.
    public func reconnect() {
        guard running, !halted else { return }
        eventLoop?.cancel()
        openEvents()
        pollRequested = true
    }

    /// The owner changed what phones may reach: report it at once.
    public func choiceChanged() {
        sessionsDirty = true
        pollRequested = true
    }

    /// Folders or sessions changed on the Mac.
    public func localChanged(folders: Bool) {
        sessionsDirty = true
        if folders { inventoryDirty = true }
        pollRequested = true
    }

    private func publish() {
        status.access = access.current()
        status.ceiling = access.currentPolicy?.ceiling
        onStatus(status)
    }

    private func halt(_ connection: RunnerServiceStatus.Connection) {
        halted = true
        token = nil
        status.connection = connection
        publish()
        loops.forEach { $0.cancel() }
        loops = []
        eventLoop?.cancel()
        eventLoop = nil
    }

    // MARK: Token

    private func currentToken() async throws -> String {
        let now = clock()
        if let token = token, now < tokenMintedAt + RunnerService.tokenRefresh, now < tokenExpiresAt - 60_000 { return token }
        // The poll and the event stream may both find the token stale: mint once for both.
        if let minting = minting { return try await minting.value }
        let task = Task { try await self.mint(retryingConflict: true) }
        minting = task
        defer { minting = nil }
        return try await task.value
    }

    private func mint(retryingConflict: Bool) async throws -> String {
        let grant: RunnerTokenGrant
        do {
            grant = try await console.mint(personalKey: settings.personalKey,
                                           registration: RunnerRegistration(runnerId: settings.runnerId, appVersion: settings.appVersion))
        } catch let error as RunnerHTTPError {
            if error.status == 409 && error.code == "automation_runner_identity_conflict" && retryingConflict {
                // Another member registered this id: take a new one and keep it.
                settings.runnerId = RunnerRegistration.newRunnerId()
                onRunnerIdChange(settings.runnerId)
                return try await mint(retryingConflict: false)
            }
            if error.status == 401 { halt(.signedOut) }
            if error.status == 403 && error.code == "computer_disconnected" { halt(.disconnected) }
            throw error
        }
        token = grant.token
        tokenMintedAt = clock()
        tokenExpiresAt = grant.expiresAt
        if let path = grant.eventsPath, path.hasPrefix("/") { eventsPath = path }
        let claims = RunnerTokenClaims.read(grant.token)
        access.update(capable: claims?.c?.contains("remote_session_access_v1") ?? true)
        try prepareCore(claims: claims)
        return grant.token
    }

    /// One journal per console, organization, member and runner id. Token rotation keeps it.
    private func prepareCore(claims: RunnerTokenClaims?) throws {
        let key = RunnerPartition.key(console: settings.console.absoluteString, organizationId: claims?.o ?? "",
                                      memberId: claims?.m ?? "", runnerId: claims?.r ?? settings.runnerId)
        guard key != partition || core == nil else { return }
        let directory = settings.journalRoot?.appendingPathComponent(key, isDirectory: true)
        let store: any RunnerJournalStore = directory.map { RunnerFileJournal(directory: $0) } ?? RunnerMemoryJournal()
        let book = RunnerFolderBook(url: directory?.appendingPathComponent("folders.json"))
        let adapter = RunnerEngineAdapter(engine: engine, folderBook: book, owner: key, clock: clock)
        let link = RunnerServiceLink(service: self)
        let access = self.access
        core = RunnerCore(adapter: adapter, store: store, transport: link, access: { access.current() }, clock: clock)
        self.adapter = adapter
        partition = key
    }

    /// The runner token for other runner routes (cloud handoff), minted when needed. Works after `stop()` too, so the
    /// app can still save a last checkpoint while it quits; not after an admin disconnected the Mac or the key ended.
    public func runnerToken() async throws -> String {
        guard !halted else { throw RunnerFailure("runner_stopped", "Remote access is stopped on this Mac.") }
        return try await currentToken()
    }

    /// The console refused `token` (401): mint a new one on the next call.
    public func tokenRejected(_ rejected: String) {
        if token == rejected { token = nil }
    }

    /// Runs a call with the runner token, minting a new one once when the console answers 401.
    func authorized<T>(_ call: (String) async throws -> T) async throws -> T {
        guard !halted else { throw RunnerFailure("runner_stopped", "Remote access is stopped on this Mac.") }
        let current = try await currentToken()
        do {
            return try await call(current)
        } catch let error as RunnerHTTPError where error.status == 401 {
            token = nil
            return try await call(try await currentToken())
        } catch let error as RunnerHTTPError where error.status == 403 && error.code == "computer_disconnected" {
            halt(.disconnected)
            throw error
        }
    }

    // MARK: Loops

    private func pollLoop() async {
        var failures = 0
        var unreachableSince: Date?
        while running && !halted && !Task.isCancelled {
            do {
                try await pollOnce()
                failures = 0
                unreachableSince = nil
                await waitForPoll(seconds: RunnerService.pollInterval)
            } catch {
                if halted || Task.isCancelled { return }
                failures += 1
                needsResync = true
                let transient = ConsoleTransient.isTransient(error)
                let since = unreachableSince ?? Date()
                unreachableSince = since
                // A restarting console shows as connecting for a while, never as a raw proxy status.
                if transient && Date().timeIntervalSince(since) < RunnerService.transientGrace {
                    status.connection = .connecting
                } else {
                    status.connection = .offline(transient ? ConsoleTransient.reconnecting : error.localizedDescription)
                }
                publish()
                log("runner poll failed: \(error.localizedDescription)")
                let backoff = min(30, 0.5 * pow(2, Double(failures)))
                await waitForPoll(seconds: (transient ? min(RunnerService.transientRetry, backoff) : backoff) * Double.random(in: 0.5...1.5))
            }
        }
    }

    private func waitForPoll(seconds: Double) async {
        let deadline = Date().addingTimeInterval(seconds)
        while !pollRequested && Date() < deadline && !Task.isCancelled && running {
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    private func fastLoop() async {
        while running && !halted && !Task.isCancelled {
            try? await Task.sleep(nanoseconds: UInt64(RunnerService.fastInterval * 1_000_000_000))
            guard running, !halted, access.hasPolicy, let core = core else { continue }
            let recent = clock() - lastActivity < RunnerService.activeWindow
            let watching = recent ? true : await core.needsFastPoll()
            guard watching else { continue }
            do {
                try await core.reconcile()
            } catch {
                log("remote session recovery failed: \(error.localizedDescription)")
            }
            do {
                try await drainRequests()
            } catch {
                log("remote session request poll failed: \(error.localizedDescription)")
            }
        }
    }

    private func openEvents() {
        eventLoop = Task { [weak self] in await self?.eventsLoop() }
    }

    private func eventsLoop() async {
        var attempt = 0
        var transient = false
        while running && !halted && !Task.isCancelled {
            let opened = Date()
            transient = false
            do {
                let request = try await authorized { try console.eventsRequest(token: $0, path: eventsPath) }
                for try await message in events.messages(for: request) {
                    attempt = 0
                    if message.event == "remote_session_work_available" { pollRequested = true }
                }
            } catch let error as RunnerHTTPError {
                transient = error.isTransient
                if error.status == 401 { token = nil }
                if error.status == 403 && error.code == "computer_disconnected" {
                    halt(.disconnected)
                    return
                }
                if error.status == 404 {
                    // A console without announcements: the minute poll does the work; ask again much later.
                    try? await Task.sleep(nanoseconds: 600_000_000_000)
                    continue
                }
            } catch {
                if Task.isCancelled { return }
                transient = ConsoleTransient.isTransient(error)
            }
            if Task.isCancelled || halted { return }
            // The stream ended: the console may have restarted. Resend what it knew and ask for work as soon as the
            // next poll gets through, and reconnect quickly after a stream that had been working.
            needsResync = true
            pollRequested = true
            if Date().timeIntervalSince(opened) >= RunnerService.healthyStream { attempt = 0 }
            let full = min(30, pow(2, Double(attempt)))
            let backoff = transient ? min(RunnerService.transientRetry, full) : full
            attempt += 1
            try? await Task.sleep(nanoseconds: UInt64(backoff * Double.random(in: 0.5...1.5) * 1_000_000_000))
        }
    }

    // MARK: One poll

    /// Reads the work list and the organization's policy, reports the Mac's folders and sessions, runs what was
    /// announced and reconciles the journal.
    public func pollOnce() async throws {
        pollRequested = false
        let work: RunnerWork
        do {
            work = try await authorized { try await console.work(token: $0) }
        } catch {
            needsResync = true
            throw error
        }
        access.update(policy: work.sessionAccess)
        if needsResync {
            needsResync = false
            lastSessionReport = nil
            lastSessionStance = nil
            sessionsDirty = true
            inventoryDirty = true
            lastInventory = nil
            do {
                try await core?.resync()
            } catch {
                needsResync = true
                log("remote session resync failed: \(error.localizedDescription)")
            }
        }
        status.connection = .connected
        status.lastConnectedAt = Date(timeIntervalSince1970: Double(clock()) / 1000)
        publish()
        await reportSessions()
        await publishInventory()
        for item in work.items where item.isCommand {
            await runCommand(item.commandId ?? "")
        }
        if work.items.contains(where: \.isRequest) {
            try await drainRequests()
        }
        if let core = core {
            do {
                try await core.reconcile()
            } catch {
                log("remote session recovery failed: \(error.localizedDescription)")
            }
            if let journal = try? await core.inspect(), journal.commands.count > 192 || journal.requests.count > 192 {
                _ = try? await core.prune()
            }
        }
    }

    private func runCommand(_ id: String) async {
        guard let core = core else { return }
        let command: RunnerCommand
        do {
            command = try await authorized { try await console.claimCommand(token: $0, commandId: id) }
        } catch let error as RunnerHTTPError where error.status == 409 || error.status == 404 {
            return
        } catch {
            log("claiming command failed: \(error.localizedDescription)")
            return
        }
        lastActivity = clock()
        do {
            try await core.accept(command)
        } catch {
            log("remote session command failed: \(error.localizedDescription)")
        }
        sessionsDirty = true
    }

    /// Claims and runs every queued request.
    func drainRequests() async throws {
        guard let core = core else { return }
        let items = try await authorized { try await console.pendingRequests(token: $0) }
        for item in items where item.isRequest {
            let request: RunnerRequest
            do {
                request = try await authorized { try await console.claimRequest(token: $0, requestId: item.requestId ?? "") }
            } catch let error as RunnerHTTPError where error.status == 409 || error.status == 404 {
                continue
            }
            lastActivity = clock()
            do {
                try await core.execute(request)
            } catch {
                log("remote session request failed: \(error.localizedDescription)")
            }
        }
    }

    // MARK: Reports

    /// Tells the console the access in force, whether the owner chose, and with `all` the Mac's sessions. Read at
    /// most about once a minute unless something changed; sent only when it differs from the last report.
    func reportSessions() async {
        guard let adapter = adapter, clock() >= sessionsBlockedUntil else { return }
        let current = access.current()
        let chosen = settings.choice() != nil
        let stance = "\(current.rawValue):\(chosen)"
        if stance == lastSessionStance && !sessionsDirty && clock() - lastSessionCheck < RunnerService.sessionReportInterval { return }
        lastSessionStance = stance
        lastSessionCheck = clock()
        sessionsDirty = false
        var sessions: [RunnerSessionReport.Session] = []
        if current == .all {
            do {
                sessions = try await adapter.sessionList()
            } catch {
                lastSessionStance = nil
                return
            }
        }
        // Access may have narrowed while the sessions were read: never send them then.
        guard access.current() == current else {
            lastSessionStance = nil
            return
        }
        let report = RunnerSessionReport(access: current, chosen: chosen, sessions: sessions)
        guard report != lastSessionReport else { return }
        do {
            let policy = try await authorized { try await console.putSessions(token: $0, report) }
            lastSessionReport = report
            if let policy = policy { access.update(policy: policy) }
            publish()
        } catch let error as RunnerHTTPError where error.status == 404 {
            sessionsBlockedUntil = clock() + 10 * 60_000
        } catch {
            lastSessionStance = nil
            log("session report failed: \(error.localizedDescription)")
        }
    }

    /// Sends the Mac's name and folders on connect and when they change, looked at most every two minutes.
    func publishInventory() async {
        guard let adapter = adapter else { return }
        if !inventoryDirty && lastInventoryCheck >= 0 && clock() - lastInventoryCheck < RunnerService.inventoryInterval { return }
        lastInventoryCheck = clock()
        inventoryDirty = false
        let inventory = await adapter.inventory(label: settings.label(), appVersion: settings.appVersion)
        guard inventory != lastInventory else { return }
        do {
            try await authorized { try await console.putInventory(token: $0, inventory) }
            lastInventory = inventory
        } catch {
            lastInventoryCheck = -1
            log("inventory report failed: \(error.localizedDescription)")
        }
    }

    // MARK: Core transport

    func complete(commandId: String, _ body: RunnerCompletion) async throws {
        try await authorized { try await console.completeCommand(token: $0, commandId: commandId, body) }
    }

    func completeRequest(requestId: String, _ body: RunnerRequestCompletion) async throws {
        try await authorized { try await console.completeRequest(token: $0, requestId: requestId, body) }
    }

    func report(commandId: String, _ body: RunnerProgressReport) async throws {
        do {
            try await authorized { try await console.report(token: $0, commandId: commandId, body) }
        } catch let error as RunnerHTTPError where ["command_not_found", "command_session_retired", "command_session_stale"].contains(error.code ?? "") {
            throw RunnerReportRejection(code: error.code ?? "", lastObservedAt: error.lastObservedAt)
        }
    }
}

/// The core's transport: acknowledgements and reports go through the service, with whatever token is current, so a
/// rotation never strands an outbox. Holds the service weakly; a stopped service fails the call and the journal keeps
/// the result for later.
final class RunnerServiceLink: RunnerTransport, @unchecked Sendable {
    private weak var service: RunnerService?

    init(service: RunnerService) {
        self.service = service
    }

    private func live() throws -> RunnerService {
        guard let service = service else { throw RunnerFailure("runner_stopped", "Remote access is stopped on this Mac.") }
        return service
    }

    func complete(commandId: String, _ body: RunnerCompletion) async throws {
        try await live().complete(commandId: commandId, body)
    }

    func report(commandId: String, _ report: RunnerProgressReport) async throws {
        try await live().report(commandId: commandId, report)
    }

    func completeRequest(requestId: String, _ body: RunnerRequestCompletion) async throws {
        try await live().completeRequest(requestId: requestId, body)
    }
}
