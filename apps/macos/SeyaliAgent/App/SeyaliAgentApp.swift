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
                Button("Add Folder…") {
                    model.chat.addWorkspace()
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

/// Moves working sessions to the cloud before the app quits, then stops the engine.
///
/// Closing the window quits the app, as it always has for this single-window app, so closing it and Command-Q do the
/// same thing: with a session working and cloud handoff on, the app holds the quit for at most eight seconds while it
/// saves a last checkpoint and asks the console to continue the session, showing "Moving N sessions to the cloud".
/// Offline or on failure it quits anyway; the console's two-minute rule still moves a session with a fresh checkpoint.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let handoff = model?.handoff, handoff.shouldMoveOnQuit else { return .terminateNow }
        Task { @MainActor in
            await handoff.moveForQuit()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        model?.shutdown()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}
