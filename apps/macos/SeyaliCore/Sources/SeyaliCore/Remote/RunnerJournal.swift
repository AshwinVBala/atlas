import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// The console keeps commands and requests in memory only, so this Mac is the durable side: every claimed command and
// request is written here before anything happens to a session, and every result before it is acknowledged. After a
// crash the runner resends unacknowledged results and never repeats a native effect that may have happened.
// The journal holds prompts and transcript pages, so it lives in a private folder (0700, file 0600) under
// Application Support, one per console, organization, member and runner id. It never holds a credential.

/// The turn a prompt started: its user message, how many messages the session had just before, and whether the turn
/// was seen running. Until it was seen running, or two new messages appeared, an idle session still shows the
/// previous answer, so the runner keeps reporting `running`.
public struct RunnerTurn: Codable, Hashable, Sendable {
    public var messageId: String
    public var baselineMessageCount: Int?
    public var seenActive: Bool
}

public struct RunnerCommandEntry: Codable, Hashable, Sendable {
    public enum Phase: String, Codable, Sendable {
        /// Journaled, no session yet.
        case prepared
        /// The session exists; the first prompt may not have been sent.
        case created
        case delivered
        case failed
    }

    public var command: RunnerCommand
    /// Whether creation could be replayed safely when this command was accepted (pinned, never reinterpreted).
    public var creationReplayable: Bool
    /// Whether a send could be replayed safely under its message id when this command was accepted.
    public var sendReplayable: Bool
    /// The session id an idempotent creation uses (`ses_` and the command id's letters and digits).
    public var intendedSessionId: String
    public var lastObservedAt: Int64?
    public var phase: Phase
    public var receipt: RunnerReceipt?
    /// The first prompt's stable message id, or nil for an attach or an empty session.
    public var promptMessageId: String?
    public var turn: RunnerTurn?
    /// The last message this Mac sent for the session, for an unguarded stop.
    public var lastMessageId: String?
    public var completion: RunnerCompletion?
    public var completionAcknowledged: Bool
    /// A report saved but not accepted yet.
    public var progress: RunnerProgress?
    public var reportedProgress: RunnerProgress?
    /// `command_not_found` or `command_session_retired`: the console no longer takes reports for it.
    public var retirement: String?
}

public struct RunnerRequestEntry: Codable, Hashable, Sendable {
    public var request: RunnerRequest
    public var sendReplayable: Bool
    /// A send's stable message id, a stop's pinned turn, or an answer's marker that its reply was dispatched.
    public var messageId: String?
    public var turn: RunnerTurn?
    public var completion: RunnerRequestCompletion?
    public var completionAcknowledged: Bool
}

public struct RunnerJournal: Codable, Hashable, Sendable {
    public var version: Int
    public var commands: [RunnerCommandEntry]
    public var requests: [RunnerRequestEntry]

    public init(commands: [RunnerCommandEntry] = [], requests: [RunnerRequestEntry] = []) {
        version = 1
        self.commands = commands
        self.requests = requests
    }

    public static let maxCommands = 256
    public static let maxRequests = 256
}

/// Loads and atomically replaces the journal. A journal that cannot be read is never replaced by an empty one: that
/// would forget which prompts were already sent.
public protocol RunnerJournalStore: Sendable {
    func load() throws -> RunnerJournal
    func save(_ journal: RunnerJournal) throws
}

public enum RunnerJournalError: Error, Equatable, LocalizedError {
    case unreadable(String)

    public var errorDescription: String? {
        switch self {
        case .unreadable(let detail): return "The remote session journal could not be read: \(detail)"
        }
    }
}

/// `journal.json` in a private folder. Writes go to a temporary file that replaces the journal in one rename.
public final class RunnerFileJournal: RunnerJournalStore, @unchecked Sendable {
    public let directory: URL
    private let lock = NSLock()
    static let maxBytes = 64 * 1024 * 1024

    public init(directory: URL) {
        self.directory = directory
    }

    public var fileURL: URL { directory.appendingPathComponent("journal.json") }

    public func load() throws -> RunnerJournal {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try RunnerPrivateFile.read(fileURL, maxBytes: RunnerFileJournal.maxBytes) else { return RunnerJournal() }
        do {
            let journal = try JSONDecoder().decode(RunnerJournal.self, from: data)
            guard journal.version == 1 else { throw RunnerJournalError.unreadable("version \(journal.version)") }
            return journal
        } catch let error as RunnerJournalError {
            throw error
        } catch {
            throw RunnerJournalError.unreadable("\(error)")
        }
    }

    public func save(_ journal: RunnerJournal) throws {
        lock.lock()
        defer { lock.unlock() }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try RunnerPrivateFile.write(try encoder.encode(journal), to: fileURL)
    }
}

/// A journal in memory, for tests and previews.
public final class RunnerMemoryJournal: RunnerJournalStore, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: RunnerJournal
    /// Set to make the next saves fail, as a full disk would.
    public var failSaves = false

    public init(_ journal: RunnerJournal = RunnerJournal()) {
        stored = journal
    }

    public var journal: RunnerJournal {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }

    public func load() throws -> RunnerJournal { journal }

    public func save(_ journal: RunnerJournal) throws {
        lock.lock()
        defer { lock.unlock() }
        if failSaves { throw RunnerJournalError.unreadable("save refused") }
        stored = journal
    }
}

/// Small private files: a folder only the person can open, files only they can read, no symbolic links followed.
enum RunnerPrivateFile {
    static func read(_ url: URL, maxBytes: Int) throws -> Data? {
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW)
        if descriptor < 0 {
            if errno == ENOENT { return nil }
            throw RunnerJournalError.unreadable(String(cString: strerror(errno)))
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            throw RunnerJournalError.unreadable("not a plain file")
        }
        guard Int(info.st_size) <= maxBytes else { throw RunnerJournalError.unreadable("too large") }
        return handle.readDataToEndOfFile()
    }

    static func write(_ data: Data, to url: URL) throws {
        let directory = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        let temporary = directory.appendingPathComponent(".\(url.lastPathComponent)-\(UUID().uuidString).tmp")
        guard FileManager.default.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw RunnerJournalError.unreadable("cannot write \(temporary.lastPathComponent)")
        }
        do {
            let handle = try FileHandle(forWritingTo: temporary)
            handle.write(data)
            _ = fsync(handle.fileDescriptor)
            handle.closeFile()
            guard rename(temporary.path, url.path) == 0 else { throw RunnerJournalError.unreadable(String(cString: strerror(errno))) }
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }
}

/// Where one account's journal lives: a SHA-256 of the console, organization, member and runner id, so signing in to
/// another account uses another journal.
public enum RunnerPartition {
    public static func key(console: String, organizationId: String, memberId: String, runnerId: String) -> String {
        let parts = ["seyali-mac", console, organizationId, memberId, runnerId]
        let text = (try? JSONEncoder().encode(parts)).map { String(decoding: $0, as: UTF8.self) } ?? parts.joined(separator: "\n")
        return RunnerSHA256.hex(Data(text.utf8))
    }
}

/// The folders this Mac ever reported, by workspace id, so a command naming a folder that left the sidebar can still
/// find it (and add it back when it is still on disk). Kept beside the journal.
public final class RunnerFolderBook: @unchecked Sendable {
    private let url: URL?
    private let lock = NSLock()
    private var paths: [String: String]

    /// `url` nil keeps the book in memory.
    public init(url: URL?) {
        self.url = url
        if let url = url, let data = try? RunnerPrivateFile.read(url, maxBytes: 4 * 1024 * 1024),
           let saved = try? JSONDecoder().decode([String: String].self, from: data) {
            paths = saved
        } else {
            paths = [:]
        }
    }

    public func path(for workspaceId: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return paths[workspaceId]
    }

    public func remember(_ folders: [String]) {
        lock.lock()
        var changed = false
        for path in folders {
            let id = RunnerWorkspaceID.make(path)
            if paths[id] != path {
                paths[id] = path
                changed = true
            }
        }
        let snapshot = paths
        lock.unlock()
        guard changed, let url = url else { return }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        if let data = try? encoder.encode(snapshot) { try? RunnerPrivateFile.write(data, to: url) }
    }
}

/// A folder's workspace id: `ws_` and a hash of its path, so the console learns the folder's name but never its path.
public enum RunnerWorkspaceID {
    public static func make(_ path: String) -> String {
        "ws_" + RunnerSHA256.hex(Data(path.utf8)).prefix(24)
    }
}

/// SHA-256 (FIPS 180-4). Foundation has no hash on Linux, and the journal partition must be the same on every build.
enum RunnerSHA256 {
    private static let k: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]

    static func hex(_ data: Data) -> String {
        digest(data).map { String(format: "%02x", $0) }.joined()
    }

    static func digest(_ data: Data) -> [UInt8] {
        var h: [UInt32] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
        var message = [UInt8](data)
        let bitLength = UInt64(message.count) * 8
        message.append(0x80)
        while message.count % 64 != 56 { message.append(0) }
        for shift in stride(from: 56, through: 0, by: -8) { message.append(UInt8((bitLength >> UInt64(shift)) & 0xff)) }
        var w = [UInt32](repeating: 0, count: 64)
        for chunk in stride(from: 0, to: message.count, by: 64) {
            for i in 0..<16 {
                let base = chunk + i * 4
                w[i] = UInt32(message[base]) << 24 | UInt32(message[base + 1]) << 16 | UInt32(message[base + 2]) << 8 | UInt32(message[base + 3])
            }
            for i in 16..<64 {
                let s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >> 3)
                let s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >> 10)
                w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
            }
            var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
            for i in 0..<64 {
                let s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)
                let choice = (e & f) ^ (~e & g)
                let temp1 = hh &+ s1 &+ choice &+ k[i] &+ w[i]
                let s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)
                let majority = (a & b) ^ (a & c) ^ (b & c)
                let temp2 = s0 &+ majority
                hh = g
                g = f
                f = e
                e = d &+ temp1
                d = c
                c = b
                b = a
                a = temp1 &+ temp2
            }
            h[0] = h[0] &+ a
            h[1] = h[1] &+ b
            h[2] = h[2] &+ c
            h[3] = h[3] &+ d
            h[4] = h[4] &+ e
            h[5] = h[5] &+ f
            h[6] = h[6] &+ g
            h[7] = h[7] &+ hh
        }
        return h.flatMap { value in [UInt8(value >> 24), UInt8((value >> 16) & 0xff), UInt8((value >> 8) & 0xff), UInt8(value & 0xff)] }
    }

    private static func rotate(_ value: UInt32, _ amount: UInt32) -> UInt32 {
        (value >> amount) | (value << (32 - amount))
    }
}
