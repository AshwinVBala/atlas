import SeyaliCore
import SwiftUI

/// The member's computers, each with its sessions, live from the console. Pull to refresh; tap a session to open it.
struct HomeView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            HomeList()
                .navigationTitle("Seyali")
                .toolbar { toolbar }
                .navigationDestination(for: AppModel.Route.self) { route in
                    switch route {
                    case .session(let key):
                        SessionView(key: key)
                    }
                }
        }
        .sheet(isPresented: $model.showingNewTask) {
            NewTaskView()
        }
        .sheet(isPresented: $model.showingSettings) {
            SettingsView()
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button {
                model.showingSettings = true
            } label: {
                Image(systemName: "gearshape")
            }
            .accessibilityLabel("Settings")
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button {
                model.showingNewTask = true
            } label: {
                Image(systemName: "square.and.pencil")
            }
            .accessibilityLabel("New task")
            .disabled(model.state.computersTakingTasks.isEmpty)
        }
    }
}

struct HomeList: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            ConnectionSection()
            if model.state.loaded && model.state.computers.isEmpty {
                Section {
                    EmptyState(icon: "laptopcomputer.and.iphone", title: "No computers yet",
                               message: "Sign in to Seyali Agent on your Mac with the same account, and turn on phone access in its settings. Your Mac shows up here.")
                        .listRowBackground(Color.clear)
                }
            } else if !model.state.loaded && model.refreshing {
                Section {
                    HStack {
                        Spacer()
                        ProgressView()
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                }
            }
            ForEach(model.state.groups) { group in
                ComputerSection(group: group)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.canvas)
        .refreshable {
            await model.refresh()
        }
    }
}

/// Shown while the live connection is down, with why and when it tries again.
struct ConnectionSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let line = line {
            Section {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(Theme.warning)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(line)
                            .font(Typography.bodyMedium)
                            .foregroundStyle(Theme.foreground)
                        if model.usesTailscale {
                            Text("The phone reaches the console through the company Tailscale network.")
                                .font(Typography.small)
                                .foregroundStyle(Theme.mutedForeground)
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var line: String? {
        if model.reconnecting { return "Reconnecting…" }
        if let error = model.refreshError { return error }
        switch model.feed {
        case .retrying(let seconds, _):
            return "Not connected. Trying again in \(Int(seconds))s."
        case .connecting, .live, .signedOut:
            return nil
        }
    }
}

/// A computer's header and its sessions.
struct ComputerSection: View {
    let group: ControllerComputerGroup

    var body: some View {
        Section {
            if group.sessions.isEmpty {
                Text(emptyText)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.vertical, 4)
            }
            ForEach(group.sessions) { session in
                NavigationLink(value: AppModel.Route.session(session.key)) {
                    SessionRow(session: session)
                }
            }
        } header: {
            ComputerHeader(computer: group.computer)
        } footer: {
            if let footer = footer {
                Text(footer)
                    .font(Typography.small)
            }
        }
    }

    private var emptyText: String {
        group.computer.takesTasks ? "No sessions. Start one with the new task button." : "No sessions."
    }

    private var footer: String? {
        if group.computer.isCloud { return "These sessions continue here while your Mac is away, and go back to it when it's online." }
        switch group.computer.effectiveAccess {
        case "off": return "Phone access is off on this computer. Turn it on in Seyali Agent on the computer."
        case "created": return "This computer shows only the sessions you start from your phone."
        default: return nil
        }
    }
}

struct ComputerHeader: View {
    let computer: ControllerComputer

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            PlatformIcon(platform: computer.platformKind)
            Text(verbatim: computer.label)
                .font(Typography.bodySemibold)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
            Spacer(minLength: Theme.Space.sm)
            if computer.online {
                StatusDot(color: Theme.success, label: "Online")
            } else {
                HStack(spacing: 4) {
                    StatusDot(color: Theme.faint, label: "Offline")
                    if computer.lastSeen != nil {
                        Text("·")
                            .font(Typography.small)
                            .foregroundStyle(Theme.faint)
                        AgoText(date: computer.lastSeen)
                    }
                }
            }
        }
        .textCase(nil)
        .padding(.bottom, 2)
    }
}

/// A session: title, state, folder, what it does or waits on, and when it last changed.
struct SessionRow: View {
    let session: ControllerSession

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Text(verbatim: session.displayTitle)
                    .font(Typography.bodySemibold)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(2)
                Spacer(minLength: Theme.Space.sm)
                AgoText(date: session.updated)
            }
            if let line = detailLine {
                Text(verbatim: line)
                    .font(Typography.small)
                    .foregroundStyle(session.status == .failed ? Theme.destructiveText : Theme.mutedForeground)
                    .lineLimit(2)
            }
            HStack(spacing: 6) {
                StateBadge(status: session.status)
                if let folder = session.workspaceName {
                    Chip(text: folder, icon: "folder")
                }
                if session.reach == "attachable" {
                    Chip(text: "On computer", icon: "laptopcomputer")
                }
            }
        }
        .padding(.vertical, 4)
    }

    private var detailLine: String? {
        if let pending = session.pending { return pending.line }
        if let error = session.error { return error.message }
        if let step = session.latestStep, session.status == .running { return step }
        if let preview = session.preview, !preview.isEmpty { return preview }
        return nil
    }
}
