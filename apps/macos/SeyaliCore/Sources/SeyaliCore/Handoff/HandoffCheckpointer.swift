import Foundation

/// One session to save: its folder, where it stands, and when its newest step finished.
public struct HandoffCheckpointInput: Hashable, Sendable {
    public var workspaceId: String
    public var sessionId: String
    /// The folder's absolute path.
    public var folder: String
    public var folderName: String
    public var status: HandoffSessionStatus
    public var stepAt: Int64

    public init(workspaceId: String, sessionId: String, folder: String, folderName: String, status: HandoffSessionStatus, stepAt: Int64) {
        self.workspaceId = workspaceId
        self.sessionId = sessionId
        self.folder = folder
        self.folderName = String(folderName.prefix(120))
        self.status = status
        self.stepAt = stepAt
    }
}

public enum HandoffCheckpointOutcome: Equatable, Sendable {
    /// Committed. `uploaded` blobs of `uploadedBytes` went to the console; the rest it already had.
    case saved(HandoffStore.Committed, uploaded: Int, uploadedBytes: Int64)
    /// Neither the conversation nor a file changed since the last checkpoint: nothing was sent.
    case unchanged(HandoffStore.Committed)
}

/// Saves a checkpoint: the session export and the folder's files, as a delta against the session's newest committed
/// checkpoint when there is one. Only blobs the console lacks are uploaded, and files whose size, modification time,
/// inode and mode are unchanged are not read again.
public struct HandoffCheckpointer: Sendable {
    private let console: HandoffConsole
    private let engine: any HandoffEngine
    private let store: HandoffStore
    private let git: HandoffGit?
    private let clock: @Sendable () -> Int64

    public init(console: HandoffConsole, engine: any HandoffEngine, store: HandoffStore, git: HandoffGit? = HandoffGit.find(),
                clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.console = console
        self.engine = engine
        self.store = store
        self.git = git
        self.clock = clock
    }

    public func checkpoint(_ input: HandoffCheckpointInput, settings: HandoffSettings) async throws -> HandoffCheckpointOutcome {
        let export = try await engine.exportSession(sessionID: input.sessionId)
        guard let info = HandoffExport.info(export), info.id == input.sessionId else {
            throw HandoffFailure.engine("The engine exported another session.")
        }
        guard info.topLevel else { throw HandoffFailure.engine("Only top-level sessions can move to the cloud.") }
        let folder = URL(fileURLWithPath: input.folder, isDirectory: true)
        let scan = try HandoffFileSet.scan(folder: folder, defaultIgnores: settings.defaultIgnores, git: git)
        try HandoffFileSet.checkLimits(scan.files, sessionBytes: Int64(export.count), limits: settings.limits)
        let entries = try hashEntries(scan.files, folder: folder, key: input.folder)
        let sessionSha = HandoffSHA256.hex(export)
        let previous = store.committed(workspaceId: input.workspaceId, sessionId: input.sessionId)
        if let previous = previous, previous.sessionSha256 == sessionSha, previous.entries == entries,
           previous.git == scan.git, previous.ignores == scan.ignores {
            return .unchanged(previous)
        }
        let sources = Sources(session: export, sessionSha: sessionSha, folder: folder, entries: entries)
        let begun: HandoffBeginAnswer
        do {
            begun = try await console.begin(request(input, scan: scan, entries: entries, session: sources.sessionRef, base: previous))
        } catch let error as RunnerHTTPError where error.status == 409 && error.code == "base_mismatch" {
            begun = try await console.begin(request(input, scan: scan, entries: entries, session: sources.sessionRef, base: nil))
        }
        var uploaded = 0
        var uploadedBytes: Int64 = 0
        for hash in Set(begun.missing).sorted() {
            uploadedBytes += try await upload(hash, from: sources)
            uploaded += 1
        }
        let answer: HandoffCommitAnswer
        do {
            answer = try await console.commit(checkpointId: begun.checkpointId)
        } catch let error as RunnerHTTPError where error.status == 409 && error.code == "blobs_missing" {
            let missing = error.details?["missing"]?.arrayValue?.compactMap(\.stringValue) ?? []
            for hash in missing {
                uploadedBytes += try await upload(hash, from: sources)
                uploaded += 1
            }
            answer = try await console.commit(checkpointId: begun.checkpointId)
        }
        let committed = HandoffStore.Committed(
            handoffId: begun.handoffId, checkpointId: answer.checkpointId, sessionSha256: sessionSha, stepAt: input.stepAt,
            committedAt: answer.handoff.checkpoint?.committedAt ?? clock(), bytes: begun.bytes + Int64(export.count),
            git: scan.git, ignores: scan.ignores, entries: entries)
        store.setCommitted(committed, workspaceId: input.workspaceId, sessionId: input.sessionId)
        return .saved(committed, uploaded: uploaded, uploadedBytes: uploadedBytes)
    }

    // MARK: Manifest

    private func request(_ input: HandoffCheckpointInput, scan: HandoffScan, entries: [HandoffEntry], session: HandoffBlobRef,
                         base: HandoffStore.Committed?) -> HandoffBeginRequest {
        var files = entries
        var deleted: [String] = []
        if let base = base {
            let before = Dictionary(base.entries.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
            let now = Set(entries.map(\.path))
            files = entries.filter { before[$0.path] != $0 }
            deleted = base.entries.map(\.path).filter { !now.contains($0) }
        }
        return HandoffBeginRequest(workspaceId: input.workspaceId, sessionId: input.sessionId, folderName: input.folderName,
                                   sessionStatus: input.status, stepAt: input.stepAt, baseCheckpointId: base?.checkpointId,
                                   git: scan.git, ignores: scan.ignores, session: session, files: files, deleted: deleted)
    }

    /// The manifest entries, hashing only files that changed since the last look.
    private func hashEntries(_ files: [HandoffScannedFile], folder: URL, key: String) throws -> [HandoffEntry] {
        let cache = store.hashes(folder: key)
        var next: [String: HandoffStore.CachedHash] = [:]
        var entries: [HandoffEntry] = []
        for file in files {
            switch file.kind {
            case .symlink(let target):
                entries.append(.symlink(path: file.path, target: target))
            case .file:
                if let known = cache[file.path], known.size == file.size, known.modified == file.modified, known.inode == file.inode,
                   known.mode == file.mode {
                    next[file.path] = known
                    entries.append(.file(path: file.path, sha256: known.sha256, size: known.size, mode: file.mode))
                    continue
                }
                let hashed = try HandoffSHA256.file(folder.appendingPathComponent(file.path))
                if hashed.size == file.size {
                    next[file.path] = HandoffStore.CachedHash(size: file.size, modified: file.modified, inode: file.inode, mode: file.mode, sha256: hashed.sha256)
                }
                entries.append(.file(path: file.path, sha256: hashed.sha256, size: hashed.size, mode: file.mode))
            }
        }
        store.saveHashes(next, folder: key)
        return entries
    }

    // MARK: Uploads

    private struct Sources {
        let session: Data
        let sessionSha: String
        let folder: URL
        let byHash: [String: (path: String, size: Int64)]

        init(session: Data, sessionSha: String, folder: URL, entries: [HandoffEntry]) {
            self.session = session
            self.sessionSha = sessionSha
            self.folder = folder
            var byHash: [String: (path: String, size: Int64)] = [:]
            for entry in entries {
                if case .file(let path, let sha256, let size, _) = entry, byHash[sha256] == nil { byHash[sha256] = (path, size) }
            }
            self.byHash = byHash
        }

        var sessionRef: HandoffBlobRef { HandoffBlobRef(sha256: sessionSha, size: Int64(session.count)) }
    }

    /// Uploads one missing blob and returns its size. A file that no longer has the content it was listed with stops
    /// the checkpoint; the next step saves a new one.
    private func upload(_ hash: String, from sources: Sources) async throws -> Int64 {
        if hash == sources.sessionSha {
            try await console.upload(sha256: hash, data: sources.session)
            return Int64(sources.session.count)
        }
        guard let source = sources.byHash[hash] else {
            throw HandoffFailure.changed("The console asked for content this checkpoint does not have.")
        }
        let file = sources.folder.appendingPathComponent(source.path)
        do {
            if source.size > HandoffConsole.streamThreshold {
                guard try HandoffSHA256.file(file).sha256 == hash else { throw HandoffFailure.changed("\(source.path) changed while it was being saved.") }
                try await console.upload(sha256: hash, file: file, size: source.size)
            } else {
                let data = try Data(contentsOf: file)
                guard HandoffSHA256.hex(data) == hash else { throw HandoffFailure.changed("\(source.path) changed while it was being saved.") }
                try await console.upload(sha256: hash, data: data)
            }
        } catch let error as RunnerHTTPError where error.code == "hash_mismatch" || error.code == "size_mismatch" {
            throw HandoffFailure.changed("\(source.path) changed while it was being saved.")
        }
        return source.size
    }
}
