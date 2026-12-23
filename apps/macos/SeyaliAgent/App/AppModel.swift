import AppKit
import Foundation
import Observation
import SeyaliCore

/// The signed-in member, the console client, the engine and the feature models.
@Observable
@MainActor
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signedOut
        case ready
    }

    private(set) var phase: Phase = .launching
    var consoleAddress: String = AppSettings.consoleAddress
    private(set) var signingIn = false
    var signInError: String?
    private(set) var account: AppSettings.SavedAccount?
    private(set) var console: ConsoleClient?
    private(set) var desktopConfig: ConsoleDesktopConfig?
    private(set) var providers: [ConsoleProvider] = []
    /// What the main window shows.
    var route: AppRoute = .chat
    var sidebarVisible = true

    let engine = EngineController()
    let chat: ChatModel
    let artifacts = ArtifactsModel()
    let automations = AutomationsModel()
    let usage = UsageModel()
    /// This Mac as a computer the person's iPhone can reach.
    let remote = RemoteAccess()
    /// Sessions that continue in the cloud while this Mac is away, and come back.
    let handoff = HandoffController()
    /// What the open folder brings from Claude Code, Codex, Cursor and GitHub Copilot.
    let imports: ImportedSetupModel

    @ObservationIgnored private let webSignIn = WebSignIn()

    init() {
        chat = ChatModel(engine: engine)
        imports = ImportedSetupModel(engine: engine)
        remote.attach(engine: engine, chat: chat, models: { [weak self] in self?.modelOptions ?? [] })
        handoff.attach(engine: engine, chat: chat, remote: remote)
        imports.onChange = { [weak self] in
            Task { await self?.chat.refreshCommands() }
        }
        remote.onSignedOut = { [weak self] in
            Task { await self?.finishSignOut(revoke: false, message: "Your sign-in has ended. Sign in again.") }
        }
    }

    /// The engine started or restarted: reconnect the chat, and start or refresh remote access.
    func engineChanged() {
        chat.engineChanged()
        remote.engineChanged()
    }

    var consoleIsManaged: Bool { AppSettings.consoleURLIsManaged }

    /// The models the member may use, for chat and Automations.
    var modelOptions: [ModelOption] {
        ModelCatalog.options(console: providers, engine: chat.engineModels, defaultModelID: desktopConfig?.defaultModel?.modelID)
    }

    /// The organization's name, the heading of its own models in the picker.
    var organizationName: String? {
        account?.organization.name ?? providers.first(where: { $0.id == ModelCatalog.consoleProviderID })?.name
    }

    /// A short name for the model that wrote a reply.
    func modelLabel(for ref: EngineModelRef?) -> String? {
        guard let ref = ref else { return nil }
        if let option = modelOptions.first(where: { $0.engineRef.sameModel(as: ref) }) { return option.shortName }
        if let last = ref.id.split(separator: "/").last { return String(last) }
        return ref.id
    }

    /// Opens the chat on a new session.
    func startNewSession() {
        route = .chat
        chat.newSession()
    }

    /// Opens a session from the sidebar, making its workspace the active one.
    func openSession(_ id: String, in workspace: String) {
        route = .chat
        chat.open(session: id, in: workspace)
    }

    /// Opens the chat on a new session in `workspace`.
    func startNewSession(in workspace: String) {
        route = .chat
        chat.newSession(in: workspace)
    }

    // MARK: Launch

    func launch() {
        guard phase == .launching else { return }
        AppSettings.forgetLegacyModelChoice()
        guard let console = AppSettings.signedInConsole, let token = Keychain.token(account: console.absoluteString) else {
            phase = .signedOut
            return
        }
        account = AppSettings.account
        begin(console: console, token: token)
    }

    private func begin(console: URL, token: String) {
        let client = ConsoleClient(console: console, token: token, userAgent: AppModel.userAgent)
        self.console = client
        phase = .ready
        route = .chat
        chat.userID = account?.user.id
        chat.loadWorkspaces()
        engine.start(console: console, apiKey: token, workingDirectory: chat.folder)
        chat.attach(models: { [weak self] in self?.modelOptions ?? [] })
        handoff.signedIn(console: console, organization: account?.organization.id ?? "", member: account?.user.id ?? "")
        remote.signedIn(console: console, token: token, organization: account?.organization.id ?? "")
        Task { await refreshAccount() }
    }

    /// Re-reads who is signed in and what the console offers. A revoked key signs the app out.
    func refreshAccount() async {
        guard let console = console else { return }
        do {
            let me = try await console.me()
            let orgs = try? await console.orgs()
            if let entry = orgs?.orgs.first {
                let saved = AppSettings.SavedAccount(user: me.user, organization: ConsoleOrganization(id: entry.id, slug: entry.slug, name: entry.name))
                AppSettings.account = saved
                account = saved
            }
            chat.userID = me.user.id
            desktopConfig = try? await console.desktopConfig()
            providers = (try? await console.providers()) ?? providers
            chat.refreshModelChoice()
        } catch SeyaliError.signedOut {
            await finishSignOut(revoke: false, message: "Your sign-in has ended. Sign in again.")
        } catch {
            chat.notice = "The console could not be reached: \(error.localizedDescription)"
        }
    }

    // MARK: Sign-in

    func signIn() async {
        signInError = nil
        let console: URL
        do {
            console = try ConsoleAddress.normalize(consoleAddress)
        } catch {
            signInError = error.localizedDescription
            return
        }
        signingIn = true
        defer { signingIn = false }
        do {
            let callback = try await webSignIn.callback(for: DesktopSignIn.signInURL(console: console))
            let grant = try DesktopSignIn.grant(fromCallback: callback, console: console)
            try await complete(console: console, grant: grant)
        } catch {
            if !WebSignIn.wasCancelled(error) { signInError = error.localizedDescription }
        }
    }

    /// The code the console's sign-in page shows, for when the browser cannot hand it back.
    func signIn(pastedCode: String) async {
        signInError = nil
        do {
            let console = try ConsoleAddress.normalize(consoleAddress)
            let grant = try DesktopSignIn.grant(fromPasted: pastedCode)
            signingIn = true
            defer { signingIn = false }
            try await complete(console: console, grant: grant)
        } catch {
            signInError = error.localizedDescription
        }
    }

    /// A `seyali-agent://den-auth` link opened from outside the sign-in window.
    func handle(url: URL) {
        guard phase == .signedOut, let console = try? ConsoleAddress.normalize(consoleAddress) else { return }
        Task {
            do {
                let grant = try DesktopSignIn.grant(fromCallback: url, console: console)
                signingIn = true
                defer { signingIn = false }
                try await complete(console: console, grant: grant)
            } catch {
                signInError = error.localizedDescription
            }
        }
    }

    private func complete(console: URL, grant: String) async throws {
        let exchange = try await ConsoleClient(console: console, token: nil, userAgent: AppModel.userAgent).exchange(grant: grant)
        try Keychain.save(token: exchange.token, account: console.absoluteString)
        AppSettings.signedInConsole = console
        AppSettings.rememberConsoleAddress(console.absoluteString)
        let saved = AppSettings.SavedAccount(user: exchange.user, organization: exchange.organization)
        AppSettings.account = saved
        account = saved
        begin(console: console, token: exchange.token)
    }

    // MARK: Sign-out

    func signOut() async {
        await finishSignOut(revoke: true, message: nil)
    }

    private func finishSignOut(revoke: Bool, message: String?) async {
        if revoke, let console = console { try? await console.signOut() }
        if let signedIn = AppSettings.signedInConsole { Keychain.delete(account: signedIn.absoluteString) }
        AppSettings.signedInConsole = nil
        AppSettings.account = nil
        handoff.signedOut()
        remote.signedOut()
        engine.stop()
        chat.reset()
        imports.reset()
        artifacts.reset()
        automations.reset()
        usage.reset()
        console = nil
        account = nil
        desktopConfig = nil
        providers = []
        signInError = message
        route = .chat
        phase = .signedOut
    }

    func shutdown() {
        remote.shutdown()
        engine.shutdown()
    }

    static var userAgent: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        return "SeyaliAgent-mac/\(version)"
    }
}

/// The screens of the main window.
enum AppRoute: Hashable {
    case chat
    case artifacts
    case automations
    case settings(SettingsPage)
}

/// The pages of Settings, in the order of its navigation.
enum SettingsPage: String, CaseIterable, Identifiable, Hashable {
    case preferences
    case imported
    case account
    case usage

    var id: String { rawValue }

    var title: String {
        switch self {
        case .preferences: return "Preferences"
        case .imported: return "Imported setup"
        case .account: return "Account"
        case .usage: return "Usage"
        }
    }

    var icon: String {
        switch self {
        case .preferences: return "slider.horizontal.3"
        case .imported: return "square.and.arrow.down.on.square"
        case .account: return "person.crop.circle"
        case .usage: return "gauge.with.dots.needle.33percent"
        }
    }
}
