import Foundation

/// What the Mac keeps for cloud handoff in `~/Library/Application Support/Seyali Agent/handoff/<account>` (folder
/// 0700, files 0600): file hashes per folder so unchanged files are not read again, each session's newest committed
/// manifest for delta checkpoints, the Mac's own session exports before a return replaces them (7 days), and how far
/// each return got so "Try again" resumes where it stopped. `root` nil keeps everything in memory.
public final class HandoffStore: @unchecked Sendable {
    public static let exportRetention: TimeInterval = 7 * 24 * 60 * 60

    /// A file's hash, valid while its size, modification time, inode and mode are unchanged.
    public struct CachedHash: Codable, Hashable, Sendable {
        public var size: Int64
        public var modified: Int64
        public var inode: UInt64
        public var mode: Int
        public var sha256: String
    }

    /// The newest checkpoint the console committed for a session: the base of the next delta.
    public struct Committed: Codable, Hashable, Sendable {
        public var handoffId: String
        public var checkpointId: String
        public var sessionSha256: String
        public var stepAt: Int64
        public var committedAt: Int64
        /// Files plus the session export.
        public var bytes: Int64
        public var git: Bool
        public var ignores: [String]
        public var entries: [HandoffEntry]
    }

    /// How far a return got. Each step is done once; a retry skips the ones already done.
    public struct ReturnProgress: Codable, Hashable, Sendable {
        public var filesApplied = false
        public var conflicts: [HandoffConflict] = []
        public var changed = 0
        public var sessionReplaced = false
        public var resumed = false

        public init() {}
    }

    private let root: URL?
    private let lock = NSLock()
    private var hashes: [String: [String: CachedHash]] = [:]
    private var committed: [String: Committed] = [:]
    private var progress: [String: ReturnProgress] = [:]
    private var exports: [String: Data] = [:]

    public init(root: URL?) {
        self.root = root
    }

    // MARK: Hashes

    public func hashes(folder: String) -> [String: CachedHash] {
        lock.lock()
        defer { lock.unlock() }
        if let cached = hashes[folder] { return cached }
        let loaded = read([String: CachedHash].self, at: url("hashes", key(folder))) ?? [:]
        hashes[folder] = loaded
        return loaded
    }

    public func saveHashes(_ table: [String: CachedHash], folder: String) {
        lock.lock()
        hashes[folder] = table
        lock.unlock()
        write(table, to: url("hashes", key(folder)))
    }

    // MARK: Committed checkpoints

    public func committed(workspaceId: String, sessionId: String) -> Committed? {
        let name = key(workspaceId + "\n" + sessionId)
        lock.lock()
        defer { lock.unlock() }
        if let cached = committed[name] { return cached }
        let loaded = read(Committed.self, at: url("checkpoints", name))
        committed[name] = loaded
        return loaded
    }

    public func setCommitted(_ value: Committed?, workspaceId: String, sessionId: String) {
        let name = key(workspaceId + "\n" + sessionId)
        lock.lock()
        committed[name] = value
        lock.unlock()
        if let value = value {
            write(value, to: url("checkpoints", name))
        } else if let file = url("checkpoints", name) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    // MARK: Returns

    public func progress(handoffId: String) -> ReturnProgress {
        lock.lock()
        defer { lock.unlock() }
        if let cached = progress[handoffId] { return cached }
        let loaded = read(ReturnProgress.self, at: url("returns", key(handoffId))) ?? ReturnProgress()
        progress[handoffId] = loaded
        return loaded
    }

    public func setProgress(_ value: ReturnProgress?, handoffId: String) {
        lock.lock()
        progress[handoffId] = value
        lock.unlock()
        if let value = value {
            write(value, to: url("returns", key(handoffId)))
        } else if let file = url("returns", key(handoffId)) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    // MARK: The Mac's own exports

    /// Keeps the Mac's copy of a session before a return replaces it, and deletes copies older than 7 days.
    @discardableResult
    public func keepExport(_ data: Data, sessionId: String, now: Date = Date()) -> URL? {
        let name = "\(sessionId.filter { $0.isLetter || $0.isNumber || $0 == "_" })-\(Int64(now.timeIntervalSince1970 * 1000)).json"
        guard let directory = root?.appendingPathComponent("exports", isDirectory: true) else {
            lock.lock()
            exports[name] = data
            lock.unlock()
            return nil
        }
        let file = directory.appendingPathComponent(name)
        try? RunnerPrivateFile.write(data, to: file)
        pruneExports(now: now)
        return file
    }

    /// Copies kept in memory (tests).
    public var keptExports: [String: Data] {
        lock.lock()
        defer { lock.unlock() }
        return exports
    }

    public func pruneExports(now: Date = Date()) {
        guard let directory = root?.appendingPathComponent("exports", isDirectory: true),
              let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names {
            let file = directory.appendingPathComponent(name)
            let modified = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
            if let modified = modified, now.timeIntervalSince(modified) > HandoffStore.exportRetention {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }

    // MARK: Files

    private func key(_ text: String) -> String {
        String(RunnerSHA256.hex(Data(text.utf8)).prefix(32))
    }

    private func url(_ folder: String, _ name: String) -> URL? {
        root?.appendingPathComponent(folder, isDirectory: true).appendingPathComponent(name + ".json")
    }

    private func read<T: Decodable>(_ type: T.Type, at url: URL?) -> T? {
        guard let url = url, let data = try? RunnerPrivateFile.read(url, maxBytes: 256 * 1024 * 1024) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private func write<T: Encodable>(_ value: T, to url: URL?) {
        guard let url = url, let data = try? JSONEncoder().encode(value) else { return }
        try? RunnerPrivateFile.write(data, to: url)
    }
}
