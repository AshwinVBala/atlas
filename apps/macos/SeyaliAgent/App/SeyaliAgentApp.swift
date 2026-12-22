import AppKit
import SwiftUI

@main
struct SeyaliAgentApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var model = AppModel()

    var body: some Scene {
        Window("Seyali Agent", id: "main") {
            RootView()
                .environment(model)
                .frame(minWidth: 900, minHeight: 600)
                .onAppear {
                    appDelegate.model = model
                    model.launch()
                }
                .onOpenURL { url in
                    model.handle(url: url)
                }
        }
        .defaultSize(width: 1200, height: 800)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Session") {
                    model.chat.newSession()
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(model.phase != .ready)
                Button("Open Folder…") {
                    model.chat.chooseFolder()
                }
                .keyboardShortcut("o", modifiers: .command)
                .disabled(model.phase != .ready)
            }
        }

        Settings {
            SettingsView()
                .environment(model)
        }
    }
}

/// Stops the engine when the app quits.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?

    func applicationWillTerminate(_ notification: Notification) {
        model?.shutdown()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}
