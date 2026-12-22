import Foundation
import Observation
import SeyaliCore

@Observable
@MainActor
final class AutomationsModel {
    private(set) var items: [AutomationDetail] = []
    private(set) var loading = false
    var error: String?
    var selectedID: String?
    private(set) var runs: [AutomationRun] = []
    var selectedRunID: String?
    private(set) var receipt: AutomationRunReceipt?
    private(set) var working = false

    var selected: AutomationDetail? {
        items.first(where: { $0.id == selectedID })
    }

    func reset() {
        items = []
        runs = []
        receipt = nil
        selectedID = nil
        selectedRunID = nil
        error = nil
    }

    func refresh(console: ConsoleClient?) async {
        guard let console = console else { return }
        loading = true
        defer { loading = false }
        do {
            items = try await console.automations()
            error = nil
            if selectedID != nil { await loadRuns(console: console) }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func loadRuns(console: ConsoleClient?) async {
        guard let console = console, let id = selectedID else {
            runs = []
            return
        }
        do {
            let loaded = try await console.runs(automationId: id)
            guard selectedID == id else { return }
            runs = loaded
            if let shown = receipt, let current = loaded.first(where: { $0.id == shown.run.id }), current.status != shown.run.status {
                await loadReceipt(console: console)
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// A run the worker or a computer has not finished yet.
    var hasUnfinishedRun: Bool {
        runs.contains { run in ["queued", "claimed", "running"].contains(run.status) }
    }

    /// While the open Automation has an unfinished run, reloads its runs every few seconds, and the open run's
    /// receipt, so Queued turns into Running and then the result without reopening the page.
    func followUnfinishedRuns(console: ConsoleClient?) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(3))
            if Task.isCancelled { return }
            guard selectedID != nil, hasUnfinishedRun else { continue }
            await loadRuns(console: console)
            if selectedRunID != nil { await loadReceipt(console: console) }
            if !hasUnfinishedRun { await refresh(console: console) }
        }
    }

    func loadReceipt(console: ConsoleClient?) async {
        guard let console = console, let id = selectedRunID else {
            receipt = nil
            return
        }
        do {
            let loaded = try await console.receipt(runId: id)
            guard selectedRunID == id else { return }
            receipt = loaded
        } catch {
            self.error = error.localizedDescription
        }
    }

    func create(_ draft: NewCloudAutomation, console: ConsoleClient?) async -> Bool {
        guard let console = console else { return false }
        working = true
        defer { working = false }
        do {
            let created = try await console.createCloudAutomation(draft)
            items.insert(created, at: 0)
            selectedID = created.id
            error = nil
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func runNow(console: ConsoleClient?) async {
        guard let console = console, let id = selectedID else { return }
        await perform {
            let run = try await console.runNow(automationId: id)
            self.runs.insert(run, at: 0)
            self.selectedRunID = run.id
        }
        await refresh(console: console)
    }

    func setActive(_ active: Bool, console: ConsoleClient?) async {
        guard let console = console, let id = selectedID else { return }
        await perform {
            let updated = try await console.setActive(automationId: id, active: active)
            if let index = self.items.firstIndex(where: { $0.id == id }) { self.items[index] = updated }
        }
    }

    func archive(console: ConsoleClient?) async {
        guard let console = console, let id = selectedID else { return }
        await perform {
            try await console.archive(automationId: id)
            self.items.removeAll(where: { $0.id == id })
            self.selectedID = nil
            self.runs = []
        }
    }

    func cancelRun(console: ConsoleClient?) async {
        guard let console = console, let id = selectedRunID else { return }
        await perform {
            let run = try await console.cancel(runId: id)
            if let index = self.runs.firstIndex(where: { $0.id == id }) { self.runs[index] = run }
        }
        await loadReceipt(console: console)
    }

    private func perform(_ work: () async throws -> Void) async {
        working = true
        defer { working = false }
        do {
            try await work()
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}
