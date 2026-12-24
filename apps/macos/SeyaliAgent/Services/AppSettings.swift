import Foundation
import SeyaliCore

/// Preferences in the app's defaults domain (`org.paraframes.seyali-agent`). `ConsoleURL` pins the console: set by a
/// configuration profile, by a tester with `defaults write org.paraframes.seyali-agent ConsoleURL https://…`, or as a
/// launch argument. A pinned console cannot be changed in the app.
enum AppSettings {
    static let consoleURLKey = ConsoleSettings.overrideKey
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

    /// The pinned console, else the one the last sign-in came from or the person chose, else the public console.
    static let console = ConsoleSettings(store: UserDefaults.standard, override: { UserDefaults.standard.string(forKey: consoleURLKey) })

    /// Before 2026-12 the app saved the typed address under `ConsoleURL`, which now pins the console. The first
    /// launch after the update keeps it, or the console the app was signed in to, as the remembered console.
    static func migrateConsole() {
        console.migrate(legacyKey: consoleURLKey, legacyIsManaged: defaults.objectIsForced(forKey: consoleURLKey), signedIn: signedInConsole)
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

    // MARK: Remote sessions

    private static let runnerIdKey = "RemoteRunnerID"
    private static let remoteAccessKey = "RemoteAccess"
    private static let remoteLastConnectedKey = "RemoteLastConnected"

    /// This Mac's id as a remote-session computer: made once and kept, so the phone knows it across launches.
    static var runnerId: String {
        get {
            if let saved = defaults.string(forKey: runnerIdKey), saved.count >= 8 { return saved }
            let made = RunnerRegistration.newRunnerId()
            defaults.set(made, forKey: runnerIdKey)
            return made
        }
        set { defaults.set(newValue, forKey: runnerIdKey) }
    }

    /// What the person lets their phone reach on this Mac, per console and organization. Nil until they choose.
    static func remoteAccess(console: URL, organization: String) -> RunnerAccess? {
        defaults.string(forKey: "\(remoteAccessKey).\(console.absoluteString).\(organization)").flatMap(RunnerAccess.init(rawValue:))
    }

    static func setRemoteAccess(_ access: RunnerAccess, console: URL, organization: String) {
        defaults.set(access.rawValue, forKey: "\(remoteAccessKey).\(console.absoluteString).\(organization)")
    }

    /// When the console last answered this Mac, for Settings.
    static var remoteLastConnected: Date? {
        get { defaults.object(forKey: remoteLastConnectedKey) as? Date }
        set { defaults.set(newValue, forKey: remoteLastConnectedKey) }
    }

    /// The remote-session journals, one private folder per account.
    static var remoteSessionsDirectory: URL {
        applicationSupport.appendingPathComponent("Seyali Agent/remote", isDirectory: true)
    }

    static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    private static var applicationSupport: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
    }

    /// Cloud handoff's private files: file hashes, the newest checkpoint of each session, the Mac's own session
    /// exports kept before a return (7 days), and returns in progress. One folder per account.
    static var handoffDirectory: URL {
        applicationSupport.appendingPathComponent("Seyali Agent/handoff", isDirectory: true)
    }

    static var engineSupportDirectory: URL {
        applicationSupport.appendingPathComponent("Seyali Agent/engine", isDirectory: true)
    }
}
