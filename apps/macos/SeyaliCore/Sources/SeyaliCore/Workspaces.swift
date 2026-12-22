import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// The folders the person added to the sidebar, in the order they appear, which of them show their sessions, and
/// the one the agent works in. The list only names folders: removing one never touches its files or its sessions.
public struct WorkspaceList: Codable, Equatable, Sendable {
    /// Absolute, normalized folder paths, in sidebar order. New folders go at the end.
    public private(set) var paths: [String]
    /// Folders whose sessions show under them, in `paths` order.
    public private(set) var expanded: [String]
    /// The folder the agent works in and new sessions start in. Always one of `paths`, or nil.
    public private(set) var active: String?

    public init(paths: [String] = [], expanded: [String] = [], active: String? = nil, home: String = NSHomeDirectory()) {
        var unique: [String] = []
        for path in paths {
            let normalized = WorkspacePath.normalize(path, home: home)
            if !normalized.isEmpty && !unique.contains(normalized) { unique.append(normalized) }
        }
        let activePath = active.map { WorkspacePath.normalize($0, home: home) }.flatMap { $0.isEmpty ? nil : $0 }
        if let activePath = activePath, !unique.contains(activePath) { unique.append(activePath) }
        let open = Set(expanded.map { WorkspacePath.normalize($0, home: home) })
        self.paths = unique
        self.expanded = unique.filter { open.contains($0) }
        self.active = activePath
    }

    /// The list for someone who used the app before it kept one: the current folder first, then the recent folders
    /// from newest to oldest. Only the current folder starts expanded.
    public static func migrated(recentFolders: [String], currentFolder: String?, home: String = NSHomeDirectory()) -> WorkspaceList {
        var paths: [String] = []
        if let current = currentFolder { paths.append(current) }
        paths.append(contentsOf: recentFolders)
        let expanded = currentFolder.map { [$0] } ?? []
        return WorkspaceList(paths: paths, expanded: expanded, active: currentFolder, home: home)
    }

    public var isEmpty: Bool { paths.isEmpty }

    public func contains(_ path: String) -> Bool { paths.contains(path) }

    public func isExpanded(_ path: String) -> Bool { expanded.contains(path) }

    /// Adds a folder the person chose, or finds it when it is already listed, and makes it the active one.
    /// Returns the normalized path.
    @discardableResult
    public mutating func add(_ path: String, home: String = NSHomeDirectory()) -> String {
        let normalized = WorkspacePath.normalize(path, home: home)
        guard !normalized.isEmpty else { return normalized }
        if !paths.contains(normalized) { paths.append(normalized) }
        activate(normalized)
        return normalized
    }

    /// Makes a listed folder the active one and shows its sessions. Nil leaves no folder active.
    public mutating func activate(_ path: String?) {
        guard let path = path else {
            active = nil
            return
        }
        guard paths.contains(path) else { return }
        active = path
        setExpanded(path, true)
    }

    public mutating func toggleExpanded(_ path: String) {
        setExpanded(path, !isExpanded(path))
    }

    public mutating func setExpanded(_ path: String, _ open: Bool) {
        guard paths.contains(path) else { return }
        let set = Set(expanded).union(open ? [path] : []).subtracting(open ? [] : [path])
        expanded = paths.filter { set.contains($0) }
    }

    /// Takes a folder off the list. When it was active, the next folder that is still on disk becomes active, else
    /// the one before it, else none.
    public mutating func remove(_ path: String, isAvailable: (String) -> Bool = { _ in true }) {
        guard let index = paths.firstIndex(of: path) else { return }
        paths.remove(at: index)
        expanded.removeAll { $0 == path }
        guard active == path else { return }
        let after = paths[index...].first(where: isAvailable)
        let before = paths[..<index].reversed().first(where: isAvailable)
        active = nil
        if let next = after ?? before { activate(next) }
    }

    /// Points a folder that moved at its new place, keeping its position, expansion and whether it is active. When
    /// the new place is already listed, the old entry goes and the listed one takes its role.
    @discardableResult
    public mutating func relocate(_ old: String, to new: String, home: String = NSHomeDirectory()) -> String {
        let normalized = WorkspacePath.normalize(new, home: home)
        guard let index = paths.firstIndex(of: old), !normalized.isEmpty, normalized != old else { return normalized }
        let wasActive = active == old
        let wasExpanded = isExpanded(old)
        if paths.contains(normalized) {
            paths.remove(at: index)
            expanded.removeAll { $0 == old }
        } else {
            paths[index] = normalized
            expanded = expanded.map { $0 == old ? normalized : $0 }
        }
        if wasExpanded { setExpanded(normalized, true) }
        if wasActive { activate(normalized) }
        return normalized
    }

    /// The listed folder a session or event in `directory` belongs to: the folder itself, else the deepest listed
    /// folder that contains it. Nil when it is outside every listed folder.
    public func workspace(containing directory: String?, home: String = NSHomeDirectory()) -> String? {
        guard let directory = directory, !directory.isEmpty else { return nil }
        let target = WorkspacePath.normalize(directory, home: home)
        if paths.contains(target) { return target }
        return paths
            .filter { WorkspacePath.isAncestor($0, of: target) }
            .max(by: { $0.count < $1.count })
    }
}

/// Folder paths as the sidebar keeps them, and the color of each folder's dot.
public enum WorkspacePath {
    /// Expands `~`, makes the path absolute, removes `.`, `..` and trailing slashes, and resolves symbolic links when
    /// the folder exists, so the same folder is listed once however it was reached.
    public static func normalize(_ path: String, home: String = NSHomeDirectory(), resolveLinks: Bool = true) -> String {
        var value = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return "" }
        if value == "~" {
            value = home
        } else if value.hasPrefix("~/") {
            value = home + value.dropFirst(1)
        }
        if !value.hasPrefix("/") { value = home + "/" + value }
        value = standardized(value)
        if resolveLinks, let real = realPath(value) { value = standardized(real) }
        return value
    }

    /// The last component, for the sidebar row.
    public static func displayName(_ path: String) -> String {
        let name = (path as NSString).lastPathComponent
        return name.isEmpty ? path : name
    }

    /// True when `child` is strictly inside `parent`.
    public static func isAncestor(_ parent: String, of child: String) -> Bool {
        if parent == "/" { return child != "/" && child.hasPrefix("/") }
        return child.hasPrefix(parent + "/")
    }

    /// The Windows app's workspace avatar colors (`WORKSPACE_AVATAR_COLORS`).
    public static let palette: [UInt32] = [
        0xE23B4C, 0xD44A7A, 0xD9921A, 0x1F9A62, 0x3B6AE0, 0xE06A28, 0xA84FA0, 0x1A9A9C, 0x6B4FD4, 0x2A8FBF,
    ]

    /// The dot color for a folder: the same FNV-1a hash over UTF-16 code units as the Windows app's
    /// `workspaceAvatarColor`, so a folder keeps its color between launches.
    public static func colorIndex(for path: String) -> Int {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let seed = trimmed.isEmpty ? "openwork" : trimmed
        var hash: UInt32 = 2_166_136_261
        for unit in seed.utf16 {
            hash ^= UInt32(unit)
            hash = hash &* 16_777_619
        }
        return Int(hash % UInt32(palette.count))
    }

    public static func color(for path: String) -> UInt32 {
        palette[colorIndex(for: path)]
    }

    private static func standardized(_ path: String) -> String {
        var parts: [Substring] = []
        for part in path.split(separator: "/", omittingEmptySubsequences: true) {
            if part == "." { continue }
            if part == ".." {
                if !parts.isEmpty { parts.removeLast() }
                continue
            }
            parts.append(part)
        }
        return "/" + parts.joined(separator: "/")
    }

    private static func realPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }
}
