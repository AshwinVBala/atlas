import Foundation
import Security

/// The member's personal key, one item per console, in the data protection keychain. Access there follows the app's
/// team and bundle identifier (the `keychain-access-groups` entitlement), so rebuilding or updating the app never asks
/// for the login keychain password. A build signed without a team cannot use it and falls back to the login keychain.
enum Keychain {
    static let service = "org.paraframes.seyali-agent.console-key"

    enum KeychainError: LocalizedError {
        case status(OSStatus)

        var errorDescription: String? {
            switch self {
            case .status(let status):
                let message = SecCopyErrorMessageString(status, nil) as String? ?? "error \(status)"
                return "The keychain refused to save your sign-in: \(message)"
            }
        }
    }

    private static var dataProtectionAvailable = true

    private static func query(account: String, dataProtection: Bool) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if dataProtection { query[kSecUseDataProtectionKeychain as String] = true }
        return query
    }

    private static func noteMissingEntitlement(_ status: OSStatus) -> Bool {
        guard status == errSecMissingEntitlement else { return false }
        dataProtectionAvailable = false
        return true
    }

    static func save(token: String, account: String) throws {
        if dataProtectionAvailable {
            let status = store(token: token, account: account, dataProtection: true)
            if status == errSecSuccess { return }
            if !noteMissingEntitlement(status) { throw KeychainError.status(status) }
        }
        let status = store(token: token, account: account, dataProtection: false)
        guard status == errSecSuccess else { throw KeychainError.status(status) }
    }

    private static func store(token: String, account: String, dataProtection: Bool) -> OSStatus {
        let data = Data(token.utf8)
        let target = query(account: account, dataProtection: dataProtection)
        let status = SecItemUpdate(target as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard status == errSecItemNotFound else { return status }
        var item = target
        item[kSecValueData as String] = data
        item[kSecAttrLabel as String] = "Seyali Agent sign-in"
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil)
    }

    /// Reads only the data protection keychain while it is available, so a sign-in saved by an older build in the
    /// login keychain is never read: reading it is what asked for the password. That build's sign-in is asked for again
    /// once, then kept here.
    static func token(account: String) -> String? {
        if dataProtectionAvailable {
            let (status, token) = read(account: account, dataProtection: true)
            if !noteMissingEntitlement(status) { return token }
        }
        return read(account: account, dataProtection: false).1
    }

    private static func read(account: String, dataProtection: Bool) -> (OSStatus, String?) {
        var item = query(account: account, dataProtection: dataProtection)
        item[kSecReturnData as String] = true
        item[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(item as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return (status, nil) }
        return (status, String(data: data, encoding: .utf8))
    }

    /// Signing out removes the sign-in from both keychains, including one an older build left in the login keychain.
    static func delete(account: String) {
        if dataProtectionAvailable { SecItemDelete(query(account: account, dataProtection: true) as CFDictionary) }
        SecItemDelete(query(account: account, dataProtection: false) as CFDictionary)
    }
}
