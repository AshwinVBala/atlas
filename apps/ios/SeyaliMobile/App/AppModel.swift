import Foundation
import Observation
import SeyaliCore

/// The app's state: sign-in, the member's computers and sessions kept live from the console's event stream, where
/// the person is, and notifications.
@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case loading
        case signedOut
        case signedIn
    }

    enum Route: Hashable {
        /// A session by its list key: a `sessionRef`, or `command:<id>` while it starts.
        case session(String)
    }

    var phase: Phase = .loading
    var consoleAddress: String = AppSettings.consoleAddress
    let consoleIsManaged: Bool = AppSettings.consoleIsManaged
    private(set) var signingIn = false
    var signInError: String?
    private(set) var account: AppSettings.SavedAccount?
    private(set) var console: URL?
    private(set) var client: ControllerClient?

    private(set) var state = ControllerState()
    private(set) var feed: ControllerFeedStatus = .connecting
    /// Requests are waiting for a restarting console, or the live connection dropped moments ago.
    private(set) var reconnecting = false
    @ObservationIgnored private var waiting = 0
    @ObservationIgnored private var feedDownSince: Date?
    private(set) var refreshing = false
    private(set) var refreshError: String?
    /// The organization's default model, for the new task screen.
    private(set) var defaultModel: ControllerModelRef?

    var path: [Route] = []
    var showingNewTask = false
    var showingSettings = false

    let push = PushController()

    @ObservationIgnored private var feedTask: Task<Void, Never>?
    @ObservationIgnored private var active = true

    // MARK: Launch

    func start() {
        guard phase == .loading else { return }
        guard let console = AppSettings.signedInConsole, let token = Keychain.token(account: console.absoluteString) else {
            phase = .signedOut
            return
        }
        account = AppSettings.account
        begin(console: console, token: token)
    }

    private func begin(console: URL, token: String) {
        let client = ControllerClient(console: console, token: token, reconnecting: { [weak self] waiting in
            await self?.requestsWaiting(waiting)
        })
        self.console = console
        self.client = client
        phase = .signedIn
        push.signedIn(client)
        if active { startFeed() }
        Task { await refresh() }
        Task { await loadDefaultModel() }
    }

    /// The app came to the foreground or left it. The live connection only runs in the foreground.
    func setActive(_ isActive: Bool) {
        guard isActive != active else { return }
        active = isActive
        guard phase == .signedIn else { return }
        if isActive {
            startFeed()
            Task { await refresh() }
            Task { await push.prepare() }
        } else {
            stopFeed()
        }
    }

    // MARK: Sign-in

    /// Checks the address before the browser opens. Returns the console to sign in to.
    func beginSignIn() -> URL? {
        signInError = nil
        do {
            let console = try ConsoleAddress.normalize(consoleAddress)
            signingIn = true
            return console
        } catch {
            signInError = error.localizedDescription
            return nil
        }
    }

    func finishSignIn(console: URL, callback: URL) async {
        do {
            let grant = try ControllerSignIn.grant(fromCallback: callback, console: console)
            try await complete(console: console, grant: grant)
        } catch {
            signInError = AppModel.message(for: error)
        }
        signingIn = false
    }

    func signInFailed(_ error: Error?) {
        signingIn = false
        if let error = error { signInError = AppModel.message(for: error) }
    }

    func signIn(pastedCode: String) async {
        signInError = nil
        signingIn = true
        do {
            let console = try ConsoleAddress.normalize(consoleAddress)
            let grant = try ControllerSignIn.grant(fromPasted: pastedCode)
            try await complete(console: console, grant: grant)
        } catch {
            signInError = AppModel.message(for: error)
        }
        signingIn = false
    }

    /// A `seyali-mobile://den-auth` link opened from Safari instead of the sign-in sheet.
    func handle(url: URL) {
        guard phase == .signedOut, url.scheme?.lowercased() == ControllerSignIn.callbackScheme else { return }
        Task {
            guard let console = beginSignIn() else { return }
            await finishSignIn(console: console, callback: url)
        }
    }

    private func complete(console: URL, grant: String) async throws {
        let exchange = try await ControllerClient.exchange(console: console, grant: grant)
        try Keychain.save(token: exchange.token, account: console.absoluteString)
        AppSettings.signedInConsole = console
        AppSettings.rememberConsoleAddress(console.absoluteString)
        let saved = AppSettings.SavedAccount(user: exchange.user, organization: exchange.organization)
        AppSettings.account = saved
        account = saved
        begin(console: console, token: exchange.token)
    }

    // MARK: Sign-out

    /// Removes this iPhone's notifications and revokes its key, then forgets the sign-in.
    func signOut() async {
        if let client = client {
            await push.signOut()
            try? await client.signOut()
        }
        finishSignOut(message: nil)
    }

    private func finishSignOut(message: String?) {
        stopFeed()
        if let console = console ?? AppSettings.signedInConsole { Keychain.delete(account: console.absoluteString) }
        AppSettings.signedInConsole = nil
        AppSettings.account = nil
        account = nil
        client = nil
        console = nil
        state = ControllerState()
        path = []
        showingNewTask = false
        showingSettings = false
        push.setBadge(0)
        signInError = message
        phase = .signedOut
    }

    /// Any call answered `401`: the key was revoked, expired or its member suspended.
    func handle(_ error: Error) -> String {
        if let seyali = error as? SeyaliError, seyali == .signedOut {
            finishSignOut(message: "Your sign-in ended. Sign in again.")
        }
        return AppModel.message(for: error)
    }

    // MARK: Sessions

    func refresh() async {
        guard let client = client else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            let list = try await client.sessions()
            state.replace(with: list)
            refreshError = nil
            push.setBadge(state.waitingCount)
        } catch {
            refreshError = handle(error)
        }
    }

    private func loadDefaultModel() async {
        guard let console = console, let token = client?.token else { return }
        let config = try? await ConsoleClient(console: console, token: token, userAgent: ControllerClient.userAgent).desktopConfig()
        if let model = config?.defaultModel {
            defaultModel = ControllerModelRef(providerId: model.providerID, modelId: model.modelID)
        }
    }

    private func startFeed() {
        feedTask?.cancel()
        guard let client = client, let request = try? client.streamRequest() else { return }
        feedTask = Task {
            await ControllerFeed.run(connect: {
                ControllerEventStream().events(for: request)
            }, onEvent: { [weak self] event in
                await self?.apply(event)
            }, onStatus: { [weak self] status in
                await self?.setFeed(status)
            })
        }
    }

    private func stopFeed() {
        feedTask?.cancel()
        feedTask = nil
    }

    private func apply(_ event: ControllerStreamEvent) {
        state.apply(event)
        push.setBadge(state.waitingCount)
    }

    private func requestsWaiting(_ waiting: Bool) {
        self.waiting = max(0, self.waiting + (waiting ? 1 : -1))
        updateReconnecting()
    }

    private func updateReconnecting() {
        let feedDown = feedDownSince.map { Date().timeIntervalSince($0) < ConsoleRetry.standard.budget } ?? false
        reconnecting = waiting > 0 || feedDown
    }

    private func setFeed(_ status: ControllerFeedStatus) {
        feed = status
        switch status {
        case .retrying:
            if feedDownSince == nil { feedDownSince = Date() }
        case .live:
            feedDownSince = nil
            refreshError = nil
        case .connecting, .signedOut:
            break
        }
        updateReconnecting()
        if status == .signedOut {
            finishSignOut(message: "Your sign-in ended. Sign in again.")
        }
    }

    // MARK: Navigation

    /// Opens a session, e.g. from a notification. The notification has no content, so the list is fetched again.
    func open(sessionRef: String) {
        showingNewTask = false
        showingSettings = false
        path = [.session(sessionRef)]
        Task { await refresh() }
    }

    func open(push payload: ControllerPushPayload) {
        guard phase == .signedIn, let ref = payload.sessionRef else { return }
        open(sessionRef: ref)
    }

    // MARK: Messages

    static func message(for error: Error) -> String {
        if let error = error as? ControllerError { return error.message }
        if let error = error as? SeyaliError, let description = error.errorDescription { return description }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            switch nsError.code {
            case NSURLErrorNotConnectedToInternet, NSURLErrorNetworkConnectionLost:
                return "This iPhone is offline. Connect to the internet and to the company Tailscale network."
            case NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorTimedOut, NSURLErrorDNSLookupFailed:
                return "The console can't be reached. Check that Tailscale is connected on this iPhone."
            default:
                break
            }
        }
        return error.localizedDescription
    }
}
