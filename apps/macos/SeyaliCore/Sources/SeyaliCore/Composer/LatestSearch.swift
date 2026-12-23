import Foundation

/// Runs only the newest of a burst of searches, such as the file search behind the `@` menu while the person types:
/// each call waits `delay` first, a newer call cancels the one before, and an answer that arrives after a newer call
/// started is dropped.
@MainActor
public final class LatestSearch<Value: Sendable> {
    private let delay: UInt64
    private var task: Task<Void, Never>?
    private var generation = 0

    public init(delayNanoseconds: UInt64 = 100_000_000) {
        delay = delayNanoseconds
    }

    public func run(_ work: @escaping @Sendable () async throws -> Value, deliver: @escaping @MainActor (Result<Value, Error>) -> Void) {
        generation += 1
        let mine = generation
        task?.cancel()
        let delay = self.delay
        task = Task { [weak self] in
            if delay > 0 { try? await Task.sleep(nanoseconds: delay) }
            guard !Task.isCancelled, self?.generation == mine else { return }
            let result: Result<Value, Error>
            do {
                result = .success(try await work())
            } catch {
                result = .failure(error)
            }
            guard !Task.isCancelled, self?.generation == mine else { return }
            deliver(result)
        }
    }

    /// Drops whatever is waiting or in flight.
    public func cancel() {
        generation += 1
        task?.cancel()
        task = nil
    }
}
