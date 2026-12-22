import Foundation

/// The console's address, reduced to its origin (`https://host[:port]`).
public enum ConsoleAddress {
    public static let defaultAddress = "https://seyali-admin.internal.paraframes.org"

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
    static func origin(of url: URL) -> String {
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

    /// The one-time code in a callback URL. The console address in it, when present, must be the one signed in to,
    /// so a link from elsewhere cannot point the app at another server.
    public static func grant(fromCallback url: URL, console: URL) throws -> String {
        guard let scheme = url.scheme?.lowercased(), acceptedSchemes.contains(scheme) else {
            throw SeyaliError.invalidSignInLink("This link is not a Seyali Agent sign-in link.")
        }
        guard url.host?.lowercased() == "den-auth" else {
            throw SeyaliError.invalidSignInLink("This link is not a Seyali Agent sign-in link.")
        }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if let base = items.first(where: { $0.name == "denBaseUrl" })?.value, !base.isEmpty {
            guard let baseURL = URL(string: base), ConsoleAddress.origin(of: baseURL) == ConsoleAddress.origin(of: console) else {
                throw SeyaliError.invalidSignInLink("This sign-in link is for another console (\(base)). Sign in again.")
            }
        }
        guard let grant = items.first(where: { $0.name == "grant" })?.value else {
            throw SeyaliError.invalidSignInLink("The sign-in link has no code. Sign in again.")
        }
        return try validGrant(grant)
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
