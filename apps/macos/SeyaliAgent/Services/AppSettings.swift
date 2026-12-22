import Foundation
import SeyaliCore

/// Preferences in the app's defaults domain (`org.paraframes.seyali-agent`). IT can force `ConsoleURL` with a
/// configuration profile (MDM managed preferences); a forced value cannot be changed in the app.
enum AppSettings {
    static let consoleURLKey = "ConsoleURL"
    private static let signedInConsoleKey = "SignedInConsole"
    private static let accountKey = "Account"
    /// Before 2026-12 the app kept up to 8 recent folders here; they are copied into `Workspaces` on first launch.
    private static let legacyRecentFoldersKey = "RecentFolders"
    private static let currentFolderKey = "CurrentFolder"
    private static let workspacesKey = "Workspaces"
    private static let expandedWorkspacesKey = "ExpandedWorkspaces"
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

    /// The active workspace: the folder the agent works in.
    static var currentFolder: String? {
        get { defaults.string(forKey: currentFolderKey) }
        set { defaults.set(newValue, forKey: currentFolderKey) }
    }

    /// Every folder the person added to the sidebar, in order, with the expanded ones and the active one. The first
    /// launch after the update builds the list from the old recent folders and current folder, and saves it.
    static func loadWorkspaces() -> WorkspaceList {
        guard let paths = defaults.stringArray(forKey: workspacesKey) else {
            let migrated = WorkspaceList.migrated(recentFolders: defaults.stringArray(forKey: legacyRecentFoldersKey) ?? [],
                                                  currentFolder: currentFolder)
            save(workspaces: migrated)
            return migrated
        }
        return WorkspaceList(paths: paths, expanded: defaults.stringArray(forKey: expandedWorkspacesKey) ?? [],
                             active: currentFolder)
    }

    static func save(workspaces: WorkspaceList) {
        defaults.set(workspaces.paths, forKey: workspacesKey)
        defaults.set(workspaces.expanded, forKey: expandedWorkspacesKey)
        currentFolder = workspaces.active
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
