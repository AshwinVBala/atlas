import SwiftUI
import SeyaliCore

struct ArtifactsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var artifacts = model.artifacts
        HSplitView {
            List(selection: $artifacts.selectedID) {
                ForEach(artifacts.artifacts) { artifact in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(artifact.title).lineLimit(1)
                        if let description = artifact.description, !description.isEmpty {
                            Text(description)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                    }
                    .tag(artifact.id)
                }
            }
            .frame(minWidth: 220, idealWidth: 260, maxWidth: 360)
            .overlay {
                if artifacts.artifacts.isEmpty && !artifacts.loading {
                    ContentUnavailableView("No artifacts yet", systemImage: "square.grid.2x2",
                                           description: Text(artifacts.error ?? "Artifacts the agent builds, and ones shared with you, appear here."))
                }
            }

            detail
                .frame(minWidth: 400, maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationTitle("Artifacts")
        .toolbar {
            ToolbarItem {
                Button {
                    Task { await artifacts.refresh(console: model.console) }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
            }
        }
        .task { await artifacts.refresh(console: model.console) }
        .onChange(of: artifacts.selectedID) { _, newValue in
            guard let id = newValue, let artifact = artifacts.artifacts.first(where: { $0.id == id }) else {
                artifacts.close()
                return
            }
            Task { await artifacts.open(artifact, console: model.console) }
        }
    }

    @ViewBuilder
    private var detail: some View {
        let artifacts = model.artifacts
        if artifacts.opening {
            ProgressView("Opening…")
        } else if let error = artifacts.openError {
            ContentUnavailableView("This artifact could not be opened", systemImage: "exclamationmark.triangle", description: Text(error))
        } else if let html = artifacts.openedHTML, let host = artifacts.openedHost, let id = artifacts.openedID {
            ArtifactWebView(html: html, host: host)
                .id(id)
        } else {
            ContentUnavailableView("Choose an artifact", systemImage: "square.grid.2x2")
        }
    }
}
