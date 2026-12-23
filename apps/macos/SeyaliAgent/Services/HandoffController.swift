import AppKit
import Foundation
import Observation
import SeyaliCore

/// Cloud handoff on this Mac (`apps/seyali-admin/docs/cloud-handoff.md`): while a session works, it reports the
/// session's status every 20 seconds and saves a checkpoint after each finished step, so the console can continue the
/// session in the cloud when the Mac goes away. On quit it saves a last checkpoint and asks the console to move the
/// working sessions at once. When the Mac is back it brings cloud sessions home: applies the cloud's files, replaces
/// the Mac's copy of the conversation and continues where the cloud stopped.
@Observable
@MainActor
final class HandoffController {
    /// Where a session the console holds is, for the sidebar and the composer.
    enum Place: Equatable {
        case moving
        case cloud
        case returning
        /// Bringing it back failed; the cloud keeps its work until the person tries again or discards it.
        case failed(String)
    }

    /// A working session of this Mac.
    struct Working: Equatable {
        var workspace: String
        var status: HandoffSessionStatus
        var lastStepAt: Int64?
    }

    struct Saved: Equatable {
        var at: Date
        var bytes: Int64
    }

    static let heartbeatSeconds: UInt64 = 20
    static let returnsSeconds: UInt64 = 30
    static let quitTimeout: TimeInterval = 8

    private(set) var settings: HandoffSettings?
    private(set) var settingsProblem: String?
    private(set) var changingSetting = false
    private(set) var places: [String: Place] = [:]
    private(set) var returned: [String: HandoffReturnOutcome] = [:]
    private(set) var working: [String: Working] = [:]
    private(set) var saved: [String: Saved] = [:]
    private(set) var problems: [String: String] = [:]
    /// Sessions being moved while the app quits, for the HUD.
    private(set) var leavingCount: Int?

    @ObservationIgnored private weak var engine: EngineController?
    @ObservationIgnored private weak var chat: ChatModel?
    @ObservationIgnored private weak var remote: RemoteAccess?
    @ObservationIgnored private var consoleURL: URL?
    @ObservationIgnored private var store: HandoffStore?
    @ObservationIgnored private var handoffIds: [String: String] = [:]
    @ObservationIgnored private var heartbeat: Task<Void, Never>?
    @ObservationIgnored private var returnsLoop: Task<Void, Never>?
    @ObservationIgnored private var settingsLoop: Task<Void, Never>?
    @ObservationIgnored private var debounce: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var resolving: Set<String> = []
    @ObservationIgnored private var stepWhileResolving: Set<String> = []
    @ObservationIgnored private var endedWhileResolving: Set<String> = []
    @ObservationIgnored private var saving: Set<String> = []
    @ObservationIgnored private var again: Set<String> = []
    @ObservationIgnored private var bringing: Set<String> = []
    @ObservationIgnored private var checkingReturns = false
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var quitting = false

    func attach(engine: EngineController, chat: ChatModel, remote: RemoteAccess) {
        self.engine = engine
        self.chat = chat
        self.remote = remote
        chat.onEngineEvent = { [weak self] event in self?.handle(event) }
        chat.onSessionDeleted = { [weak self] session, _ in self?.deleted(session) }
        chat.isHeldInCloud = { [weak self] id in self?.places[id] != nil }
        remote.onConnected = { [weak self] in self?.connected() }
    }

    // MARK: Lifecycle

    func signedIn(console: URL, organization: String, member: String) {
        signedOut()
        consoleURL = console
        let key = RunnerPartition.key(console: console.absoluteString, organizationId: organization, memberId: member, runnerId: AppSettings.runnerId)
        let store = HandoffStore(root: AppSettings.handoffDirectory.appendingPathComponent(key, isDirectory: true))
        store.pruneExports()
        self.store = store
        observeSleep()
        heartbeat = Task { [weak self] in await self?.heartbeatLoop() }
    }

    func signedOut() {
        [heartbeat, returnsLoop, settingsLoop].forEach { $0?.cancel() }
        debounce.values.forEach { $0.cancel() }
        observers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        observers = []
        heartbeat = nil
        returnsLoop = nil
        settingsLoop = nil
        debounce = [:]
        consoleURL = nil
        store = nil
        settings = nil
        settingsProblem = nil
        places = [:]
        returned = [:]
        working = [:]
        saved = [:]
        problems = [:]
        handoffIds = [:]
    }

    /// The runner started or the Mac reconnected: read the settings and bring sessions back before anything resumes.
    private func connected() {
        if settingsLoop == nil {
            settingsLoop = Task { [weak self] in await self?.settingsRefreshLoop() }
        }
        Task {
            if settings == nil { await refreshSettings() }
            await checkReturns(waitMs: 0)
        }
    }

    private func console() -> HandoffConsole? {
        guard let url = consoleURL, let tokens = remote?.tokens else { return nil }
        return try? HandoffConsole(console: url, tokens: tokens, userAgent: AppModel.userAgent)
    }

    // MARK: Settings

    func refreshSettings() async {
        guard let console = console() else { return }
        do {
            settings = try await console.settings()
            settingsProblem = nil
        } catch {
            settingsProblem = error.localizedDescription
        }
    }

    func setEnabled(_ enabled: Bool) {
        guard let console = console() else { return }
        changingSetting = true
        Task {
            defer { changingSetting = false }
            do {
                settings = try await console.setEnabled(enabled)
                settingsProblem = nil
                if !enabled { saved = [:] }
            } catch {
                settingsProblem = error.localizedDescription
            }
        }
    }

    private func settingsRefreshLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 3_600_000_000_000)
            if Task.isCancelled { return }
            await refreshSettings()
        }
    }

    private var savesCheckpoints: Bool { settings?.savesCheckpoints == true }

    // MARK: Engine events

    private func handle(_ event: EngineEvent) {
        guard let id = event.sessionID, places[id] == nil else { return }
        switch event.type {
        case "session.execution.started":
            started(id, status: .running)
        case "permission.asked":
            started(id, status: .waiting)
        case "permission.replied":
            started(id, status: .running)
        case "session.step.ended":
            stepEnded(id)
        case "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted":
            finished(id)
        default:
            break
        }
    }

    private func started(_ id: String, status: HandoffSessionStatus) {
        if working[id] != nil {
            working[id]?.status = status
            report(id)
            return
        }
        guard resolving.insert(id).inserted else { return }
        Task {
            let workspace = await workspace(ofSession: id)
            resolving.remove(id)
            let ended = endedWhileResolving.remove(id) != nil
            guard let workspace = workspace, !ended else { return }
            working[id] = Working(workspace: workspace, status: status, lastStepAt: nil)
            report(id)
            if stepWhileResolving.remove(id) != nil { stepEnded(id) }
        }
    }

    private func stepEnded(_ id: String) {
        guard working[id] != nil else {
            stepWhileResolving.insert(id)
            started(id, status: .running)
            return
        }
        working[id]?.lastStepAt = Int64(Date().timeIntervalSince1970 * 1000)
        debounce[id]?.cancel()
        debounce[id] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if Task.isCancelled { return }
            await self?.checkpoint(id)
        }
    }

    private func finished(_ id: String) {
        debounce.removeValue(forKey: id)?.cancel()
        stepWhileResolving.remove(id)
        if resolving.contains(id) { endedWhileResolving.insert(id) }
        guard var session = working.removeValue(forKey: id) else { return }
        session.status = .idle
        send(id, session)
    }

    /// The sidebar folder a session belongs to.
    private func workspace(ofSession id: String) async -> String? {
        guard let chat = chat else { return nil }
        if let known = chat.workspace(ofSession: id) { return known }
        guard let client = engine?.client, let session = try? await client.session(id: id) else { return nil }
        return chat.workspaceList.workspace(containing: session.location?.directory)
    }

    // MARK: Status and heartbeats

    private func report(_ id: String) {
        guard let session = working[id] else { return }
        send(id, session)
    }

    private func send(_ id: String, _ session: Working) {
        guard savesCheckpoints, let console = console() else { return }
        let status = HandoffStatusReport(workspaceId: RunnerWorkspaceID.make(session.workspace), sessionId: id,
                                         folderName: WorkspacePath.displayName(session.workspace), status: session.status,
                                         lastStepAt: session.lastStepAt)
        Task {
            guard let handoff = try? await console.report(status), handoff.state.inCloud else { return }
            hold(handoff)
        }
    }

    /// Repeats the status of every working session every 20 seconds: the console counts a Mac silent for a minute
    /// as away, even when its event stream still looks open.
    private func heartbeatLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: HandoffController.heartbeatSeconds * 1_000_000_000)
            if Task.isCancelled || quitting { return }
            for (id, session) in working where session.status != .idle { send(id, session) }
        }
    }

    // MARK: Checkpoints

    private func checkpoint(_ id: String) async {
        guard savesCheckpoints, let settings = settings, let session = working[id], places[id] == nil,
              let console = console(), let client = engine?.client, let store = store else { return }
        if saving.contains(id) {
            again.insert(id)
            return
        }
        saving.insert(id)
        let input = HandoffCheckpointInput(workspaceId: RunnerWorkspaceID.make(session.workspace), sessionId: id, folder: session.workspace,
                                           folderName: WorkspacePath.displayName(session.workspace), status: session.status,
                                           stepAt: session.lastStepAt ?? Int64(Date().timeIntervalSince1970 * 1000))
        let checkpointer = HandoffCheckpointer(console: console, engine: client, store: store)
        do {
            switch try await checkpointer.checkpoint(input, settings: settings) {
            case .saved(let committed, _, _), .unchanged(let committed):
                saved[id] = Saved(at: Date(timeIntervalSince1970: Double(committed.committedAt) / 1000), bytes: committed.bytes)
                handoffIds[id] = committed.handoffId
            }
            problems[id] = nil
        } catch let error as RunnerHTTPError {
            failed(id, error)
        } catch {
            problems[id] = error.localizedDescription
        }
        saving.remove(id)
        if again.remove(id) != nil, working[id] != nil { await checkpoint(id) }
    }

    private func failed(_ id: String, _ error: RunnerHTTPError) {
        switch error.code {
        case "session_in_cloud":
            places[id] = .cloud
            Task { await checkReturns(waitMs: 0) }
        case "handoff_off", "handoff_off_here", "cloud_unavailable", "no_console_url":
            Task { await refreshSettings() }
        default:
            problems[id] = error.localizedDescription
        }
    }

    /// Before the Mac sleeps or shuts down: a quick last checkpoint of each working session, at most two seconds.
    private func saveBeforeSleep() {
        let ids = Array(working.keys)
        guard savesCheckpoints, !ids.isEmpty else { return }
        Task {
            _ = await HandoffDeadline.run(seconds: 2) { [weak self] in
                for id in ids { await self?.checkpoint(id) }
                return true
            }
        }
    }

    private func observeSleep() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.willPowerOffNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.saveBeforeSleep() }
            })
        }
    }

    // MARK: Quitting

    /// True when quitting should first move sessions to the cloud.
    var shouldMoveOnQuit: Bool {
        savesCheckpoints && !quitting && remote?.tokens != nil && engine?.client != nil && working.values.contains { $0.status != .idle }
    }

    /// Saves a last checkpoint of every working session and asks the console to move them now, in at most eight
    /// seconds. Never fails: whatever did not make it falls back to the two-minute rule.
    func moveForQuit() async {
        guard !quitting else { return }
        quitting = true
        let sessions = working.filter { $0.value.status != .idle && places[$0.key] == nil }
        guard let settings = settings, let console = console(), let client = engine?.client, let store = store, !sessions.isEmpty else { return }
        leavingCount = sessions.count
        defer { leavingCount = nil }
        await remote?.quitting()
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let inputs = sessions.map { id, session in
            HandoffCheckpointInput(workspaceId: RunnerWorkspaceID.make(session.workspace), sessionId: id, folder: session.workspace,
                                   folderName: WorkspacePath.displayName(session.workspace), status: session.status,
                                   stepAt: session.lastStepAt ?? now)
        }
        let checkpointer = HandoffCheckpointer(console: console, engine: client, store: store)
        let result = await HandoffQuit.leave(inputs, checkpointer: checkpointer, console: console, settings: settings, timeout: HandoffController.quitTimeout)
        RemoteAccess.log("quit: \(inputs.count) working, \(result.saved.count) saved, \(result.moving.count) moving\(result.timedOut ? ", timed out" : "")")
    }

    // MARK: Coming back

    /// Asks which sessions are in the cloud (which also starts bringing them back) and brings back every one that is
    /// ready. Runs every 30 seconds while any session is away.
    func checkReturns(waitMs: Int) async {
        guard !checkingReturns, !quitting, let console = console() else { return }
        checkingReturns = true
        let items: [Handoff]
        do {
            items = try await console.returns(waitMs: waitMs)
        } catch {
            checkingReturns = false
            return
        }
        checkingReturns = false
        let listed = Set(items.map(\.sessionId))
        for (id, place) in places where !listed.contains(id) && !bringing.contains(id) && !isFailure(place) { places[id] = nil }
        for item in items { hold(item) }
        for item in items where item.returnReady && !bringing.contains(item.sessionId) && !isFailure(places[item.sessionId]) {
            await bringBack(item)
        }
        scheduleReturns()
    }

    private func hold(_ handoff: Handoff) {
        handoffIds[handoff.sessionId] = handoff.handoffId
        working[handoff.sessionId] = nil
        if isFailure(places[handoff.sessionId]) || bringing.contains(handoff.sessionId) { return }
        switch handoff.state {
        case .moving: places[handoff.sessionId] = .moving
        case .cloud: places[handoff.sessionId] = .cloud
        default: places[handoff.sessionId] = .returning
        }
    }

    private func isFailure(_ place: Place?) -> Bool {
        if case .failed = place { return true }
        return false
    }

    private func scheduleReturns() {
        guard returnsLoop == nil, !places.isEmpty else { return }
        returnsLoop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: HandoffController.returnsSeconds * 1_000_000_000)
                guard let self = self, !Task.isCancelled else { return }
                await self.checkReturns(waitMs: 0)
                if self.places.isEmpty {
                    self.returnsLoop = nil
                    return
                }
            }
        }
    }

    private func bringBack(_ item: Handoff) async {
        let id = item.sessionId
        guard let console = console(), let client = engine?.client, let store = store else { return }
        guard let folder = chat?.workspaces.first(where: { RunnerWorkspaceID.make($0) == item.workspaceId }) else {
            places[id] = .failed("This session's folder is no longer in the sidebar. Add the folder again to bring the session back.")
            return
        }
        bringing.insert(id)
        places[id] = .returning
        let returner = HandoffReturner(console: console, engine: client, store: store,
                                       scratch: AppSettings.handoffDirectory.appendingPathComponent("downloads", isDirectory: true))
        do {
            let outcome = try await returner.bringBack(handoffId: item.handoffId, folder: folder)
            places[id] = nil
            handoffIds[id] = nil
            saved[id] = nil
            returned[id] = outcome
            await chat?.reloadReturned(sessionID: id, workspace: folder)
        } catch {
            places[id] = .failed(error.localizedDescription)
        }
        bringing.remove(id)
    }

    /// "Bring back now" and "Try again".
    func bringBackNow(_ id: String) {
        if isFailure(places[id]) { places[id] = .returning }
        Task { await checkReturns(waitMs: 20_000) }
    }

    /// "Discard the cloud's work": the session stays as it is on this Mac.
    func discardCloudWork(_ id: String) {
        guard let console = console(), let handoffId = handoffIds[id] else { return }
        Task {
            do {
                try await console.discard(handoffId: handoffId)
                store?.setProgress(nil, handoffId: handoffId)
                places[id] = nil
                handoffIds[id] = nil
            } catch {
                places[id] = .failed(error.localizedDescription)
            }
        }
    }

    func dismissReturned(_ id: String) {
        returned[id] = nil
    }

    /// Shows the `.cloud` copies of a returned session in Finder.
    func revealConflicts(_ id: String) {
        guard let outcome = returned[id], let folder = chat?.workspaces.first(where: { RunnerWorkspaceID.make($0) == outcome.workspaceId }) else { return }
        let urls = outcome.conflicts.map { URL(fileURLWithPath: folder).appendingPathComponent($0.cloudCopy ?? $0.path) }
        NSWorkspace.shared.activateFileViewerSelecting(urls)
    }

    /// The person deleted a session: its cloud copy and checkpoints go too.
    private func deleted(_ session: EngineSession) {
        let workspace = chat?.workspaceList.workspace(containing: session.location?.directory)
        places[session.id] = nil
        working[session.id] = nil
        guard let console = console(), let workspace = workspace else { return }
        store?.setCommitted(nil, workspaceId: RunnerWorkspaceID.make(workspace), sessionId: session.id)
        Task { _ = try? await console.discard(workspaceId: RunnerWorkspaceID.make(workspace), sessionId: session.id) }
    }

    // MARK: Words

    /// The sidebar's words for a session the cloud holds.
    func label(for id: String) -> String? {
        switch places[id] {
        case .moving?: return "Moving to the cloud"
        case .cloud?: return "Running in the cloud"
        case .returning?: return "Coming back from the cloud"
        case .failed?: return "Couldn't come back from the cloud"
        case nil: return nil
        }
    }
}
