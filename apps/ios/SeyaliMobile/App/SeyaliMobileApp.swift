import SwiftUI

@main
struct SeyaliMobileApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(appDelegate.model)
                .onOpenURL { url in
                    appDelegate.model.handle(url: url)
                }
                .onChange(of: scenePhase) { _, phase in
                    appDelegate.model.setActive(phase != .background)
                }
        }
    }
}
