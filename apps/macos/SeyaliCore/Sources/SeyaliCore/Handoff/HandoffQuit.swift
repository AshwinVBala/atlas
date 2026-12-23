import Foundation

/// The person quits Seyali Agent while sessions work: save a last checkpoint of each, then ask the console to move
/// them now rather than after two minutes offline. Bounded by a deadline and never throws, so quitting never hangs:
/// whatever did not finish in time falls back to the two-minute rule with the newest checkpoint.
public enum HandoffQuit {
    public struct Result: Hashable, Sendable {
        /// Sessions whose last checkpoint was saved (or already current).
        public var saved: [String] = []
        /// The console's answer to the leave request, nil when it was not sent or failed.
        public var answer: HandoffLeaveAnswer?
        public var timedOut = false

        /// Sessions the console is moving.
        public var moving: [String] { answer?.items.filter(\.moving).map(\.sessionId) ?? [] }
    }

    public static func leave(_ sessions: [HandoffCheckpointInput], checkpointer: HandoffCheckpointer, console: HandoffConsole,
                             settings: HandoffSettings, timeout: TimeInterval) async -> Result {
        guard !sessions.isEmpty else { return Result() }
        let started = Date()
        let box = HandoffResultBox()
        let saving = max(0.5, timeout - 2)
        let finished: Bool? = await HandoffDeadline.run(seconds: saving) {
            for session in sessions {
                if Task.isCancelled { return false }
                if (try? await checkpointer.checkpoint(session, settings: settings)) != nil { box.saved(session.sessionId) }
            }
            return true
        }
        let remaining = max(0.5, timeout - Date().timeIntervalSince(started))
        let request = HandoffLeaveRequest(sessions: sessions.map {
            HandoffLeaveRequest.Session(workspaceId: $0.workspaceId, sessionId: $0.sessionId, lastStepAt: $0.stepAt)
        })
        let answered: Bool? = await HandoffDeadline.run(seconds: remaining) {
            guard let answer = try? await console.leave(request) else { return false }
            box.answered(answer)
            return true
        }
        var result = box.result
        result.timedOut = finished == nil || answered == nil
        return result
    }
}

final class HandoffResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value = HandoffQuit.Result()

    func saved(_ sessionId: String) {
        lock.lock()
        value.saved.append(sessionId)
        lock.unlock()
    }

    func answered(_ answer: HandoffLeaveAnswer) {
        lock.lock()
        value.answer = answer
        lock.unlock()
    }

    var result: HandoffQuit.Result {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// Runs work for at most `seconds`. Returns nil when the time ran out first; the work is cancelled then, and its
/// result is dropped if it finishes later.
public enum HandoffDeadline {
    public static func run<T: Sendable>(seconds: TimeInterval, _ work: @escaping @Sendable () async -> T) async -> T? {
        let gate = HandoffGate()
        return await withCheckedContinuation { (continuation: CheckedContinuation<T?, Never>) in
            let task = Task {
                let value = await work()
                if gate.claim() { continuation.resume(returning: value) }
            }
            Task {
                try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
                if gate.claim() {
                    task.cancel()
                    continuation.resume(returning: nil)
                }
            }
        }
    }
}

/// Lets exactly one of several racers through.
final class HandoffGate: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if claimed { return false }
        claimed = true
        return true
    }
}
