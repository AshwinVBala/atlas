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
                .frame(minWidth: 960, minHeight: 620)
                .tint(Theme.foreground)
                .onAppear {
                    appDelegate.model = model
                    model.launch()
                }
                .onOpenURL { url in
                    model.handle(url: url)
                }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1280, height: 820)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") {
                    model.route = .settings(.preferences)
                }
                .keyboardShortcut(",", modifiers: .command)
                .disabled(model.phase != .ready)
            }
            CommandGroup(replacing: .newItem) {
                Button("New Session") {
                    model.startNewSession()
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(model.phase != .ready)
                Button("Open Folder…") {
                    model.chat.chooseFolder()
                }
                .keyboardShortcut("o", modifiers: .command)
                .disabled(model.phase != .ready)
            }
            CommandGroup(before: .sidebar) {
                Button(model.sidebarVisible ? "Hide Sidebar" : "Show Sidebar") {
                    model.sidebarVisible.toggle()
                }
                .keyboardShortcut("s", modifiers: [.control, .command])
                .disabled(model.phase != .ready)
            }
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
