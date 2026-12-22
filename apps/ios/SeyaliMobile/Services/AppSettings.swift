import Foundation
import SeyaliCore

/// Preferences in the app's defaults. IT can set the console address with managed app configuration (MDM): the
/// `ConsoleURL` key of the `com.apple.configuration.managed` dictionary. A managed address cannot be changed here.
enum AppSettings {
    static let managedConfigurationKey = "com.apple.configuration.managed"
    static let consoleURLKey = "ConsoleURL"
    private static let savedConsoleKey = "ConsoleAddress"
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

    static var consoleIsManaged: Bool { managedConsoleAddress != nil }

    /// The address the sign-in screen shows: the managed one, else the last one used, else the ParaFrames console.
    static var consoleAddress: String {
        if let managed = managedConsoleAddress { return managed }
        let saved = defaults.string(forKey: savedConsoleKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return saved.isEmpty ? ConsoleAddress.defaultAddress : saved
    }

    static func rememberConsoleAddress(_ address: String) {
        if !consoleIsManaged { defaults.set(address, forKey: savedConsoleKey) }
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
