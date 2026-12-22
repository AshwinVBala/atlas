import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.phase {
        case .launching:
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .signedOut:
            SignInView()
        case .ready:
            MainView()
        }
    }
}

enum SidebarItem: Hashable {
    case session(String)
    case newSession
    case artifacts
    case automations
    case usage
    case account
}

struct MainView: View {
    @Environment(AppModel.self) private var model
    @State private var selection: SidebarItem? = .newSession

    var body: some View {
        NavigationSplitView {
            SidebarView(selection: $selection)
                .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
        } detail: {
            detail
        }
        .onChange(of: selection) { _, newValue in
            guard let item = newValue else { return }
            switch item {
            case .session(let id):
                model.chat.select(id)
            case .newSession:
                model.chat.newSession()
            default:
                break
            }
        }
        .onChange(of: model.chat.selectedSessionID) { _, newValue in
            if let id = newValue, selection != .session(id), isChatSelection {
                selection = .session(id)
            } else if newValue == nil, case .session? = selection {
                selection = .newSession
            }
        }
        .onChange(of: model.engine.generation) { _, _ in
            model.chat.engineChanged()
        }
        .onAppear {
            model.chat.engineChanged()
        }
    }

    private var isChatSelection: Bool {
        guard let item = selection else { return true }
        switch item {
        case .session, .newSession: return true
        default: return false
        }
    }

    @ViewBuilder
    private var detail: some View {
        switch selection ?? .newSession {
        case .artifacts:
            ArtifactsView()
        case .automations:
            AutomationsView()
        case .usage:
            UsageView()
        case .account:
            AccountView()
        case .session, .newSession:
            ChatView()
        }
    }
}
