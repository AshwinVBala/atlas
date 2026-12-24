import SwiftUI
import SeyaliCore

/// The Windows app's sidebar: brand, navigation, every workspace with its sessions, and the account card.
struct SidebarView: View {
    @Environment(AppModel.self) private var model
    @State private var renaming: EngineSession?
    @State private var newTitle = ""
    @State private var deleting: EngineSession?
    @State private var confirmSignOut = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            titleBar
            brandRow
            navigation
            WorkspacesHeader()
                .padding(.top, Theme.Space.lg)
            workspaceList
            Hairline(color: Theme.hairline)
            AccountCard(confirmSignOut: $confirmSignOut)
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.canvas)
        .sheet(item: $renaming) { session in
            RenameSheet(title: $newTitle) {
                Task { await model.chat.rename(session, to: newTitle) }
                renaming = nil
            } cancel: {
                renaming = nil
            }
        }
        .confirmationDialog("Delete this session?", isPresented: deletingBinding, presenting: deleting) { session in
            Button("Delete \(session.displayTitle)", role: .destructive) {
                Task { await model.chat.delete(session) }
            }
        } message: { _ in
            Text("The conversation is removed from this Mac. Changes the agent made to your files stay.")
        }
        .confirmationDialog("Sign out of Seyali Agent?", isPresented: $confirmSignOut) {
            Button("Sign Out", role: .destructive) {
                Task { await model.signOut() }
            }
        } message: {
            Text("The agent stops and this Mac's key is revoked. Your sessions stay on this Mac.")
        }
    }

    private var deletingBinding: Binding<Bool> {
        Binding(get: { deleting != nil }, set: { shown in if !shown { deleting = nil } })
    }

    private var titleBar: some View {
        HStack {
            Spacer()
            IconButton(systemName: "sidebar.left", help: "Hide sidebar") {
                model.sidebarVisible = false
            }
        }
        .padding(.leading, Theme.Layout.trafficLightsWidth)
        .padding(.trailing, 10)
        .frame(height: Theme.Layout.titleBarHeight)
        .background(WindowDragArea())
    }

    private var brandRow: some View {
        HStack(spacing: 8) {
            AppLogo(size: 20)
            Text("Seyali Agent")
                .font(Typography.brand)
                .tracking(-0.4)
                .foregroundStyle(Theme.foreground)
            Spacer()
        }
        .padding(.horizontal, 20)
        .frame(height: 40)
    }

    private var navigation: some View {
        VStack(spacing: 2) {
            SidebarRow(icon: "square.and.pencil", title: "New session", trailing: "⌘N", selected: isNewSession) {
                model.startNewSession()
            }
            SidebarRow(icon: "square.grid.2x2", title: "Artifacts", selected: model.route == .artifacts) {
                model.route = .artifacts
            }
            SidebarRow(icon: "clock", title: "Automations", selected: model.route == .automations) {
                model.route = .automations
            }
            if let folder = model.chat.folder {
                SidebarRow(icon: "book", title: "Journal", selected: model.route == .journal(folder)) {
                    model.route = .journal(folder)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, Theme.Space.sm)
    }

    private var isNewSession: Bool {
        model.route == .chat && model.chat.selectedSessionID == nil
    }

    private var workspaceList: some View {
        ScrollView {
            TimelineView(.periodic(from: Date(), by: 30)) { context in
                WorkspaceListRows(now: context.date, renaming: $renaming, newTitle: $newTitle, deleting: $deleting)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, Theme.Space.xs)
        }
        .frame(maxHeight: .infinity)
    }
}

/// "Workspaces" and the button that adds a folder.
struct WorkspacesHeader: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 6) {
            Text("Workspaces")
                .font(Typography.smallMedium)
                .foregroundStyle(Theme.foreground)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Theme.muted))
            Spacer()
            IconButton(systemName: "plus", help: "Add Folder…") {
                model.route = .chat
                model.chat.addWorkspace()
            }
        }
        .padding(.leading, 10)
        .padding(.horizontal, 10)
    }
}

/// Every workspace in the order it was added, each followed by its sessions when expanded.
struct WorkspaceListRows: View {
    @Environment(AppModel.self) private var model
    let now: Date
    @Binding var renaming: EngineSession?
    @Binding var newTitle: String
    @Binding var deleting: EngineSession?

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 2) {
            if model.chat.workspaces.isEmpty {
                SidebarRow(icon: "folder.badge.plus", title: "Add a folder") {
                    model.route = .chat
                    model.chat.addWorkspace()
                }
                .help("The agent reads and changes files in the folders you add.")
            }
            ForEach(model.chat.workspaces, id: \.self) { path in
                WorkspaceRow(path: path)
                if model.chat.isExpanded(path) && !model.chat.isMissing(path) {
                    WorkspaceSessionRows(workspace: path, now: now, renaming: $renaming, newTitle: $newTitle, deleting: $deleting)
                }
            }
        }
    }
}

/// One workspace: its colored dot, the folder name and the chevron that shows or hides its sessions. A folder that
/// is no longer on disk stays listed, dimmed, with Locate and Remove.
struct WorkspaceRow: View {
    @Environment(AppModel.self) private var model
    let path: String
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 2) {
            Button(action: select) { label }
                .buttonStyle(.plain)
            if hovering && !missing {
                IconButton(systemName: "plus", help: "New session in \(name)", size: 24) {
                    model.startNewSession(in: path)
                }
            }
            trailing
        }
        .padding(.trailing, 4)
        .frame(height: Theme.Layout.rowHeight)
        .modifier(RowHighlight(selected: highlighted))
        .opacity(missing ? 0.55 : 1)
        .onHover { inside in hovering = inside }
        .help(help)
        .contextMenu { WorkspaceMenu(model: model, path: path) }
    }

    private var label: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(Theme.workspaceColor(for: path))
                .frame(width: 14, height: 14)
                .frame(width: 18)
            Text(name)
                .font(active ? Typography.bodyMedium : Typography.body)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 4)
        }
        .padding(.leading, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var trailing: some View {
        if missing {
            IconButton(systemName: "questionmark.folder", help: "Locate…", size: 24) {
                model.chat.locate(workspace: path)
            }
        } else {
            WorkspaceChevron(expanded: model.chat.isExpanded(path)) {
                withAnimation(.easeOut(duration: 0.15)) { model.chat.toggleExpanded(workspace: path) }
            }
        }
    }

    private var name: String { WorkspacePath.displayName(path) }
    private var missing: Bool { model.chat.isMissing(path) }
    private var active: Bool { model.chat.folder == path }

    /// The active workspace is filled while no session of it is open, so one row is filled at a time.
    private var highlighted: Bool {
        active && (model.route != .chat || model.chat.selectedSessionID == nil)
    }

    private var help: String {
        let shown = (path as NSString).abbreviatingWithTildeInPath
        return missing ? "Folder not found: \(shown)" : shown
    }

    private func select() {
        model.route = .chat
        model.chat.activate(workspace: path)
    }
}

/// The chevron that expands or collapses a workspace (React `ChevronRight`, turned down when open).
struct WorkspaceChevron: View {
    let expanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.right")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Theme.mutedForeground)
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .frame(width: 24, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(expanded ? "Hide sessions" : "Show sessions")
        .accessibilityLabel(expanded ? "Collapse" : "Expand")
    }
}

/// The right-click menu of a workspace row.
struct WorkspaceMenu: View {
    let model: AppModel
    let path: String

    var body: some View {
        if model.chat.isMissing(path) {
            Button("Locate…") { model.chat.locate(workspace: path) }
        } else {
            Button("New Session") { model.startNewSession(in: path) }
            Button("Journal") { model.route = .journal(path) }
            Button("Show in Finder") { model.chat.showInFinder(path) }
        }
        Divider()
        Button("Remove from Sidebar") { model.chat.removeWorkspace(path) }
    }
}

/// The sessions of one workspace, newest first. Nothing shows until they have loaded once.
struct WorkspaceSessionRows: View {
    @Environment(AppModel.self) private var model
    let workspace: String
    let now: Date
    @Binding var renaming: EngineSession?
    @Binding var newTitle: String
    @Binding var deleting: EngineSession?

    var body: some View {
        if let sessions = model.chat.sessionsByWorkspace[workspace] {
            if sessions.isEmpty {
                Text("No sessions yet.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, 10)
                    .frame(height: Theme.Layout.rowHeight)
            }
            ForEach(sessions) { session in
                row(session)
            }
        }
    }

    private func row(_ session: EngineSession) -> some View {
        SessionRow(session: session, now: now, selected: isSelected(session),
                   waiting: model.chat.permissions.contains(where: { $0.sessionID == session.id }),
                   cloud: model.handoff.label(for: session.id)) {
            model.openSession(session.id, in: workspace)
        }
        .contextMenu {
            Button("Rename…") {
                newTitle = session.title ?? ""
                renaming = session
            }
            Button("Delete…", role: .destructive) {
                deleting = session
            }
        }
    }

    private func isSelected(_ session: EngineSession) -> Bool {
        model.route == .chat && model.chat.folder == workspace && model.chat.selectedSessionID == session.id
    }
}

/// One session: a state dot when it needs attention, the title and how long ago it changed.
struct SessionRow: View {
    let session: EngineSession
    let now: Date
    let selected: Bool
    let waiting: Bool
    /// Where the cloud has the session ("Running in the cloud"), or nil while it is on this Mac.
    var cloud: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                status
                    .frame(width: 18)
                Text(session.displayTitle)
                    .font(selected ? Typography.bodyMedium : Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                Spacer(minLength: Theme.Space.sm)
                Text(ChatTurn.relativeAge(of: session.time.updated, now: now.timeIntervalSince1970 * 1000))
                    .font(Typography.small)
                    .monospacedDigit()
                    .foregroundStyle(Theme.faint)
            }
            .padding(.horizontal, 10)
            .frame(height: Theme.Layout.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: selected))
        .help(help)
    }

    @ViewBuilder
    private var status: some View {
        if cloud != nil {
            Image(systemName: "cloud")
                .font(.system(size: 11))
                .foregroundStyle(Theme.mutedForeground)
        } else if waiting {
            Circle().fill(Theme.warningDot).frame(width: 7, height: 7)
        } else if session.isBusy {
            ProgressView().controlSize(.mini)
        } else if session.outcome == "failed" {
            Circle().fill(Theme.destructive).frame(width: 7, height: 7)
        } else {
            Color.clear.frame(width: 7, height: 7)
        }
    }

    private var help: String {
        if let cloud = cloud { return "\(cloud). Follow it on your iPhone." }
        if waiting { return "Waiting for your answer" }
        if session.isBusy { return "Working" }
        if session.outcome == "failed" { return "The last run failed" }
        return session.displayTitle
    }
}

/// The signed-in person at the bottom of the sidebar, with Settings, Usage and Sign out.
struct AccountCard: View {
    @Environment(AppModel.self) private var model
    @Binding var confirmSignOut: Bool

    var body: some View {
        HStack(spacing: 10) {
            Avatar(name: name, size: 32)
            VStack(alignment: .leading, spacing: 1) {
                Text(name)
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                Text("Seyali Admin Console")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            EngineStatusIndicator()
            Menu {
                Button("Settings") { model.route = .settings(.preferences) }
                Button("Usage") { model.route = .settings(.usage) }
                Button("Account") { model.route = .settings(.account) }
                Divider()
                Button("Sign Out…") { confirmSignOut = true }
            } label: {
                Image(systemName: "ellipsis")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .frame(width: 28, height: 28)
            .help("Account and settings")
        }
        .padding(.horizontal, 20)
        .frame(height: 64)
    }

    private var name: String {
        let saved = model.account?.user.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !saved.isEmpty { return saved }
        return model.account?.user.email ?? "Signed in"
    }
}

/// A dot that shows only when the agent is not ready, with the reason on hover (P1: report state).
struct EngineStatusIndicator: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.engine.state {
        case .running:
            EmptyView()
        case .starting:
            StatusDot(color: Theme.warningDot)
                .help("Starting the agent")
        case .failed(let message):
            Button {
                model.engine.restart()
            } label: {
                StatusDot(color: Theme.destructive)
            }
            .buttonStyle(.plain)
            .help("The agent stopped: \(message). Click to restart it.")
        case .stopped:
            StatusDot(color: Theme.faint)
                .help("The agent is off")
        }
    }
}

struct RenameSheet: View {
    @Binding var title: String
    let save: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            Text("Rename session")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            TextField("Title", text: $title)
                .fieldChrome()
                .frame(width: 340)
                .onSubmit(save)
            HStack(spacing: Theme.Space.sm) {
                Spacer()
                Button("Cancel", action: cancel)
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                    .keyboardShortcut(.cancelAction)
                Button("Rename", action: save)
                    .buttonStyle(SeyaliButtonStyle(kind: .primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(20)
        .background(Theme.surface)
    }
}
