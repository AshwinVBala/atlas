import Foundation

/// How the app starts the bundled `seyali` engine: its arguments and a minimal environment.
///
/// The engine runs `seyali serve --stdio` on a free loopback port. In stdio mode it prints `{"url": "..."}` once it
/// listens, removes the server password from the environment its tools inherit, and exits when its standard input
/// closes, so it never outlives the app. The model provider is the compiled-in `paraframes` provider, pointed at the
/// console's Seyali Guard (`<console>/v1`) with the member's own key; the engine fetches the member's agent rules from
/// the console with that key too. Nothing else from the app's environment is passed on.
public struct EngineProcessConfiguration: Sendable {
    public var executable: URL
    public var console: URL
    public var apiKey: String
    public var password: String
    /// `~/Library/Application Support/Seyali Agent/engine`: the engine's config, data, cache and state.
    public var supportDirectory: URL
    public var homeDirectory: URL
    public var temporaryDirectory: URL
    /// Folder the engine starts in. Sessions name their own folder, so this is only the default.
    public var workingDirectory: URL
    public var userName: String?
    public var shell: String?

    /// Where command-line tools live on a Mac, since apps started from Finder get a bare PATH.
    public static let defaultPath = [
        "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
    ].joined(separator: ":")

    public init(executable: URL, console: URL, apiKey: String, password: String, supportDirectory: URL,
                homeDirectory: URL, temporaryDirectory: URL, workingDirectory: URL, userName: String? = nil, shell: String? = nil) {
        self.executable = executable
        self.console = console
        self.apiKey = apiKey
        self.password = password
        self.supportDirectory = supportDirectory
        self.homeDirectory = homeDirectory
        self.temporaryDirectory = temporaryDirectory
        self.workingDirectory = workingDirectory
        self.userName = userName
        self.shell = shell
    }

    public var arguments: [String] {
        ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]
    }

    /// Seyali Guard's OpenAI-compatible endpoint.
    public var modelBaseURL: String {
        ConsoleAddress.origin(of: console) + "/v1"
    }

    public var configDirectory: URL { supportDirectory.appendingPathComponent("config", isDirectory: true) }
    public var dataDirectory: URL { supportDirectory.appendingPathComponent("data", isDirectory: true) }
    public var cacheDirectory: URL { supportDirectory.appendingPathComponent("cache", isDirectory: true) }
    public var stateDirectory: URL { supportDirectory.appendingPathComponent("state", isDirectory: true) }

    /// Directories to create (mode 0700) before launch.
    public var directories: [URL] {
        [supportDirectory, configDirectory, dataDirectory, cacheDirectory, stateDirectory]
    }

    public var environment: [String: String] {
        var environment: [String: String] = [
            "PATH": EngineProcessConfiguration.defaultPath,
            "HOME": homeDirectory.path,
            "TMPDIR": temporaryDirectory.path,
            "LANG": "en_US.UTF-8",
            "XDG_CONFIG_HOME": configDirectory.path,
            "XDG_DATA_HOME": dataDirectory.path,
            "XDG_CACHE_HOME": cacheDirectory.path,
            "XDG_STATE_HOME": stateDirectory.path,
            "PARAFRAMES_MODEL_BASE_URL": modelBaseURL,
            "PARAFRAMES_MODEL_API_KEY": apiKey,
            "OPENCODE_SERVER_PASSWORD": password,
        ]
        if let userName = userName, !userName.isEmpty {
            environment["USER"] = userName
            environment["LOGNAME"] = userName
        }
        if let shell = shell, !shell.isEmpty { environment["SHELL"] = shell }
        return environment
    }

    /// The server address from the engine's first line of output: `{"url":"http://127.0.0.1:PORT"}` in stdio mode,
    /// or `server listening on http://…` otherwise. Only loopback addresses are accepted.
    public static func listeningURL(fromLine line: String) -> URL? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        var candidate: String?
        if trimmed.hasPrefix("{"), let value = try? JSONValue.parse(trimmed) {
            candidate = value["url"]?.stringValue
        } else if let range = trimmed.range(of: "server listening on ") {
            candidate = String(trimmed[range.upperBound...]).split(separator: " ").first.map(String.init)
        }
        guard let text = candidate, let url = URL(string: text), url.scheme == "http",
              let host = url.host, ["127.0.0.1", "localhost", "::1"].contains(host), url.port != nil else { return nil }
        return url
    }

    /// A random password for the engine's HTTP Basic auth.
    public static func randomPassword() -> String {
        var generator = SystemRandomNumberGenerator()
        let alphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        return String((0..<40).map { _ in alphabet[Int(generator.next(upperBound: UInt64(alphabet.count)))] })
    }
}
