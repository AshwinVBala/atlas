import AppKit
import Foundation
import Network
import Observation
import SeyaliCore

/// Lets the person's iPhone see and steer the agent sessions on this Mac, through the console. Starts once the
/// person is signed in and the engine runs, stops on sign-out, closes its connection before the Mac sleeps and
/// reconnects on wake and when the network changes.
@Observable
@MainActor
final class RemoteAccess {
    private(set) var status = RunnerServiceStatus()
    /// What the person chose for this organization; nil until they choose.
    private(set) var choice: RunnerAccess?
    private(set) var lastConnectedAt: Date? = AppSettings.remoteLastConnected
    /// Called when the console no longer accepts the personal key.
    @ObservationIgnored var onSignedOut: (() -> Void)?
    /// Called when the runner starts and whenever the Mac reconnects (wake, network back), so cloud handoff can bring
    /// sessions back before anything resumes.
    @ObservationIgnored var onConnected: (() -> Void)?

    @ObservationIgnored private var service: RunnerService?
    @ObservationIgnored private var account: (console: URL, token: String, organization: String)?
    @ObservationIgnored private weak var engine: EngineController?
    @ObservationIgnored private weak var chat: ChatModel?
    @ObservationIgnored private var models: @MainActor () -> [ModelOption] = { [] }
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var monitor: NWPathMonitor?
    @ObservationIgnored private var networkSeen = false

    func attach(engine: EngineController, chat: ChatModel, models: @escaping @MainActor () -> [ModelOption]) {
        self.engine = engine
        self.chat = chat
        self.models = models
        chat.onWorkspacesChanged = { [weak self] in self?.localChanged(folders: true) }
        chat.onSessionsChanged = { [weak self] in self?.localChanged(folders: false) }
    }

    /// The access in force: the person's choice narrowed by the organization.
    var access: RunnerAccess { status.access }

    /// The choice the menu shows: the person's, else what applies while they have not chosen.
    var shownChoice: RunnerAccess { choice ?? status.access }

    // MARK: Lifecycle

    func signedIn(console: URL, token: String, organization: String) {
        stop()
        account = (console, token, organization)
        choice = AppSettings.remoteAccess(console: console, organization: organization)
        startIfReady()
    }

    func signedOut() {
        stop()
        account = nil
        choice = nil
        status = RunnerServiceStatus()
    }

    /// The engine started or restarted: start the runner if it waited for it, else tell it folders and models may
    /// have changed.
    func engineChanged() {
        if service == nil {
            startIfReady()
        } else {
            localChanged(folders: true)
        }
    }

    func choose(_ access: RunnerAccess) {
        guard let account = account else { return }
        AppSettings.setRemoteAccess(access, console: account.console, organization: account.organization)
        choice = access
        let service = self.service
        Task { await service?.choiceChanged() }
    }

    /// Asks the console again now, for example from Settings after a failure.
    func reconnect() {
        let service = self.service
        Task { await service?.reconnect() }
        onConnected?()
    }

    /// The runner token's source while remote access runs, for cloud handoff's calls.
    var tokens: (any HandoffTokenSource)? { service }

    /// The app is quitting: stop polling and listening, but keep the runner so a last checkpoint can still be sent
    /// with its token.
    func quitting() async {
        observers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        observers = []
        monitor?.cancel()
        monitor = nil
        await service?.stop()
    }

    func localChanged(folders: Bool) {
        let service = self.service
        Task { await service?.localChanged(folders: folders) }
    }

    func shutdown() {
        stop()
    }

    private func startIfReady() {
        guard service == nil, let account = account, let engine = engine, engine.isRunning, let chat = chat else { return }
        let console = account.console
        let organization = account.organization
        let settings = RunnerSettings(
            console: console, personalKey: account.token, runnerId: AppSettings.runnerId, appVersion: AppSettings.appVersion,
            label: { RemoteAccess.computerName() },
            choice: { AppSettings.remoteAccess(console: console, organization: organization) },
            journalRoot: AppSettings.remoteSessionsDirectory, userAgent: AppModel.userAgent)
        do {
            let service = try RunnerService(
                settings: settings, engine: MacRunnerEngine(engine: engine, chat: chat, models: models),
                onStatus: { [weak self] status in Task { @MainActor in self?.update(status) } },
                onRunnerIdChange: { AppSettings.runnerId = $0 },
                log: { RemoteAccess.log($0) })
            self.service = service
            observe()
            Task {
                await service.start()
                self.onConnected?()
            }
        } catch {
            status.connection = .offline(error.localizedDescription)
        }
    }

    private func stop() {
        observers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        observers = []
        monitor?.cancel()
        monitor = nil
        networkSeen = false
        let service = self.service
        self.service = nil
        Task { await service?.stop() }
    }

    private func update(_ status: RunnerServiceStatus) {
        guard service != nil else { return }
        self.status = status
        if let connected = status.lastConnectedAt {
            lastConnectedAt = connected
            AppSettings.remoteLastConnected = connected
        }
        if status.connection == .signedOut { onSignedOut?() }
    }

    /// Closes the event stream before sleep, reconnects on wake and when the network comes back or changes.
    private func observe() {
        let center = NSWorkspace.shared.notificationCenter
        observers.append(center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                let service = self?.service
                await service?.suspend()
            }
        })
        observers.append(center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.reconnect() }
        })
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.networkChanged() }
        }
        monitor.start(queue: DispatchQueue(label: "org.paraframes.seyali-agent.remote-network"))
        self.monitor = monitor
    }

    /// The monitor reports the current path once when it starts; only later changes reconnect.
    private func networkChanged() {
        if networkSeen { reconnect() } else { networkSeen = true }
    }

    // MARK: The Mac

    /// The name the person gave the Mac (System Settings, General, Sharing). Read off the main thread: it can wait on
    /// the network.
    nonisolated static func computerName() -> String {
        let name = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Mac" : name
    }

    nonisolated private static let logQueue = DispatchQueue(label: "org.paraframes.seyali-agent.remote-log")

    /// `~/Library/Logs/Seyali Agent/remote.log`: connection and command failures, never prompts or transcripts.
    nonisolated static func log(_ message: String) {
        let stamp = ISO8601DateFormatter().string(from: Date())
        let line = Data("[\(stamp)] \(message)\n".utf8)
        logQueue.async {
            let file = AppSettings.logDirectory.appendingPathComponent("remote.log")
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: file.path) {
                _ = FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
            }
            guard let handle = try? FileHandle(forWritingTo: file) else { return }
            defer { handle.closeFile() }
            if handle.seekToEndOfFile() > 5_000_000 { handle.truncateFile(atOffset: 0) }
            handle.write(line)
        }
    }
}
