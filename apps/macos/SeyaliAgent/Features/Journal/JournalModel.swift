import Foundation
import Observation
import SeyaliCore

/// The agent's journal for a workspace, as the engine keeps it in `.seyali/journal/`: the Journal page's entries and
/// settings, and the "While you were away" card for the open session.
@Observable
@MainActor
final class JournalModel {
    /// The folder the page shows.
    private(set) var folder: String?
    private(set) var entries: [AgentJournalEntry] = []
    private(set) var settings: AgentJournalSettings?
    private(set) var loading = false
    private(set) var changingSettings = false
    var problem: String?
    /// Search text and type filter of the page.
    var search = ""
    var types: Set<AgentJournalType> = Set(AgentJournalType.allCases)
    /// The entry being edited in place.
    var editing: String?

    /// The catch-up for the open session, until the person closes it or leaves the session.
    private(set) var catchUp: (session: String, card: AgentJournalCatchUp)?

    @ObservationIgnored private let engine: EngineController
    @ObservationIgnored private let seen = AgentJournalSeen()

    init(engine: EngineController) {
        self.engine = engine
    }

    var days: [AgentJournalDay] {
        AgentJournalTimeline.days(entries, types: types, search: search)
    }

    func reset() {
        folder = nil
        entries = []
        settings = nil
        problem = nil
        catchUp = nil
    }

    // MARK: The page

    func load(folder: String?) async {
        guard let folder = folder, let client = engine.client else { return }
        if self.folder != folder {
            entries = []
            settings = nil
            editing = nil
        }
        self.folder = folder
        loading = true
        defer { loading = false }
        do {
            let list = try await client.journal(directory: folder)
            guard self.folder == folder else { return }
            entries = list.entries
            settings = list.settings
            problem = nil
        } catch {
            problem = "The journal could not be read: \(error.localizedDescription)"
        }
    }

    func save(_ entry: AgentJournalEntry, title: String, body: String) async {
        await update(entry, AgentJournalUpdate(title: title, body: body))
        editing = nil
    }

    func setAnswered(_ entry: AgentJournalEntry, _ answered: Bool) async {
        await update(entry, AgentJournalUpdate(resolved: answered))
    }

    private func update(_ entry: AgentJournalEntry, _ change: AgentJournalUpdate) async {
        guard let folder = folder, let client = engine.client else { return }
        do {
            let updated = try await client.updateJournalEntry(directory: folder, id: entry.id, change)
            if let index = entries.firstIndex(where: { $0.id == entry.id }) { entries[index] = updated }
        } catch {
            problem = "The entry was not saved: \(error.localizedDescription)"
        }
    }

    // MARK: Settings

    func loadSettings(folder: String?) async {
        guard let folder = folder, let client = engine.client else { return }
        do {
            let current = try await client.journalSettings(directory: folder)
            self.folder = folder
            settings = current
        } catch {
            problem = "The journal settings could not be read: \(error.localizedDescription)"
        }
    }

    func setEnabled(_ enabled: Bool) async {
        await change(enabled: enabled, git: nil)
    }

    func setIncludedInGit(_ included: Bool) async {
        await change(enabled: nil, git: included)
    }

    private func change(enabled: Bool?, git: Bool?) async {
        guard let folder = folder, let client = engine.client else { return }
        changingSettings = true
        defer { changingSettings = false }
        do {
            settings = try await client.setJournalSettings(directory: folder, enabled: enabled, git: git)
            problem = nil
        } catch {
            problem = "The journal setting was not changed: \(error.localizedDescription)"
        }
    }

    // MARK: While you were away

    /// Builds the card for a session the person opens: what the agent wrote since they last looked at it on this Mac,
    /// such as work done from the iPhone or by an Automation. Opening it counts as looking, unless the session is
    /// running in the cloud, where its work can't be seen yet.
    func opened(session: String?, folder: String?, heldInCloud: Bool) async {
        guard let session = session, let folder = folder else {
            catchUp = nil
            return
        }
        if catchUp?.session != session { catchUp = nil }
        await show(session: session, folder: folder, markSeen: !heldInCloud)
    }

    /// The person watched the session reach a stop, so what it wrote so far is seen.
    func watched(session: String) {
        seen.markSeen(session)
    }

    /// A session came back from the cloud: show what it did there, since the person last saw it on this Mac.
    func returned(session: String, folder: String) async {
        await show(session: session, folder: folder, markSeen: true)
    }

    private func show(session: String, folder: String, markSeen: Bool) async {
        guard let client = engine.client else { return }
        let since = seen.lastSeen(session) ?? .distantPast
        if markSeen { seen.markSeen(session) }
        guard let list = try? await client.journal(directory: folder, since: since == .distantPast ? nil : since, session: session) else { return }
        let card = AgentJournalCatchUp.build(entries: list.entries, since: since, session: session)
        if !card.isEmpty { catchUp = (session, card) }
    }

    func dismissCatchUp() {
        if let session = catchUp?.session { seen.markSeen(session) }
        catchUp = nil
    }
}
