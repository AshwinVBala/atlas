import Foundation
import SeyaliCore

/// Preferences in the app's defaults. Managed app configuration (MDM) can pin the console with the `ConsoleURL` key
/// of the `com.apple.configuration.managed` dictionary; a pinned console cannot be changed here.
enum AppSettings {
    static let managedConfigurationKey = "com.apple.configuration.managed"
    static let consoleURLKey = ConsoleSettings.overrideKey
    /// Before 2026-12 the address typed on the sign-in screen, moved to `ConsoleSettings.rememberedKey`.
    private static let legacyConsoleKey = "ConsoleAddress"
    private static let signedInConsoleKey = "SignedInConsole"
    private static let accountKey = "Account"
    private static let notificationsKey = "NotificationsEnabled"
    private static let pushDeviceKey = "PushDeviceID"

    private static var defaults: UserDefaults { UserDefaults.standard }

    /// The address managed app configuration sets, if any.
    static var managedConsoleAddress: String? {
        let managed = defaults.dictionary(forKey: managedConfigurationKey)
        let value = (managed?[consoleURLKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return value.isEmpty ? nil : value
    }

    /// The managed console, else the one the last sign-in came from or the person chose, else the public console:
    /// the same as the person's computers, which sign in at the public console with the same address.
    static let console = ConsoleSettings(store: UserDefaults.standard, override: { managedConsoleAddress })

    /// An install that signed in or saved an address before the update keeps that console.
    static func migrateConsole() {
        console.migrate(legacyKey: legacyConsoleKey, legacyIsManaged: false, signedIn: signedInConsole)
    }

    /// ParaFrames' own console is reached over Tailscale; the public one over the internet.
    static var usesTailscale: Bool {
        ConsoleHosts.isInternal(signedInConsole ?? (try? console.preference.console()))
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

    /// The person's choice to get notifications on this iPhone. Muting keeps the device registered with
    /// `enabled: false`, so the console stops sending to it.
    static var notificationsEnabled: Bool {
        get { defaults.object(forKey: notificationsKey) as? Bool ?? true }
        set { defaults.set(newValue, forKey: notificationsKey) }
    }

    /// The console's id for this iPhone's push registration.
    static var pushDeviceID: String? {
        get { defaults.string(forKey: pushDeviceKey) }
        set { defaults.set(newValue, forKey: pushDeviceKey) }
    }
}
