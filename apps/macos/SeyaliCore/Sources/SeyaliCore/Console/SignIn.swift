import Foundation

/// The console's address, reduced to its origin (`https://host[:port]`).
public enum ConsoleAddress {
    /// Accepts `host`, `host:port` or a full URL. Requires HTTPS, except on this machine for local testing.
    public static func normalize(_ input: String) throws -> URL {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { throw SeyaliError.invalidConsoleAddress("Enter your organization's console address.") }
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text), let host = components.host, !host.isEmpty else {
            throw SeyaliError.invalidConsoleAddress("\(input) is not a web address.")
        }
        let scheme = components.scheme?.lowercased() ?? ""
        let local = ["localhost", "127.0.0.1", "::1"].contains(host.lowercased())
        guard scheme == "https" || (scheme == "http" && local) else {
            throw SeyaliError.invalidConsoleAddress("The console address must start with https://.")
        }
        if components.user != nil || components.password != nil {
            throw SeyaliError.invalidConsoleAddress("The console address must not contain a user name or password.")
        }
        components.scheme = scheme
        components.host = host.lowercased()
        components.path = ""
        components.query = nil
        components.fragment = nil
        guard let url = components.url else { throw SeyaliError.invalidConsoleAddress("\(input) is not a web address.") }
        return url
    }

    /// `origin` of a URL, for comparing addresses: scheme, host and explicit port.
    public static func origin(of url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host?.lowercased() ?? ""
        let defaultPort = scheme == "https" ? 443 : 80
        if let port = url.port, port != defaultPort { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }
}

/// The browser sign-in: open `signInURL`, and the console hands back `seyali-agent://den-auth?grant=…&denBaseUrl=…`.
public enum DesktopSignIn {
    /// The callback scheme the console's `/desktop/sign-in` uses for this app.
    public static let callbackScheme = "seyali-agent"
    static let acceptedSchemes: Set<String> = ["seyali-agent", "openwork"]

    public static func signInURL(console: URL) -> URL {
        var components = URLComponents(url: console, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.path = "/desktop/sign-in"
        components.queryItems = [URLQueryItem(name: "desktopScheme", value: callbackScheme)]
        return components.url ?? console
    }

    /// The one-time code in a callback URL and the console that issued it (`denBaseUrl`), which the app keeps: the
    /// public console sends ParaFrames staff on to the internal one. See `ConsoleIssuer` for which consoles qualify.
    public static func read(callback url: URL, startedAt console: URL, pinned: Bool) throws -> SignInCallback {
        guard let scheme = url.scheme?.lowercased(), acceptedSchemes.contains(scheme) else {
            throw SeyaliError.invalidSignInLink("This link is not a Seyali Agent sign-in link.")
        }
        return try SignInCallback.read(url, startedAt: console, pinned: pinned)
    }

    /// A code pasted from the console's sign-in page.
    public static func grant(fromPasted text: String) throws -> String {
        try validGrant(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    static func validGrant(_ grant: String) throws -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        guard grant.hasPrefix("sgr_"), (12...200).contains(grant.count),
              grant.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            throw SeyaliError.invalidSignInLink("That sign-in code is not valid. Sign in again.")
        }
        return grant
    }
}

/// A sign-in link's one-time code and the console that issued it.
public struct SignInCallback: Equatable, Sendable {
    public var grant: String
    public var console: URL

    static func read(_ url: URL, startedAt console: URL, pinned: Bool) throws -> SignInCallback {
        guard url.host?.lowercased() == "den-auth" else {
            throw SeyaliError.invalidSignInLink("This link is not a Seyali sign-in link.")
        }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let issuer = try ConsoleIssuer.of(base: items.first(where: { $0.name == "denBaseUrl" })?.value, startedAt: console, pinned: pinned)
        guard let grant = items.first(where: { $0.name == "grant" })?.value else {
            throw SeyaliError.invalidSignInLink("The sign-in link has no code. Sign in again.")
        }
        return SignInCallback(grant: try DesktopSignIn.validGrant(grant), console: issuer)
    }
}
