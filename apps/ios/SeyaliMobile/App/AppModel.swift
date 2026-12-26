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

    /// What the thread shows.
    enum Screen: Hashable {
        /// The new-session screen: a greeting, suggestions and the composer.
        case newSession
        /// A session by its list key: a `sessionRef`, or `command:<id>` while it starts.
        case session(String)
    }

    var phase: Phase = .loading
    /// The console sign-in starts at, and whether managed configuration pins it.
    private(set) var consolePreference: ConsolePreference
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
    /// The console's models, to show under each model whether its provider keeps requests.
    private(set) var consoleModels: [ConsoleProvider] = []
    /// The person's name as the console's profile has it, for the new-session greeting.
    private(set) var profileName: String?
    /// The person may use the security model (`capabilities.cyber` of `GET /v1/me`).
    private(set) var cyberAccess = false

    var screen: Screen = .newSession
    var drawerOpen = false
    var showingSettings = false
    var showingAutomations = false
    var showingJournal = false
    /// The new-session screen's computer, folder, model and draft, kept while the person looks at other sessions.
    let newSession = NewSessionModel()

    let push = PushController()

    init() {
        AppSettings.migrateConsole()
        consolePreference = AppSettings.console.preference
    }

    var consoleIsManaged: Bool { consolePreference.isOverridden }

    /// The console's host name, for the sign-in screen and Settings.
    var consoleHost: String {
        if let console = console { return ConsolePreference(override: nil, remembered: console).displayHost }
        return consolePreference.displayHost
    }

    /// ParaFrames' own console is reached over Tailscale, so the app says so only there.
    var usesTailscale: Bool { AppSettings.usesTailscale }

    var consoleChoices: [ConsoleChoice] { ConsoleChoice.offered(remembered: consolePreference.remembered) }
    var currentConsoleChoice: ConsoleChoice { ConsoleChoice.current(try? consolePreference.console()) }

    /// Keeps the server picked under "Sign in to a different server". Another server must answer like a console.
    func choose(_ choice: ConsoleChoice, customAddress: String) async throws {
        let chosen = try await choice.console(customAddress: customAddress)
        AppSettings.console.remember(chosen)
        consolePreference = AppSettings.console.preference
        signInError = nil
    }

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
        profileName = account?.user.name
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
        Task { await loadConsoleDetails() }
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

    /// Checks the console before the browser opens. Returns the console to sign in to.
    func beginSignIn() -> URL? {
        signInError = nil
        do {
            let console = try consolePreference.console()
            signingIn = true
            return console
        } catch {
            signInError = error.localizedDescription
            return nil
        }
    }

    /// The browser handed back the code. Its link names the console that issued it, which the phone keeps: staff who
    /// started at the public console end on the internal one, like their computers.
    func finishSignIn(console: URL, callback: URL) async {
        do {
            let link = try ControllerSignIn.read(callback: callback, startedAt: console, pinned: consolePreference.isOverridden)
            let exchange = try await ControllerClient.exchange(console: link.console, grant: link.grant)
            try signedIn(console: link.console, exchange: exchange)
        } catch {
            signInError = AppModel.message(for: error)
        }
        signingIn = false
    }

    func signInFailed(_ error: Error?) {
        signingIn = false
        if let error = error { signInError = AppModel.message(for: error) }
    }

    /// A pasted code is tried at the console sign-in started at, then the other consoles this build knows.
    func signIn(pastedCode: String) async {
        signInError = nil
        signingIn = true
        do {
            let console = try consolePreference.console()
            let grant = try ControllerSignIn.grant(fromPasted: pastedCode)
            let candidates = ConsoleIssuer.candidates(startedAt: console, pinned: consolePreference.isOverridden)
            let (issuer, exchange) = try await ConsoleIssuer.exchange(candidates: candidates) { candidate in
                try await ControllerClient.exchange(console: candidate, grant: grant)
            }
            try signedIn(console: issuer, exchange: exchange)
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

    /// Keeps the key, and the console that issued it as the one to sign in to next time, even after signing out.
    private func signedIn(console: URL, exchange: DesktopHandoffExchange) throws {
        try Keychain.save(token: exchange.token, account: console.absoluteString)
        AppSettings.signedInConsole = console
        AppSettings.console.remember(console)
        consolePreference = AppSettings.console.preference
        let saved = AppSettings.SavedAccount(user: exchange.user, organization: exchange.organization)
        AppSettings.account = saved
        account = saved
        profileName = exchange.user.name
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
        screen = .newSession
        drawerOpen = false
        showingSettings = false
        showingAutomations = false
        showingJournal = false
        newSession.reset()
        profileName = nil
        cyberAccess = false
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

    /// The console client for the Den routes (profile, models, Automations), signed in with the phone's key.
    var consoleClient: ConsoleClient? {
        guard let console = console, let token = client?.token else { return nil }
        return ConsoleClient(console: console, token: token, userAgent: ControllerClient.userAgent)
    }

    /// The organization's default model, the console's models with their retention, and the person's profile.
    private func loadConsoleDetails() async {
        guard let consoleClient = consoleClient else { return }
        if let me = try? await consoleClient.me() {
            profileName = me.user.name
            cyberAccess = me.hasCyberAccess
        }
        let config = try? await consoleClient.desktopConfig()
        if let model = config?.defaultModel {
            defaultModel = ControllerModelRef(providerId: model.providerID, modelId: model.modelID)
        }
        if let providers = try? await consoleClient.providers() { consoleModels = providers }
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

    /// Opens a session from the drawer.
    func open(key: String) {
        screen = .session(key)
        drawerOpen = false
    }

    /// Opens a session, e.g. from a notification. The notification has no content, so the list is fetched again.
    func open(sessionRef: String) {
        showingSettings = false
        showingAutomations = false
        showingJournal = false
        open(key: sessionRef)
        Task { await refresh() }
    }

    /// The new-session screen, optionally on a computer and folder the person picked in the drawer.
    func startNewSession(computerId: String? = nil, workspaceId: String? = nil) {
        if let computerId = computerId { newSession.choose(computerId: computerId, workspaceId: workspaceId) }
        screen = .newSession
        drawerOpen = false
    }

    /// The session the thread shows, if it shows one.
    var openSessionKey: String? {
        if case .session(let key) = screen { return key }
        return nil
    }

    func open(push payload: ControllerPushPayload) {
        guard phase == .signedIn, let ref = payload.sessionRef else { return }
        open(sessionRef: ref)
    }

    // MARK: Previews

    /// Shows a fixed list of computers and sessions without a console, for SwiftUI previews.
    func showPreview(_ list: ControllerSessionList, name: String?, cyber: Bool, screen: Screen) {
        state = ControllerState(list)
        profileName = name
        cyberAccess = cyber
        self.screen = screen
        phase = .signedIn
    }

    // MARK: Messages

    static func message(for error: Error) -> String {
        if let error = error as? ControllerError { return error.message }
        if let error = error as? SeyaliError, let description = error.errorDescription { return description }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            switch nsError.code {
            case NSURLErrorNotConnectedToInternet, NSURLErrorNetworkConnectionLost:
                return AppSettings.usesTailscale
                    ? "This iPhone is offline. Connect to the internet and to the company Tailscale network."
                    : "This iPhone is offline. Connect to the internet and try again."
            case NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorTimedOut, NSURLErrorDNSLookupFailed:
                return AppSettings.usesTailscale
                    ? "The console can't be reached. Check that Tailscale is connected on this iPhone."
                    : "The console can't be reached. Check your connection and try again."
            default:
                break
            }
        }
        return error.localizedDescription
    }
}
