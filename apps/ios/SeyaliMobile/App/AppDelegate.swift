import SeyaliCore
import UIKit
@preconcurrency import UserNotifications

/// Owns the app model, and receives what only an app delegate gets: the APNs device token and notification taps.
@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let model = AppModel()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        model.start()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        model.push.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        model.push.didFailToRegister(error)
    }

    /// A notification arrived while the app is open: show it as a banner too, since it may be about another session.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    /// The person tapped a notification: open the session it names. It carries no content, so the app loads it.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let payload = ControllerPushPayload(userInfo: response.notification.request.content.userInfo)
        completionHandler()
        guard let payload = payload else { return }
        Task { @MainActor in
            self.model.open(push: payload)
        }
    }
}
