import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The consoles this build knows. Customers sign in at the public console; it sends ParaFrames staff on to the
/// internal console, and the app then keeps whichever console issued its key.
public enum ConsoleHosts {
    /// Every app's default console. A different public host is a change to this line.
    public static let publicAddress = "https://seyali.canoe-ai.com"
    /// ParaFrames' own console, reachable over Tailscale. The public console hands staff over to it, so the app
    /// trusts sign-in links from it. Nil in a build that should only know the public console.
    public static let internalAddress: String? = "https://seyali-admin.internal.paraframes.org"

    public static var publicConsole: URL { address(publicAddress) }

    public static var internalConsole: URL? { internalAddress.map(address) }

    /// The consoles a sign-in may move the app to.
    public static var known: [URL] { [publicConsole] + (internalConsole.map { [$0] } ?? []) }

    public static func isKnown(_ console: URL) -> Bool {
        known.contains { ConsoleAddress.origin(of: $0) == ConsoleAddress.origin(of: console) }
    }

    public static func isInternal(_ console: URL?) -> Bool {
        guard let console = console, let internalConsole = internalConsole else { return false }
        return ConsoleAddress.origin(of: console) == ConsoleAddress.origin(of: internalConsole)
    }

    private static func address(_ text: String) -> URL {
        (try? ConsoleAddress.normalize(text)) ?? URL(fileURLWithPath: "/")
    }
}

/// The console the app signs in to: the one IT or a tester set (`ConsoleURL`), else the one the last sign-in came from
/// or the person chose, else the public console.
public struct ConsolePreference: Equatable, Sendable {
    /// Set outside the app. It wins, and sign-in cannot move the app away from it.
    public var override: String?
    /// The console that issued the last key, or the one picked under "Sign in to a different server". Kept after
    /// sign-out.
    public var remembered: URL?

    public init(override: String?, remembered: URL?) {
        let trimmed = override?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.override = trimmed.isEmpty ? nil : trimmed
        self.remembered = remembered
    }

    public var isOverridden: Bool { override != nil }

    public func console() throws -> URL {
        if let override = override { return try ConsoleAddress.normalize(override) }
        return remembered ?? ConsoleHosts.publicConsole
    }

    /// What the sign-in screen shows: the host name alone.
    public var displayHost: String {
        guard let console = try? console() else { return override ?? "" }
        let host = console.host ?? console.absoluteString
        return console.port.map { "\(host):\($0)" } ?? host
    }
}

/// A key-value store for the console settings: the app's defaults on Mac and iPhone, or memory in tests.
public protocol ConsoleSettingsStore: AnyObject {
    func consoleValue(forKey key: String) -> String?
    func setConsoleValue(_ value: String?, forKey key: String)
}

extension UserDefaults: ConsoleSettingsStore {
    public func consoleValue(forKey key: String) -> String? { string(forKey: key) }

    public func setConsoleValue(_ value: String?, forKey key: String) {
        if let value = value { set(value, forKey: key) } else { removeObject(forKey: key) }
    }
}

/// The remembered console, and the one-time move from the settings older versions kept.
public final class ConsoleSettings {
    /// IT's or a tester's console address.
    public static let overrideKey = "ConsoleURL"
    public static let rememberedKey = "RememberedConsole"
    public static let versionKey = "ConsoleSettingsVersion"
    static let version = "1"

    private let store: any ConsoleSettingsStore
    private let override: () -> String?

    public init(store: any ConsoleSettingsStore, override: @escaping () -> String?) {
        self.store = store
        self.override = override
    }

    /// Before 2026-12 the apps saved the address typed on the sign-in screen under `legacyKey` and defaulted to the
    /// internal console. The first launch after the update keeps the console an install was signed in to, else the
    /// address it saved, as the remembered console, so existing installs stay where they were; an install with
    /// neither starts on the public console. A managed `legacyKey` is IT's and stays.
    public func migrate(legacyKey: String, legacyIsManaged: Bool, signedIn: URL?) {
        guard store.consoleValue(forKey: Self.versionKey) != Self.version else { return }
        let legacy = legacyIsManaged ? nil : store.consoleValue(forKey: legacyKey).flatMap { try? ConsoleAddress.normalize($0) }
        if store.consoleValue(forKey: Self.rememberedKey) == nil, let kept = signedIn ?? legacy {
            remember(kept)
        }
        if !legacyIsManaged { store.setConsoleValue(nil, forKey: legacyKey) }
        store.setConsoleValue(Self.version, forKey: Self.versionKey)
    }

    public var preference: ConsolePreference {
        ConsolePreference(override: override(),
                          remembered: store.consoleValue(forKey: Self.rememberedKey).flatMap { try? ConsoleAddress.normalize($0) })
    }

    public func remember(_ console: URL) {
        store.setConsoleValue(ConsoleAddress.origin(of: console), forKey: Self.rememberedKey)
    }
}

/// A store in memory, for tests and previews.
public final class MemoryConsoleSettingsStore: ConsoleSettingsStore {
    public private(set) var values: [String: String]

    public init(_ values: [String: String] = [:]) {
        self.values = values
    }

    public func consoleValue(forKey key: String) -> String? { values[key] }

    public func setConsoleValue(_ value: String?, forKey key: String) { values[key] = value }
}

/// Which console issued a sign-in, from the `denBaseUrl` in its link.
public enum ConsoleIssuer {
    /// Without `denBaseUrl`, the console the sign-in started at. A sign-in may move the app to another console only
    /// when this build knows it, so a link from elsewhere cannot point the app at another server; an override pins
    /// the app to its console.
    public static func of(base: String?, startedAt console: URL, pinned: Bool) throws -> URL {
        guard let base = base?.trimmingCharacters(in: .whitespacesAndNewlines), !base.isEmpty else { return console }
        guard base.contains("://"), let issuer = try? ConsoleAddress.normalize(base) else {
            throw SeyaliError.invalidSignInLink("This sign-in link is for another console (\(base)). Sign in again.")
        }
        if ConsoleAddress.origin(of: issuer) == ConsoleAddress.origin(of: console) { return console }
        guard !pinned, ConsoleHosts.isKnown(issuer) else {
            throw SeyaliError.invalidSignInLink("This sign-in link is for another console (\(base)). Sign in again.")
        }
        return issuer
    }

    /// Where a pasted code is tried: the console the sign-in started at, then, unless pinned, the other consoles this
    /// build knows. The public console sends staff on to the internal one, whose sign-in page shows the code.
    public static func candidates(startedAt console: URL, pinned: Bool) -> [URL] {
        if pinned { return [console] }
        let others = ConsoleHosts.known.filter { ConsoleAddress.origin(of: $0) != ConsoleAddress.origin(of: console) }
        return [console] + others
    }

    /// Exchanges a pasted code at each candidate in turn while the first answers that it does not know the code.
    /// The first console's answer is the one the person sees when none takes it.
    public static func exchange<Result>(candidates: [URL], _ exchange: (URL) async throws -> Result) async throws -> (URL, Result) {
        var firstError: Error?
        for (index, console) in candidates.enumerated() {
            do {
                return (console, try await exchange(console))
            } catch {
                if index == 0 {
                    firstError = error
                    guard isUnknownCode(error) else { throw error }
                }
            }
        }
        throw firstError ?? SeyaliError.invalidSignInLink("That sign-in code is not valid. Sign in again.")
    }

    static func isUnknownCode(_ error: Error) -> Bool {
        if let error = error as? SeyaliError, case .http(400, "invalid_grant", _) = error { return true }
        if let error = error as? ControllerError { return error.status == 400 && error.code == "invalid_grant" }
        return false
    }
}

/// Checks a console address before the app keeps it: `GET /healthz` must answer `{"ok": true}` within a few seconds.
public enum ConsoleReachability {
    public static let timeout: TimeInterval = 5

    public static func check(_ console: URL, transport: any HTTPTransport = URLSessionTransport(session: URLSessionTransport.consoleSession())) async throws {
        var components = URLComponents(url: console, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.path = "/healthz"
        components.query = nil
        guard let url = components.url else { throw SeyaliError.invalidConsoleAddress("\(console.absoluteString) is not a web address.") }
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let answer: (Data, HTTPURLResponse)
        do {
            answer = try await transport.send(request)
        } catch {
            throw SeyaliError.invalidConsoleAddress("\(console.host ?? console.absoluteString) can't be reached. Check the address and your network.")
        }
        let ok = (try? JSONValue.parse(answer.0))?["ok"]?.boolValue == true
        guard (200..<300).contains(answer.1.statusCode), ok else {
            throw SeyaliError.invalidConsoleAddress("\(console.host ?? console.absoluteString) is not a Seyali console.")
        }
    }
}

/// A suspended organization: every call answers `403` with `code: "organization_unavailable"`.
public enum OrganizationUnavailable {
    public static let code = "organization_unavailable"
    public static let message = "Your organization is suspended. Contact your administrator."

    static func matches(status: Int, body: JSONValue?) -> Bool {
        status == 403 && (body?["code"]?.stringValue == code || body?["error"]?.stringValue == code)
    }

    public static func matches(_ error: Error) -> Bool {
        if let error = error as? SeyaliError, case .http(403, OrganizationUnavailable.code, _) = error { return true }
        if let error = error as? ControllerError { return error.status == 403 && error.code == code }
        return false
    }
}

/// The choices under "Sign in to a different server".
public enum ConsoleChoice: Hashable, Sendable {
    case publicConsole
    case internalConsole
    case custom

    public var title: String {
        switch self {
        case .publicConsole: return "Seyali (customers)"
        case .internalConsole: return "ParaFrames internal"
        case .custom: return "Another server"
        }
    }

    /// The host a choice signs in to, for its row.
    public var detail: String? {
        switch self {
        case .publicConsole: return ConsoleHosts.publicConsole.host
        case .internalConsole: return ConsoleHosts.internalConsole?.host
        case .custom: return nil
        }
    }

    /// "ParaFrames internal" is offered only by a build that knows the internal console, and only once this app has
    /// been signed in there. Staff get there by signing in at the public console with their work address, so the
    /// choice is a way back, and customers never see a server they cannot reach.
    public static func offered(remembered: URL?) -> [ConsoleChoice] {
        ConsoleHosts.isInternal(remembered) ? [.publicConsole, .internalConsole, .custom] : [.publicConsole, .custom]
    }

    /// The choice that matches the console the app signs in to now.
    public static func current(_ console: URL?) -> ConsoleChoice {
        guard let console = console else { return .publicConsole }
        if ConsoleHosts.isInternal(console) { return .internalConsole }
        return ConsoleAddress.origin(of: console) == ConsoleAddress.origin(of: ConsoleHosts.publicConsole) ? .publicConsole : .custom
    }

    /// The console to keep for a choice. Another server's address must use HTTPS and answer like a Seyali console.
    public func console(customAddress: String, transport: any HTTPTransport = URLSessionTransport(session: URLSessionTransport.consoleSession())) async throws -> URL {
        switch self {
        case .publicConsole:
            return ConsoleHosts.publicConsole
        case .internalConsole:
            guard let console = ConsoleHosts.internalConsole else { return ConsoleHosts.publicConsole }
            return console
        case .custom:
            let console = try ConsoleAddress.normalize(customAddress)
            try await ConsoleReachability.check(console, transport: transport)
            return console
        }
    }
}
