import Foundation
import Observation
import SeyaliCore

@Observable
@MainActor
final class UsageModel {
    private(set) var usage: ConsoleUsage?
    private(set) var limits: ConsoleUsageLimits?
    private(set) var loading = false
    var error: String?

    func reset() {
        usage = nil
        limits = nil
        error = nil
    }

    func refresh(console: ConsoleClient?) async {
        guard let console = console else { return }
        loading = true
        defer { loading = false }
        do {
            async let usage = console.usage(days: 30)
            async let limits = console.usageLimits()
            self.usage = try await usage
            self.limits = try await limits
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}
