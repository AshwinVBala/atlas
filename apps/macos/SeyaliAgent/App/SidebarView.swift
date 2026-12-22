import SwiftUI
import SeyaliCore

/// The Windows app's sidebar: brand, navigation, the workspace folder with its sessions, and the account card.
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
            WorkspaceHeader()
                .padding(.top, Theme.Space.lg)
            sessionList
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
        }
        .padding(.horizontal, 10)
        .padding(.top, Theme.Space.sm)
    }

    private var isNewSession: Bool {
        model.route == .chat && model.chat.selectedSessionID == nil
    }

    private var sessionList: some View {
        ScrollView {
            TimelineView(.periodic(from: Date(), by: 30)) { context in
                SessionListRows(now: context.date, renaming: $renaming, newTitle: $newTitle, deleting: $deleting)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, Theme.Space.xs)
        }
        .frame(maxHeight: .infinity)
    }
}

/// "Workspaces" and the folder the agent works in, with a menu to change it.
struct WorkspaceHeader: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text("Workspaces")
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.foreground)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Theme.muted))
                Spacer()
                IconButton(systemName: "plus", help: "Choose another folder") {
                    model.chat.chooseFolder()
                }
            }
            .padding(.leading, 10)
            .padding(.trailing, 0)
            folderRow
        }
        .padding(.horizontal, 10)
    }

    private var folderRow: some View {
        HStack(spacing: 10) {
            if model.chat.folder != nil {
                Circle()
                    .fill(Theme.workspaceDot)
                    .frame(width: 14, height: 14)
                    .frame(width: 18)
            } else {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 18)
            }
            Text(folderName)
                .font(Typography.body)
                .foregroundStyle(model.chat.folder == nil ? Theme.mutedForeground : Theme.foreground)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(folderPath)
            Spacer(minLength: 4)
            FolderMenu()
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(height: Theme.Layout.rowHeight)
    }

    private var folderName: String {
        guard let folder = model.chat.folder else { return "Choose a folder" }
        return (folder as NSString).lastPathComponent
    }

    private var folderPath: String {
        guard let folder = model.chat.folder else { return "The agent reads and changes files in the folder you choose." }
        return (folder as NSString).abbreviatingWithTildeInPath
    }
}

/// The chevron menu next to the folder: choose a folder, or go back to a recent one.
struct FolderMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Button("Choose Folder…") { model.chat.chooseFolder() }
            let recent: [String] = AppSettings.recentFolders.filter { $0 != model.chat.folder }
            if !recent.isEmpty {
                Divider()
                ForEach(recent, id: \.self) { path in
                    Button((path as NSString).abbreviatingWithTildeInPath) {
                        model.route = .chat
                        model.chat.open(folder: path)
                    }
                }
            }
        } label: {
            Image(systemName: "chevron.down")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .frame(width: 24, height: 24)
        .help("Change folder")
    }
}

/// The sessions of the open folder, newest first.
struct SessionListRows: View {
    @Environment(AppModel.self) private var model
    let now: Date
    @Binding var renaming: EngineSession?
    @Binding var newTitle: String
    @Binding var deleting: EngineSession?

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 2) {
            if model.chat.folder != nil && model.chat.sessions.isEmpty {
                Text("No sessions yet.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, 10)
                    .frame(height: Theme.Layout.rowHeight)
            }
            ForEach(model.chat.sessions) { session in
                SessionRow(session: session, now: now, selected: isSelected(session),
                           waiting: model.chat.permissions.contains(where: { $0.sessionID == session.id })) {
                    model.openSession(session.id)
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
        }
    }

    private func isSelected(_ session: EngineSession) -> Bool {
        model.route == .chat && model.chat.selectedSessionID == session.id
    }
}

/// One session: a state dot when it needs attention, the title and how long ago it changed.
struct SessionRow: View {
    let session: EngineSession
    let now: Date
    let selected: Bool
    let waiting: Bool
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
        if waiting {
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
