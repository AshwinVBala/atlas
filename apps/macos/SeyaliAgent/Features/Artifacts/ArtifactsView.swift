import SwiftUI
import SeyaliCore

/// Artifacts, as in the Windows app: a header, a searchable list on the left and the open artifact on the right.
struct ArtifactsView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline(color: Theme.hairline)
            HStack(spacing: 0) {
                ArtifactList(query: $query)
                    .frame(width: 300)
                Hairline(color: Theme.hairline, vertical: true)
                ArtifactDetail()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.surface)
        .task { await model.artifacts.refresh(console: model.console) }
        .onChange(of: model.artifacts.selectedID) { _, newValue in
            selectionChanged(newValue)
        }
    }

    private var header: some View {
        TopBar(leadingInset: SidebarToggleSlot.inset(sidebarVisible: model.sidebarVisible)) {
            SidebarToggleSlot()
            TopBarTitle(title: "Artifacts")
        } trailing: {
            IconButton(systemName: "arrow.clockwise", help: "Refresh") {
                Task { await model.artifacts.refresh(console: model.console) }
            }
        }
    }

    private func selectionChanged(_ id: String?) {
        let artifacts = model.artifacts
        guard let id = id, let artifact = artifacts.artifacts.first(where: { $0.id == id }) else {
            artifacts.close()
            return
        }
        Task { await artifacts.open(artifact, console: model.console) }
    }
}

struct ArtifactList: View {
    @Environment(AppModel.self) private var model
    @Binding var query: String

    var body: some View {
        let artifacts = model.artifacts
        let shown = filtered(artifacts.artifacts)
        VStack(spacing: 0) {
            SearchField(prompt: "Search artifacts", text: $query)
                .padding(Theme.Space.lg)
            if let error = artifacts.error {
                ErrorLine(text: "Artifacts could not be loaded: \(error)")
                    .padding(.horizontal, Theme.Space.lg)
            }
            if shown.isEmpty && !artifacts.loading {
                Text(query.isEmpty ? "No artifacts yet." : "No artifacts match \"\(query)\".")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .multilineTextAlignment(.center)
                    .padding(.top, Theme.Space.xxl)
                    .padding(.horizontal, Theme.Space.lg)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(shown) { artifact in
                            ArtifactRow(artifact: artifact, selected: artifacts.selectedID == artifact.id) {
                                artifacts.selectedID = artifact.id
                            }
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, Theme.Space.md)
                }
            }
        }
    }

    private func filtered(_ list: [ConsoleArtifact]) -> [ConsoleArtifact] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return list }
        return list.filter { artifact in
            artifact.title.lowercased().contains(needle) || (artifact.description ?? "").lowercased().contains(needle)
        }
    }
}

struct ArtifactRow: View {
    let artifact: ConsoleArtifact
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 2) {
                Text(artifact.title)
                    .font(selected ? Typography.bodyMedium : Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                if let description = artifact.description, !description.isEmpty {
                    Text(description)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: selected))
    }
}

struct ArtifactDetail: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let artifacts = model.artifacts
        if artifacts.opening {
            ProgressView().controlSize(.small)
        } else if let error = artifacts.openError {
            VStack(spacing: Theme.Space.md) {
                ErrorLine(text: "This artifact could not be opened: \(error)")
                if let id = artifacts.selectedID, let artifact = artifacts.artifacts.first(where: { $0.id == id }) {
                    Button("Try again") {
                        Task { await artifacts.open(artifact, console: model.console) }
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                }
            }
            .padding(Theme.Space.xl)
        } else if let html = artifacts.openedHTML, let host = artifacts.openedHost, let id = artifacts.openedID {
            ArtifactWebView(html: html, host: host)
                .id(id)
        } else {
            Text("Select an artifact to open it.")
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
        }
    }
}
