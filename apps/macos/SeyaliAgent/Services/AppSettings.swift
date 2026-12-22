import Foundation
import SeyaliCore

/// Preferences in the app's defaults domain (`org.paraframes.seyali-agent`). IT can force `ConsoleURL` with a
/// configuration profile (MDM managed preferences); a forced value cannot be changed in the app.
enum AppSettings {
    static let consoleURLKey = "ConsoleURL"
    private static let signedInConsoleKey = "SignedInConsole"
    private static let accountKey = "Account"
    private static let recentFoldersKey = "RecentFolders"
    private static let currentFolderKey = "CurrentFolder"
    /// Before 2026-12 one model choice was kept for everyone, and a model the app picked by itself was saved as if the
    /// person had chosen it. That value is dropped; choices are now kept per person under `LastModel.<user id>`.
    private static let legacyLastModelKey = "LastModel"

    private static var defaults: UserDefaults { UserDefaults.standard }

    /// True when a configuration profile sets the console address.
    static var consoleURLIsManaged: Bool {
        defaults.objectIsForced(forKey: consoleURLKey)
    }

    /// The address to show on the sign-in screen: the managed or saved one, else the ParaFrames console.
    static var consoleAddress: String {
        let value = defaults.string(forKey: consoleURLKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return value.isEmpty ? ConsoleAddress.defaultAddress : value
    }

    static func rememberConsoleAddress(_ address: String) {
        if !consoleURLIsManaged { defaults.set(address, forKey: consoleURLKey) }
    }

    /// The console the saved key belongs to.
    static var signedInConsole: URL? {
        get { defaults.string(forKey: signedInConsoleKey).flatMap(URL.init(string:)) }
        set { defaults.set(newValue?.absoluteString, forKey: signedInConsoleKey) }
    }

    struct SavedAccount: Codable, Equatable {
        var user: ConsoleUser
        var organization: ConsoleOrganization
    }

    static var account: SavedAccount? {
        get {
            guard let data = defaults.data(forKey: accountKey) else { return nil }
            return try? JSONDecoder().decode(SavedAccount.self, from: data)
        }
        set {
            if let newValue = newValue, let data = try? JSONEncoder().encode(newValue) {
                defaults.set(data, forKey: accountKey)
            } else {
                defaults.removeObject(forKey: accountKey)
            }
        }
    }

    static var recentFolders: [String] {
        get { defaults.stringArray(forKey: recentFoldersKey) ?? [] }
        set { defaults.set(Array(newValue.prefix(8)), forKey: recentFoldersKey) }
    }

    static var currentFolder: String? {
        get { defaults.string(forKey: currentFolderKey) }
        set { defaults.set(newValue, forKey: currentFolderKey) }
    }

    /// The model this person last picked in the model picker.
    static func lastModel(forUser userID: String?) -> String? {
        guard let userID = userID, !userID.isEmpty else { return nil }
        return defaults.string(forKey: "\(legacyLastModelKey).\(userID)")
    }

    static func setLastModel(_ modelID: String, forUser userID: String?) {
        guard let userID = userID, !userID.isEmpty else { return }
        defaults.set(modelID, forKey: "\(legacyLastModelKey).\(userID)")
    }

    static func forgetLegacyModelChoice() {
        defaults.removeObject(forKey: legacyLastModelKey)
    }

    static func remember(folder: String) {
        var folders = recentFolders.filter { $0 != folder }
        folders.insert(folder, at: 0)
        recentFolders = folders
        currentFolder = folder
    }

    static var logDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Seyali Agent", isDirectory: true)
    }

    static var engineSupportDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        return base.appendingPathComponent("Seyali Agent/engine", isDirectory: true)
    }
}
