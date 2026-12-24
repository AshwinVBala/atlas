import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// A path both the Mac and the cloud changed. The Mac's version stays; the cloud's is saved at `cloudCopy` (relative
/// to the folder), or nowhere when the cloud deleted the file or the path could not be written safely.
public struct HandoffConflict: Codable, Hashable, Sendable {
    public var path: String
    public var cloudCopy: String?

    public init(path: String, cloudCopy: String?) {
        self.path = path
        self.cloudCopy = cloudCopy
    }
}

public struct HandoffApplyResult: Hashable, Sendable {
    /// Paths the cloud's change was applied to.
    public var applied: [String] = []
    /// Paths that already had the cloud's version.
    public var unchanged: [String] = []
    public var conflicts: [HandoffConflict] = []
    /// Journal files both sides wrote to, merged entry by entry instead of saved as a cloud copy.
    public var merged: [String] = []

    public init() {}
}

/// Applies a return package's file changes to the folder, three ways per path against the checkpoint the cloud started
/// from: a path the Mac left as it was takes the cloud's change; a path the Mac changed too keeps the Mac's version and
/// gets the cloud's next to it as `name.cloud.ext`, except a journal file, whose entries from both sides are merged; a
/// delete happens only when the Mac's file still matches the checkpoint. Every write goes to a temporary file in the
/// same folder and is renamed over the path, and nothing is written outside the folder or through a symbolic link.
/// Running it again after a failure skips what was applied.
public struct HandoffApplier: Sendable {
    public let folder: URL

    public init(folder: URL) {
        self.folder = folder.standardizedFileURL
    }

    /// `blob` returns the verified bytes of a written file's sha256.
    public func apply(_ changes: [HandoffChange], blob: (String) throws -> Data) throws -> HandoffApplyResult {
        for change in changes { try validate(change) }
        var result = HandoffApplyResult()
        for change in changes {
            try apply(change, blob: blob, into: &result)
        }
        return result
    }

    // MARK: One change

    private enum Local: Equatable {
        case missing
        case file(sha256: String, mode: Int)
        case symlink(target: String)
        case other
    }

    private func validate(_ change: HandoffChange) throws {
        guard HandoffFileSet.isSafeRelativePath(change.path) else {
            throw HandoffFailure.unsafePath("The cloud named a path outside this folder (\(change.path)). Nothing was changed for it.")
        }
        guard change.action == .write else { return }
        switch change.kind {
        case .file?:
            guard let sha = change.sha256, sha.count == 64 else { throw HandoffFailure.corrupt("The cloud's change to \(change.path) has no content.") }
        case .symlink?:
            guard let target = change.target, HandoffApplier.isSafeLink(path: change.path, target: target) else {
                throw HandoffFailure.unsafePath("The cloud's link \(change.path) points outside this folder.")
            }
        case nil:
            throw HandoffFailure.corrupt("The cloud's change to \(change.path) has no kind.")
        }
    }

    private func apply(_ change: HandoffChange, blob: (String) throws -> Data, into result: inout HandoffApplyResult) throws {
        guard try parentIsSafe(change.path, create: false) else {
            result.conflicts.append(HandoffConflict(path: change.path, cloudCopy: nil))
            return
        }
        let local = try state(change.path)
        let base = baseState(change.base)
        if change.action == .delete {
            if local == .missing {
                result.unchanged.append(change.path)
            } else if sameContent(local, base) {
                try remove(change.path)
                result.applied.append(change.path)
            } else {
                result.conflicts.append(HandoffConflict(path: change.path, cloudCopy: nil))
            }
            return
        }
        let mode = (change.mode ?? 0o644) & 0o777
        if case .file(let sha, let localMode) = local, change.kind == .file, sha == change.sha256 {
            if localMode != mode && sameContent(local, base) { try setMode(change.path, mode) }
            result.unchanged.append(change.path)
            return
        }
        if case .symlink(let target) = local, change.kind == .symlink, target == change.target {
            result.unchanged.append(change.path)
            return
        }
        if sameContent(local, base) {
            _ = try parentIsSafe(change.path, create: true)
            try write(change, to: change.path, mode: mode, blob: blob)
            result.applied.append(change.path)
            return
        }
        if AgentJournalFile.isJournal(change.path), change.kind == .file, case .file = local,
           let merged = AgentJournalFile.merge(primary: try Data(contentsOf: url(change.path)), other: try blob(change.sha256 ?? "")) {
            try write(change, to: change.path, mode: mode, blob: { _ in merged })
            result.merged.append(change.path)
            return
        }
        let copy = try saveCloudCopy(change, mode: mode, blob: blob)
        result.conflicts.append(HandoffConflict(path: change.path, cloudCopy: copy))
    }

    private func baseState(_ base: HandoffChange.Base?) -> Local {
        guard let base = base else { return .missing }
        switch base.kind {
        case .file: return .file(sha256: base.sha256 ?? "", mode: -1)
        case .symlink: return .symlink(target: base.target ?? "")
        }
    }

    /// Same kind and content; permission bits are not compared.
    private func sameContent(_ local: Local, _ base: Local) -> Bool {
        switch (local, base) {
        case (.missing, .missing): return true
        case (.file(let left, _), .file(let right, _)): return left == right
        case (.symlink(let left), .symlink(let right)): return left == right
        default: return false
        }
    }

    /// Saves the cloud's version as `name.cloud.ext`, or `name.cloud-2.ext` and so on when the name is taken by
    /// something else. A copy already holding the cloud's version (from an earlier try) is used again.
    private func saveCloudCopy(_ change: HandoffChange, mode: Int, blob: (String) throws -> Data) throws -> String? {
        for number in 1...1000 {
            let name = HandoffApplier.cloudName(change.path, number: number)
            guard HandoffFileSet.isSafeRelativePath(name), try parentIsSafe(name, create: true) else { return nil }
            let existing = try state(name)
            switch existing {
            case .missing:
                try write(change, to: name, mode: mode, blob: blob)
                return name
            case .file(let sha, _) where change.kind == .file && sha == change.sha256:
                return name
            case .symlink(let target) where change.kind == .symlink && target == change.target:
                return name
            default:
                continue
            }
        }
        return nil
    }

    /// `src/app.ts` becomes `src/app.cloud.ts`, `Makefile` becomes `Makefile.cloud`, `.env` becomes `.env.cloud`;
    /// from the second on, `app.cloud-2.ts`.
    public static func cloudName(_ path: String, number: Int = 1) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let name = parts.last ?? path
        let marker = number <= 1 ? "cloud" : "cloud-\(number)"
        let renamed: String
        if let dot = name.lastIndex(of: "."), dot != name.startIndex {
            renamed = "\(name[..<dot]).\(marker)\(name[dot...])"
        } else {
            renamed = "\(name).\(marker)"
        }
        return (parts.dropLast() + [renamed]).joined(separator: "/")
    }

    /// A relative link target that stays inside the folder from the link's own place.
    public static func isSafeLink(path: String, target: String) -> Bool {
        guard !target.isEmpty, !target.hasPrefix("/"), !target.contains("\0") else { return false }
        var stack = path.split(separator: "/").dropLast().map(String.init)
        for segment in target.split(separator: "/") {
            if segment == "." { continue }
            if segment == ".." {
                if stack.isEmpty { return false }
                stack.removeLast()
            } else {
                stack.append(String(segment))
            }
        }
        return true
    }

    // MARK: The file system

    private func url(_ path: String) -> URL {
        folder.appendingPathComponent(path)
    }

    private func state(_ path: String) throws -> Local {
        var info = stat()
        guard lstat(url(path).path, &info) == 0 else {
            if errno == ENOENT || errno == ENOTDIR { return .missing }
            throw HandoffFailure.io("\(path) could not be read: \(String(cString: strerror(errno)))")
        }
        switch info.st_mode & S_IFMT {
        case S_IFREG:
            return .file(sha256: try HandoffSHA256.file(url(path)).sha256, mode: Int(info.st_mode & 0o777))
        case S_IFLNK:
            return .symlink(target: (try? FileManager.default.destinationOfSymbolicLink(atPath: url(path).path)) ?? "")
        default:
            return .other
        }
    }

    /// True when every folder above `path` inside the folder is a real folder (not a link, not a file). With
    /// `create`, missing folders are made.
    private func parentIsSafe(_ path: String, create: Bool) throws -> Bool {
        let parents = path.split(separator: "/").dropLast()
        var current = folder
        for segment in parents {
            current = current.appendingPathComponent(String(segment), isDirectory: true)
            var info = stat()
            if lstat(current.path, &info) != 0 {
                guard errno == ENOENT else { return false }
                guard create else { return true }
                guard mkdir(current.path, 0o755) == 0 || errno == EEXIST else {
                    throw HandoffFailure.io("The folder \(segment) could not be made: \(String(cString: strerror(errno)))")
                }
                continue
            }
            if info.st_mode & S_IFMT != S_IFDIR { return false }
        }
        return true
    }

    private func write(_ change: HandoffChange, to path: String, mode: Int, blob: (String) throws -> Data) throws {
        let destination = url(path)
        let temporary = destination.deletingLastPathComponent()
            .appendingPathComponent(".\(destination.lastPathComponent).seyali-\(UUID().uuidString.prefix(8)).tmp")
        if change.kind == .symlink {
            guard symlink(change.target ?? "", temporary.path) == 0 else {
                throw HandoffFailure.io("\(path) could not be written: \(String(cString: strerror(errno)))")
            }
        } else {
            let data = try blob(change.sha256 ?? "")
            let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            guard descriptor >= 0 else { throw HandoffFailure.io("\(path) could not be written: \(String(cString: strerror(errno)))") }
            let written = data.withUnsafeBytes { buffer -> Bool in
                var offset = 0
                while offset < buffer.count {
                    let count = posixWrite(descriptor, buffer.baseAddress?.advanced(by: offset), buffer.count - offset)
                    if count <= 0 { return false }
                    offset += count
                }
                return true
            }
            let synced = fsync(descriptor) == 0
            let moded = fchmod(descriptor, mode_t(mode)) == 0
            close(descriptor)
            guard written, synced, moded else {
                unlink(temporary.path)
                throw HandoffFailure.io("\(path) could not be written.")
            }
        }
        guard rename(temporary.path, destination.path) == 0 else {
            let reason = String(cString: strerror(errno))
            unlink(temporary.path)
            throw HandoffFailure.io("\(path) could not be replaced: \(reason)")
        }
    }

    private func remove(_ path: String) throws {
        guard unlink(url(path).path) == 0 || errno == ENOENT else {
            throw HandoffFailure.io("\(path) could not be deleted: \(String(cString: strerror(errno)))")
        }
    }

    private func setMode(_ path: String, _ mode: Int) throws {
        guard chmod(url(path).path, mode_t(mode)) == 0 else {
            throw HandoffFailure.io("\(path) could not be changed: \(String(cString: strerror(errno)))")
        }
    }
}

private func posixWrite(_ descriptor: Int32, _ pointer: UnsafeRawPointer?, _ count: Int) -> Int {
    #if canImport(Glibc)
    return Glibc.write(descriptor, pointer, count)
    #else
    return Darwin.write(descriptor, pointer, count)
    #endif
}
