import Foundation

/// What a return did, for the note in the session.
public struct HandoffReturnOutcome: Hashable, Sendable {
    public var handoffId: String
    public var workspaceId: String
    public var sessionId: String
    /// Files the cloud changed that are now changed on the Mac too.
    public var changed: Int
    public var conflicts: [HandoffConflict]
    /// Paths the cloud changed but did not send (too large, a link pointing outside, over the folder limit).
    public var skipped: [String]
    /// The Mac sent the continue prompt: the task goes on here.
    public var resumed: Bool
    /// Where the Mac's own copy of the session was kept, when on disk.
    public var keptExport: URL?
}

/// Brings one session back from the cloud: downloads the return package and checks every hash, applies the files,
/// replaces the Mac's copy of the session with the cloud's (keeping the Mac's own export for 7 days), sends the
/// continue prompt when the cloud was mid-task, and acknowledges so the console deletes the cloud copy. Each step is
/// recorded; after a failure nothing is acknowledged, and running it again goes on from the step that failed.
public struct HandoffReturner: Sendable {
    private let console: HandoffConsole
    private let engine: any HandoffEngine
    private let store: HandoffStore
    private let scratch: URL

    public init(console: HandoffConsole, engine: any HandoffEngine, store: HandoffStore, scratch: URL = FileManager.default.temporaryDirectory) {
        self.console = console
        self.engine = engine
        self.store = store
        self.scratch = scratch
    }

    /// `folder` is the Mac's folder of the handoff's workspace.
    public func bringBack(handoffId: String, folder: String) async throws -> HandoffReturnOutcome {
        let package = try await console.returnPackage(handoffId: handoffId)
        var progress = store.progress(handoffId: handoffId)
        let blobs = scratch.appendingPathComponent("seyali-return-\(handoffId.filter { $0.isLetter || $0.isNumber || $0 == "_" })", isDirectory: true)
        try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fetch: (String) async throws -> URL = { hash in
            let file = blobs.appendingPathComponent(hash)
            if FileManager.default.fileExists(atPath: file.path) { return file }
            let data = try await console.download(sha256: hash)
            try data.write(to: file, options: .atomic)
            return file
        }
        if !progress.filesApplied {
            for hash in Set(package.changes.compactMap { $0.action == .write && $0.kind == .file ? $0.sha256 : nil }).sorted() {
                _ = try await fetch(hash)
            }
            let applied = try HandoffApplier(folder: URL(fileURLWithPath: folder, isDirectory: true)).apply(package.changes) { hash in
                try Data(contentsOf: blobs.appendingPathComponent(hash))
            }
            progress.filesApplied = true
            progress.changed = applied.applied.count + applied.merged.count
            progress.conflicts = applied.conflicts
            store.setProgress(progress, handoffId: handoffId)
        }
        var kept: URL?
        if !progress.sessionReplaced {
            let session = try Data(contentsOf: try await fetch(package.session.sha256))
            guard HandoffExport.info(session)?.id == package.sessionId else { throw HandoffFailure.corrupt("The cloud sent another session.") }
            kept = try await replace(sessionId: package.sessionId, with: session, folder: folder)
            progress.sessionReplaced = true
            store.setProgress(progress, handoffId: handoffId)
        }
        if package.resume && !progress.resumed, let prompt = package.continuePrompt {
            let names = progress.conflicts.map { $0.cloudCopy ?? $0.path }
            let listed = names.isEmpty ? "" : " Files both changed: \(names.joined(separator: ", "))."
            try await engine.prompt(sessionID: package.sessionId, messageID: "msg_handoffback\(handoffId.filter { $0.isLetter || $0.isNumber })",
                                    text: prompt + listed)
            progress.resumed = true
            store.setProgress(progress, handoffId: handoffId)
        }
        try await console.acknowledge(handoffId: handoffId, conflicts: progress.conflicts.count)
        store.setProgress(nil, handoffId: handoffId)
        store.setCommitted(nil, workspaceId: package.workspaceId, sessionId: package.sessionId)
        try? FileManager.default.removeItem(at: blobs)
        return HandoffReturnOutcome(handoffId: handoffId, workspaceId: package.workspaceId, sessionId: package.sessionId,
                                    changed: progress.changed, conflicts: progress.conflicts, skipped: package.skipped.map(\.path),
                                    resumed: progress.resumed, keptExport: kept)
    }

    /// Stops the Mac's copy if it somehow runs, keeps its export, deletes it and imports the cloud's under the same
    /// id. If the import fails, the Mac's copy is imported back.
    private func replace(sessionId: String, with cloud: Data, folder: String) async throws -> URL? {
        if (try? await engine.isRunning(sessionID: sessionId)) == true {
            _ = try? await engine.interrupt(sessionID: sessionId)
            for _ in 0..<40 {
                if (try? await engine.isRunning(sessionID: sessionId)) != true { break }
                try await Task.sleep(nanoseconds: 250_000_000)
            }
        }
        let mine: Data?
        do {
            mine = try await engine.exportSession(sessionID: sessionId)
        } catch SeyaliError.http(404, _, _) {
            mine = nil
        }
        let kept = mine.flatMap { store.keepExport($0, sessionId: sessionId) }
        try await engine.deleteSession(sessionID: sessionId)
        do {
            try await engine.importSession(cloud, directory: folder)
        } catch {
            if let mine = mine { try? await engine.importSession(mine, directory: folder) }
            throw HandoffFailure.engine("The cloud's conversation could not be loaded: \(error.localizedDescription). This Mac's copy was kept.")
        }
        return kept
    }
}
