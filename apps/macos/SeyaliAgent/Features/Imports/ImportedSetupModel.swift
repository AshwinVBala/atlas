import Foundation
import Observation
import SeyaliCore

/// What the folder already has for Claude Code, Codex, Cursor and GitHub Copilot, as the engine found it, and the
/// person's answer about the tools (MCP servers) it found. The engine remembers each answer per project.
@Observable
@MainActor
final class ImportedSetupModel {
    private(set) var summary: ImportedSetupSummary?
    /// Servers whose change is on its way to the engine.
    private(set) var changing: Set<String> = []
    var problem: String?
    /// The per-tool switches in the prompt, keyed by server ID. A tool without an entry is on.
    var promptChoices: [String: Bool] = [:]

    @ObservationIgnored private let engine: EngineController
    @ObservationIgnored private var loaded: (folder: String, generation: Int)?
    @ObservationIgnored var onChange: (() -> Void)?

    init(engine: EngineController) {
        self.engine = engine
    }

    /// The question for the chat, while tools wait for an answer in `folder`.
    func prompt(for folder: String?) -> String? {
        guard let summary = summary, summary.directory == folder else { return nil }
        return summary.serverPrompt
    }

    func reset() {
        summary = nil
        loaded = nil
        problem = nil
        promptChoices = [:]
    }

    /// Reads the folder's imported setup once per folder and engine start; `force` reads it again.
    func refresh(folder: String?, force: Bool = false) async {
        guard let folder = folder, let client = engine.client else { return }
        if !force, let loaded = loaded, loaded.folder == folder, loaded.generation == engine.generation { return }
        do {
            let found = try await client.importedSetup(directory: folder)
            summary = found
            loaded = (folder, engine.generation)
            problem = nil
        } catch {
            problem = "Seyali could not check this folder's setup from other agents: \(error.localizedDescription)"
        }
    }

    func choice(for server: ImportedServer) -> Bool {
        promptChoices[server.id] ?? true
    }

    /// Answers the prompt: the switched-on tools turn on, the rest stay off, and the engine remembers both.
    func answerPrompt(turnOn: Bool) async {
        guard let summary = summary else { return }
        let decisions = summary.newServers.map { ($0, turnOn && choice(for: $0)) }
        for (server, enabled) in decisions { await set(server, enabled: enabled, refresh: false) }
        promptChoices = [:]
        await refresh(folder: summary.directory, force: true)
        onChange?()
    }

    func set(_ server: ImportedServer, enabled: Bool) async {
        await set(server, enabled: enabled, refresh: true)
        onChange?()
    }

    private func set(_ server: ImportedServer, enabled: Bool, refresh: Bool) async {
        guard let client = engine.client, let folder = summary?.directory else { return }
        changing.insert(server.id)
        defer { changing.remove(server.id) }
        do {
            let updated = try await client.setImportedServer(directory: folder, id: server.id, enabled: enabled)
            if let index = summary?.servers.firstIndex(where: { $0.id == server.id }) { summary?.servers[index] = updated }
        } catch {
            problem = "\(server.displayName) was not turned \(enabled ? "on" : "off"): \(error.localizedDescription)"
        }
        if refresh { await self.refresh(folder: folder, force: true) }
    }
}
