import Foundation
import Observation
import SeyaliCore
import UIKit
@preconcurrency import UserNotifications

/// Notifications on this iPhone: asks for permission, registers the APNs device token with the console, mutes and
/// unmutes this device, and keeps the app badge at the number of sessions that wait on the person.
///
/// The console sends content-free notifications ("A session needs your approval") with the session's opaque
/// `sessionRef`; the app loads everything else from the console when the person opens one.
@MainActor
@Observable
final class PushController {
    enum Authorization: Equatable {
        case unknown
        case notDetermined
        case denied
        case allowed
    }

    private(set) var authorization: Authorization = .unknown
    /// The person's per-device choice. Off keeps the device registered but muted on the console.
    private(set) var enabled: Bool = AppSettings.notificationsEnabled
    private(set) var registered = false
    private(set) var lastError: String?
    private(set) var updating = false

    @ObservationIgnored private var client: ControllerClient?
    @ObservationIgnored private var deviceToken: String?
    @ObservationIgnored private var badge: Int?

    /// The APNs environment this build's tokens belong to (see `README.md`, "Push notifications").
    static var environment: String {
        let setting = Bundle.main.object(forInfoDictionaryKey: "SeyaliAPNsEnvironment") as? String
        let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) }
        return ControllerPush.environment(buildSetting: setting, provisioningProfile: profile)
    }

    /// Starts using the signed-in client: asks for permission the first time, then registers with APNs.
    func signedIn(_ client: ControllerClient) {
        self.client = client
        Task { await prepare() }
    }

    func prepare() async {
        let center = UNUserNotificationCenter.current()
        var settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            settings = await center.notificationSettings()
        }
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            authorization = .allowed
            UIApplication.shared.registerForRemoteNotifications()
        case .denied:
            authorization = .denied
        case .notDetermined:
            authorization = .notDetermined
        @unknown default:
            authorization = .unknown
        }
    }

    /// APNs gave this app its token: register it, on every launch, so the console has the current one.
    func didRegister(deviceToken data: Data) {
        deviceToken = ControllerPush.hex(data)
        Task { await register() }
    }

    func didFailToRegister(_ error: Error) {
        lastError = "This iPhone couldn't turn on notifications: \(error.localizedDescription)"
    }

    func register() async {
        guard let client = client, let token = deviceToken else { return }
        let registration = ControllerDeviceRegistration(token: token, environment: PushController.environment,
                                                        name: UIDevice.current.name, enabled: enabled)
        do {
            let device = try await client.registerDevice(registration)
            AppSettings.pushDeviceID = device.id
            registered = true
            lastError = nil
        } catch {
            lastError = "The console didn't take this iPhone's notifications: \(error.localizedDescription)"
        }
    }

    /// Mutes or unmutes this iPhone on the console.
    func setEnabled(_ on: Bool) async {
        enabled = on
        AppSettings.notificationsEnabled = on
        guard let client = client else { return }
        updating = true
        defer { updating = false }
        if let id = AppSettings.pushDeviceID {
            do {
                _ = try await client.setDevice(id, enabled: on)
                lastError = nil
                return
            } catch let error as ControllerError where error.code == "unknown_device" {
                AppSettings.pushDeviceID = nil
            } catch {
                lastError = "The console didn't save that: \(error.localizedDescription)"
                return
            }
        }
        if on && authorization != .allowed { await prepare() }
        await register()
    }

    /// Removes this iPhone from the console before the key is revoked, and forgets the client.
    func signOut() async {
        if let client = client, let id = AppSettings.pushDeviceID {
            try? await client.removeDevice(id)
        }
        AppSettings.pushDeviceID = nil
        client = nil
        registered = false
        setBadge(0)
    }

    func setBadge(_ count: Int) {
        guard badge != count else { return }
        badge = count
        UNUserNotificationCenter.current().setBadgeCount(count) { _ in }
    }
}
