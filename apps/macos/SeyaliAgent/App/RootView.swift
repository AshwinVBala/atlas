import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.phase {
        case .launching:
            ProgressView()
                .controlSize(.small)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.surface)
        case .signedOut:
            SignInView()
        case .ready:
            MainView()
        }
    }
}

/// The signed-in window, laid out like the Windows app: a 280pt sidebar on the canvas and the page beside it. Settings
/// replaces the sidebar with its own navigation.
struct MainView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.canvas)
            .ignoresSafeArea(.container, edges: .top)
            .overlay {
                if let count = model.handoff.leavingCount {
                    HandoffQuitOverlay(count: count)
                }
            }
            .onChange(of: model.engine.generation) { _, _ in
                model.engineChanged()
            }
            .onAppear {
                model.engineChanged()
            }
    }

    @ViewBuilder
    private var content: some View {
        if case .settings(let page) = model.route {
            SettingsView(page: page)
        } else {
            HStack(spacing: 0) {
                if model.sidebarVisible {
                    SidebarView()
                        .frame(width: Theme.Layout.sidebarWidth)
                }
                MainArea()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

/// The page for the current route.
struct MainArea: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.route {
        case .artifacts:
            ArtifactsView()
        case .automations:
            AutomationsView()
        case .journal(let folder):
            JournalView(folder: folder)
        case .chat, .settings:
            ChatView()
        }
    }
}

/// The leading part of a page's top bar: room for the traffic lights and the sidebar button when the sidebar is
/// hidden.
struct SidebarToggleSlot: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if !model.sidebarVisible {
            IconButton(systemName: "sidebar.left", help: "Show sidebar") {
                model.sidebarVisible = true
            }
        }
    }

    /// How far the top bar's content starts from the window's edge.
    static func inset(sidebarVisible: Bool) -> CGFloat {
        sidebarVisible ? 0 : Theme.Layout.trafficLightsWidth - Theme.Space.lg + Theme.Space.sm
    }
}
