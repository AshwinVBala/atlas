import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// One file or symbolic link of a folder, as the file system reports it (no content read yet).
public struct HandoffScannedFile: Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case file
        case symlink(target: String)
    }

    public var path: String
    public var kind: Kind
    public var size: Int64
    /// `st_mode & 0o7777`.
    public var mode: Int
    /// Modification time in nanoseconds, with the inode: a file whose both are unchanged is not hashed again.
    public var modified: Int64
    public var inode: UInt64
}

/// Which files of a folder a checkpoint holds, and how they were chosen.
public struct HandoffScan: Sendable {
    public var git: Bool
    /// `.git/info/exclude` and the global excludes file for a git folder; empty otherwise.
    public var ignores: [String]
    public var files: [HandoffScannedFile]
}

/// The doc's file-set rules: git folders list what `git ls-files -co --exclude-standard` lists, other folders skip
/// the default ignore list. Never `.git`, never anything but regular files and symbolic links, links never followed.
public enum HandoffFileSet {
    public static let defaultIgnores = ["node_modules/", ".build/", "DerivedData/", "dist/", "build/", ".venv/", "__pycache__/", ".DS_Store"]

    /// Folders a checkpoint holds even when git ignores them: the agent's journal stays out of git by default
    /// (`.git/info/exclude`), yet entries written in the cloud must come back. Their ignore lines are not sent either,
    /// so the cloud's walk on return finds new journal files too.
    public static let alwaysIncluded = [AgentJournalFile.directory]

    /// Lists the folder's files. `git` nil (or a folder outside any git work tree) walks the folder with
    /// `defaultIgnores`. Paths the console would refuse stop the scan with a sentence naming them.
    public static func scan(folder: URL, defaultIgnores: [String] = HandoffFileSet.defaultIgnores, git: HandoffGit? = HandoffGit.find()) throws -> HandoffScan {
        let root = folder.standardizedFileURL
        if let git = git, HandoffGit.isInsideRepository(root), let listed = try? git.listFiles(in: root) {
            var files: [HandoffScannedFile] = []
            for path in listed where !hasGitSegment(path) {
                if let file = try entry(root: root, path: path) { files.append(file) }
            }
            try addAlwaysIncluded(root: root, into: &files)
            try requireSafe(files)
            let ignores = git.ignorePatterns(in: root).filter { !AgentJournalFile.coversJournal($0) }
            return HandoffScan(git: true, ignores: ignores, files: files.sorted { $0.path < $1.path })
        }
        let rules = defaultIgnores.compactMap(HandoffIgnoreRule.init)
        var files: [HandoffScannedFile] = []
        try walk(root: root, relative: "", rules: rules, into: &files)
        try requireSafe(files)
        return HandoffScan(git: false, ignores: [], files: files.sorted { $0.path < $1.path })
    }

    /// The console's path rules: relative, `/`-separated, no `.` or `..`, no backslash or NUL, segments at most 255
    /// bytes, the whole path at most 4096 characters.
    public static func isSafeRelativePath(_ path: String) -> Bool {
        guard !path.isEmpty, path.count <= 4096, !path.hasPrefix("/"), !path.contains("\\"), !path.contains("\0") else { return false }
        for segment in path.split(separator: "/", omittingEmptySubsequences: false) {
            if segment.isEmpty || segment == "." || segment == ".." || segment.utf8.count > 255 { return false }
        }
        return true
    }

    /// Throws the console's own limits as a sentence before anything is sent.
    public static func checkLimits(_ files: [HandoffScannedFile], sessionBytes: Int64, limits: HandoffLimits) throws {
        if files.count > limits.maxFiles {
            throw HandoffFailure.tooLarge("This folder has \(files.count) files to save; the most a checkpoint holds is \(limits.maxFiles). Ignore folders you don't need in .gitignore.")
        }
        let big = files.filter { $0.kind == .file && $0.size > limits.maxFileBytes }
        if !big.isEmpty {
            let names = big.prefix(5).map(\.path).joined(separator: ", ")
            let subject = big.count == 1 ? "A file is" : "\(big.count) files are"
            throw HandoffFailure.tooLarge("\(subject) over the \(formatBytes(limits.maxFileBytes)) limit for one file: \(names). Ignore them in .gitignore or move them out of the folder.")
        }
        if sessionBytes > limits.maxSessionBytes {
            throw HandoffFailure.tooLarge("This conversation is \(formatBytes(sessionBytes)); the most that can move to the cloud is \(formatBytes(limits.maxSessionBytes)).")
        }
        let total = files.reduce(sessionBytes) { $0 + $1.size }
        if total > limits.maxFolderBytes {
            throw HandoffFailure.tooLarge("This folder has \(formatBytes(total)) to save; the limit is \(formatBytes(limits.maxFolderBytes)). Ignore large folders in .gitignore, or move big files out of the folder.")
        }
    }

    public static func formatBytes(_ value: Int64) -> String {
        let kb = 1024.0, mb = kb * 1024, gb = mb * 1024
        let number = Double(value)
        if number >= gb { return String(format: "%.1f GB", number / gb) }
        if number >= mb { return String(format: "%.1f MB", number / mb) }
        if number >= kb { return String(format: "%.1f KB", number / kb) }
        return "\(value) bytes"
    }

    // MARK: Walking

    /// Adds the files of `alwaysIncluded` folders that git left out, without following links.
    private static func addAlwaysIncluded(root: URL, into files: inout [HandoffScannedFile]) throws {
        var listed = Set(files.map(\.path))
        for folder in alwaysIncluded {
            var info = stat()
            guard lstat(root.appendingPathComponent(folder).path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { continue }
            // Every folder above it must be a real folder, so a link can't pull in files from elsewhere.
            var parent = root
            var safe = true
            for segment in folder.split(separator: "/").dropLast() {
                parent = parent.appendingPathComponent(String(segment), isDirectory: true)
                var above = stat()
                if lstat(parent.path, &above) != 0 || above.st_mode & S_IFMT != S_IFDIR { safe = false }
            }
            guard safe else { continue }
            var found: [HandoffScannedFile] = []
            try walk(root: root, relative: folder, rules: [], into: &found)
            for file in found where listed.insert(file.path).inserted { files.append(file) }
        }
    }

    private static func hasGitSegment(_ path: String) -> Bool {
        path.split(separator: "/").contains(".git")
    }

    private static func requireSafe(_ files: [HandoffScannedFile]) throws {
        let unsafe = files.filter { !isSafeRelativePath($0.path) }
        guard !unsafe.isEmpty else { return }
        let names = unsafe.prefix(3).map(\.path).joined(separator: ", ")
        throw HandoffFailure.unsafePath("These names can't be saved for the cloud: \(names). Rename them (no backslashes, names up to 255 bytes).")
    }

    private static func walk(root: URL, relative: String, rules: [HandoffIgnoreRule], into files: inout [HandoffScannedFile]) throws {
        let directory = relative.isEmpty ? root : root.appendingPathComponent(relative, isDirectory: true)
        let names: [String]
        do {
            names = try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
        } catch {
            throw HandoffFailure.io("\(relative.isEmpty ? root.lastPathComponent : relative) could not be read: \(error.localizedDescription)")
        }
        for name in names where name != ".git" {
            let path = relative.isEmpty ? name : relative + "/" + name
            var info = stat()
            guard lstat(root.appendingPathComponent(path).path, &info) == 0 else { continue }
            let type = info.st_mode & S_IFMT
            if type == S_IFDIR {
                if rules.contains(where: { $0.matches(path: path, name: name, directory: true) }) { continue }
                try walk(root: root, relative: path, rules: rules, into: &files)
            } else if type == S_IFREG || type == S_IFLNK {
                if rules.contains(where: { $0.matches(path: path, name: name, directory: false) }) { continue }
                if let file = try entry(root: root, path: path) { files.append(file) }
            }
        }
    }

    /// The file or link at `path`, or nil when it is gone or something else (a folder, a socket, a device).
    static func entry(root: URL, path: String) throws -> HandoffScannedFile? {
        let full = root.appendingPathComponent(path).path
        var info = stat()
        guard lstat(full, &info) == 0 else { return nil }
        let type = info.st_mode & S_IFMT
        let mode = Int(info.st_mode & 0o7777)
        #if canImport(Darwin)
        let modified = Int64(info.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(info.st_mtimespec.tv_nsec)
        #else
        let modified = Int64(info.st_mtim.tv_sec) * 1_000_000_000 + Int64(info.st_mtim.tv_nsec)
        #endif
        if type == S_IFREG {
            return HandoffScannedFile(path: path, kind: .file, size: Int64(info.st_size), mode: mode, modified: modified, inode: UInt64(info.st_ino))
        }
        if type == S_IFLNK {
            guard let target = try? FileManager.default.destinationOfSymbolicLink(atPath: full), !target.isEmpty else { return nil }
            return HandoffScannedFile(path: path, kind: .symlink(target: target), size: 0, mode: mode, modified: modified, inode: UInt64(info.st_ino))
        }
        return nil
    }
}

/// One ignore pattern with gitignore meaning, as far as the default list needs: a trailing `/` matches folders only,
/// a pattern without `/` matches a name at any depth, `*` and `?` are wildcards.
struct HandoffIgnoreRule {
    let pattern: String
    let directoryOnly: Bool
    let anchored: Bool

    init?(_ raw: String) {
        var text = raw.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty, !text.hasPrefix("#"), !text.hasPrefix("!") else { return nil }
        directoryOnly = text.hasSuffix("/")
        while text.hasSuffix("/") { text.removeLast() }
        anchored = text.contains("/")
        while text.hasPrefix("/") { text.removeFirst() }
        guard !text.isEmpty else { return nil }
        pattern = text
    }

    func matches(path: String, name: String, directory: Bool) -> Bool {
        if directoryOnly && !directory { return false }
        return fnmatch(pattern, anchored ? path : name, anchored ? FNM_PATHNAME : 0) == 0
    }
}

/// The `git` command, run as a subprocess in the folder.
public struct HandoffGit: Sendable {
    public let executable: URL

    public init(executable: URL) {
        self.executable = executable
    }

    /// A git that runs without asking to install anything: Homebrew's, the Command Line Tools' or Xcode's on a Mac
    /// (`/usr/bin/git` there is a stub that offers an install when they are missing), the system's elsewhere.
    public static func find() -> HandoffGit? {
        #if os(macOS)
        let developer = ["/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git"]
        var candidates = ["/opt/homebrew/bin/git", "/usr/local/bin/git"] + developer
        if developer.contains(where: { FileManager.default.isExecutableFile(atPath: $0) }) { candidates.append("/usr/bin/git") }
        #else
        let candidates = ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"]
        #endif
        guard let path = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else { return nil }
        return HandoffGit(executable: URL(fileURLWithPath: path))
    }

    /// True when the folder or a folder above it has a `.git`.
    public static func isInsideRepository(_ folder: URL) -> Bool {
        var url = folder.standardizedFileURL
        while true {
            if FileManager.default.fileExists(atPath: url.appendingPathComponent(".git").path) { return true }
            let parent = url.deletingLastPathComponent()
            if parent.path == url.path || url.path == "/" { return false }
            url = parent
        }
    }

    /// Tracked files and untracked files git does not ignore, relative to the folder.
    func listFiles(in folder: URL) throws -> [String] {
        let output = try run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], in: folder)
        var seen = Set<String>()
        return output.split(separator: 0).compactMap { bytes in
            let path = String(decoding: bytes, as: UTF8.self)
            guard !path.isEmpty, !path.hasSuffix("/"), seen.insert(path).inserted else { return nil }
            return path
        }
    }

    /// The patterns of `.git/info/exclude` and of the global excludes file, for the cloud's walk on return.
    func ignorePatterns(in folder: URL) -> [String] {
        var files: [URL] = []
        if let raw = try? run(["rev-parse", "--git-path", "info/exclude"], in: folder), let text = String(data: raw, encoding: .utf8) {
            let path = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !path.isEmpty { files.append(path.hasPrefix("/") ? URL(fileURLWithPath: path) : folder.appendingPathComponent(path)) }
        }
        let configured = (try? run(["config", "--path", "--get", "core.excludesFile"], in: folder))
            .flatMap { String(data: $0, encoding: .utf8) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !configured.isEmpty {
            files.append(URL(fileURLWithPath: configured))
        } else {
            let environment = ProcessInfo.processInfo.environment
            let config = environment["XDG_CONFIG_HOME"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".config")
            files.append(config.appendingPathComponent("git/ignore"))
        }
        var patterns: [String] = []
        for file in files {
            guard let data = try? Data(contentsOf: file), data.count < 1_000_000 else { continue }
            for line in String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline) {
                let pattern = String(line).trimmingCharacters(in: .whitespaces)
                if pattern.isEmpty || pattern.hasPrefix("#") || pattern.count > 1000 || patterns.contains(pattern) { continue }
                patterns.append(pattern)
            }
        }
        return Array(patterns.prefix(1000))
    }

    func run(_ arguments: [String], in folder: URL) throws -> Data {
        #if os(iOS)
        throw HandoffFailure.io("git can't run on this device.")
        #else
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.currentDirectoryURL = folder
        var environment = ProcessInfo.processInfo.environment
        environment["GIT_OPTIONAL_LOCKS"] = "0"
        environment["GIT_TERMINAL_PROMPT"] = "0"
        process.environment = environment
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            throw HandoffFailure.io("git \(arguments.first ?? "") failed with status \(process.terminationStatus).")
        }
        return data
        #endif
    }
}
