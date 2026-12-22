import SwiftUI
import SeyaliCore

struct SidebarView: View {
    @Environment(AppModel.self) private var model
    @Binding var selection: SidebarItem?
    @State private var renaming: EngineSession?
    @State private var newTitle = ""
    @State private var deleting: EngineSession?

    var body: some View {
        VStack(spacing: 0) {
            folderHeader
            Divider()
            List(selection: $selection) {
                Section("Sessions") {
                    Label("New Session", systemImage: "square.and.pencil")
                        .tag(SidebarItem.newSession)
                    ForEach(model.chat.sessions) { session in
                        SessionRow(session: session, waiting: model.chat.permissions.contains(where: { $0.sessionID == session.id }))
                            .tag(SidebarItem.session(session.id))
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
                Section("Organization") {
                    Label("Artifacts", systemImage: "square.grid.2x2").tag(SidebarItem.artifacts)
                    Label("Automations", systemImage: "clock.arrow.circlepath").tag(SidebarItem.automations)
                    Label("Usage", systemImage: "chart.bar").tag(SidebarItem.usage)
                    Label("Account", systemImage: "person.crop.circle").tag(SidebarItem.account)
                }
            }
            .listStyle(.sidebar)
            EngineStatusBar()
        }
        .sheet(item: $renaming) { session in
            RenameSheet(title: $newTitle) {
                Task { await model.chat.rename(session, to: newTitle) }
                renaming = nil
            } cancel: {
                renaming = nil
            }
        }
        .confirmationDialog("Delete this session?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            presenting: deleting) { session in
            Button("Delete \(session.displayTitle)", role: .destructive) {
                Task { await model.chat.delete(session) }
            }
        } message: { _ in
            Text("The conversation is removed from this Mac. Changes the agent made to your files stay.")
        }
    }

    private var folderHeader: some View {
        Menu {
            Button("Choose Folder…") { model.chat.chooseFolder() }
            let recent = AppSettings.recentFolders.filter { $0 != model.chat.folder }
            if !recent.isEmpty {
                Divider()
                ForEach(recent, id: \.self) { path in
                    Button((path as NSString).abbreviatingWithTildeInPath) { model.chat.open(folder: path) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "folder")
                VStack(alignment: .leading, spacing: 1) {
                    Text(folderName)
                        .font(.headline)
                        .lineLimit(1)
                    if let folder = model.chat.folder {
                        Text((folder as NSString).abbreviatingWithTildeInPath)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .padding(10)
        .help("The folder the agent works in")
    }

    private var folderName: String {
        guard let folder = model.chat.folder else { return "Choose a folder" }
        return (folder as NSString).lastPathComponent
    }
}

struct SessionRow: View {
    let session: EngineSession
    let waiting: Bool

    var body: some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                Text(session.displayTitle)
                    .lineLimit(1)
                Text(Date(timeIntervalSince1970: session.time.updated / 1000), style: .relative)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if waiting {
                Image(systemName: "hand.raised.fill")
                    .foregroundStyle(.orange)
                    .help("Waiting for your answer")
            } else if session.isBusy {
                ProgressView().controlSize(.mini)
            } else if session.outcome == "failed" {
                Image(systemName: "exclamationmark.circle")
                    .foregroundStyle(.red)
                    .help("The last run failed")
            }
        }
    }
}

struct RenameSheet: View {
    @Binding var title: String
    let save: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Rename Session").font(.headline)
            TextField("Title", text: $title)
                .textFieldStyle(.roundedBorder)
                .frame(width: 320)
                .onSubmit(save)
            HStack {
                Spacer()
                Button("Cancel", role: .cancel, action: cancel)
                    .keyboardShortcut(.cancelAction)
                Button("Rename", action: save)
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(20)
    }
}

struct EngineStatusBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .help(help)
    }

    private var color: Color {
        switch model.engine.state {
        case .running: return .green
        case .starting: return .yellow
        case .failed: return .red
        case .stopped: return .gray
        }
    }

    private var text: String {
        switch model.engine.state {
        case .running: return "Agent ready"
        case .starting: return "Starting the agent…"
        case .failed: return "The agent stopped"
        case .stopped: return "The agent is off"
        }
    }

    private var help: String {
        if case .failed(let message) = model.engine.state { return message }
        if case .running(let version) = model.engine.state { return "seyali \(version)" }
        return text
    }
}
