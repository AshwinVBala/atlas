import AppKit
import SwiftUI

/// Settings inside the main window, as in the Windows app: its own navigation with "Back to app", and the page in a
/// centered column with a title and a description.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    let page: SettingsPage

    var body: some View {
        HStack(spacing: 0) {
            SettingsNavigation(page: page)
                .frame(width: Theme.Layout.sidebarWidth)
            Hairline(color: Theme.hairline, vertical: true)
            VStack(spacing: 0) {
                TopBar {
                    TopBarTitle(title: page.title, subtitle: folderName)
                }
                Hairline(color: Theme.hairline)
                ScrollView {
                    pageContent
                        .frame(maxWidth: Theme.Layout.readingWidth, alignment: .leading)
                        .padding(.horizontal, 40)
                        .padding(.top, Theme.Space.xxl)
                        .padding(.bottom, 48)
                        .frame(maxWidth: .infinity)
                }
            }
            .background(Theme.surface)
        }
        .background(Theme.canvas)
    }

    private var folderName: String? {
        model.chat.folder.map { ($0 as NSString).lastPathComponent }
    }

    @ViewBuilder
    private var pageContent: some View {
        switch page {
        case .preferences:
            PreferencesView()
        case .imported:
            ImportedSetupView()
        case .journal:
            JournalSettingsView()
        case .account:
            AccountView()
        case .usage:
            UsageView()
        }
    }
}

struct SettingsNavigation: View {
    @Environment(AppModel.self) private var model
    let page: SettingsPage

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            WindowDragArea()
                .frame(height: Theme.Layout.titleBarHeight)
                .frame(maxWidth: .infinity)
            SidebarRow(icon: "arrow.left", title: "Back to app") {
                model.route = .chat
            }
            .keyboardShortcut(.cancelAction)
            HStack(spacing: 10) {
                Image(systemName: "gearshape")
                    .font(.system(size: 14))
                    .frame(width: 18)
                Text("Settings")
                    .font(Typography.bodyMedium)
            }
            .foregroundStyle(Theme.foreground)
            .padding(.horizontal, 10)
            .frame(height: Theme.Layout.rowHeight)
            .padding(.top, Theme.Space.sm)
            SectionHeader(title: "Workspace")
            row(.preferences)
            row(.imported)
            row(.journal)
            SectionHeader(title: "Cloud")
            row(.account)
            row(.usage)
            Spacer()
        }
        .padding(.horizontal, 10)
        .background(Theme.canvas)
    }

    private func row(_ target: SettingsPage) -> some View {
        SidebarRow(icon: target.icon, title: target.title, selected: target == page) {
            model.route = .settings(target)
        }
    }
}

/// The agent and the console this Mac uses: compact rows with their state and one action each (S2).
struct PreferencesView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            PageHeader(title: "Preferences", description: "The console this Mac signs in to and the agent that runs here.")
            SeyaliCard {
                SettingsRow(title: "Console address", detail: consoleAddress) {
                    if model.consoleIsManaged {
                        HStack(spacing: 4) {
                            Image(systemName: "lock")
                            Text("Set on this Mac")
                        }
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                    }
                }
                Hairline(color: Theme.hairline)
                SettingsRow(title: "Agent", detail: engineStatus) {
                    Button("Restart agent") { model.engine.restart() }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                }
                Hairline(color: Theme.hairline)
                SettingsRow(title: "Folder", detail: folder) {
                    Button("Add folder") { model.chat.addWorkspace() }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                }
                Hairline(color: Theme.hairline)
                SettingsRow(title: "Logs", detail: abbreviated(AppSettings.logDirectory.path)) {
                    Button("Show logs") { NSWorkspace.shared.open(AppSettings.logDirectory) }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                }
                Hairline(color: Theme.hairline)
                SettingsRow(title: "Engine data", detail: abbreviated(AppSettings.engineSupportDirectory.path)) {
                    EmptyView()
                }
            }
            RemoteAccessCard()
            HandoffSettingsCard()
        }
    }

    private var consoleAddress: String {
        model.console?.console.absoluteString ?? model.consoleHost
    }

    private var folder: String {
        model.chat.folder.map { abbreviated($0) } ?? "None chosen"
    }

    private func abbreviated(_ path: String) -> String {
        (path as NSString).abbreviatingWithTildeInPath
    }

    private var engineStatus: String {
        switch model.engine.state {
        case .running(let version): return "Running, seyali \(version)"
        case .starting: return "Starting"
        case .failed(let message): return "Stopped: \(message)"
        case .stopped: return "Off"
        }
    }
}
