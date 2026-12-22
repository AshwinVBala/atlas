import Foundation
import Observation
import SeyaliCore

@Observable
@MainActor
final class ArtifactsModel {
    /// The script message handler the artifact page talks to.
    static let handlerName = "seyaliHost"

    private(set) var artifacts: [ConsoleArtifact] = []
    private(set) var loading = false
    var error: String?
    var selectedID: String?
    private(set) var openedID: String?
    private(set) var openedHTML: String?
    private(set) var openedHost: ArtifactHost?
    private(set) var opening = false
    var openError: String?

    func reset() {
        artifacts = []
        selectedID = nil
        close()
    }

    func refresh(console: ConsoleClient?) async {
        guard let console = console else { return }
        loading = true
        defer { loading = false }
        do {
            artifacts = try await console.artifacts()
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    func open(_ artifact: ConsoleArtifact, console: ConsoleClient?) async {
        guard let console = console, openedID != artifact.id else { return }
        close()
        opening = true
        defer { opening = false }
        let host = ArtifactHost(client: console.artifactServer(artifact.connectionId))
        do {
            let html = try await host.open(artifact: artifact)
            guard selectedID == artifact.id else { return }
            openedHost = host
            openedHTML = ArtifactHost.shellHTML(artifactHTML: html, title: artifact.title, handlerName: ArtifactsModel.handlerName)
            openedID = artifact.id
        } catch let failure as ArtifactHostError {
            openError = failure.message
        } catch {
            openError = error.localizedDescription
        }
    }

    func close() {
        openedID = nil
        openedHTML = nil
        openedHost = nil
        openError = nil
    }
}
