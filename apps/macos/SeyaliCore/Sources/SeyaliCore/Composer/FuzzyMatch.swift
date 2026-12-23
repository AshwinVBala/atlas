import Foundation

/// Fuzzy matching for the `/` and `@` menus: every letter of the query appears in the candidate in order, ignoring case.
/// A higher score is a better match: the whole name, then its start, then the start of a word, then letters that run
/// together, and a shorter candidate before a longer one.
public enum FuzzyMatch {
    /// Nil when the candidate does not contain the query's letters in order. An empty query matches everything with 0.
    public static func score(_ query: String, in candidate: String) -> Int? {
        let needle = Array(query.lowercased())
        let hay = Array(candidate.lowercased())
        if needle.isEmpty { return 0 }
        guard needle.count <= hay.count else { return nil }
        let length = min(hay.count, 200)
        if needle == hay { return 10_000 }
        if hay.starts(with: needle) { return 8_000 - length }
        if let start = substring(needle, in: hay) {
            let bonus = isBoundary(hay, start) ? 6_000 : 4_000
            return bonus - start - length
        }
        var score = 1_000
        var index = 0
        var previous = -2
        for letter in needle {
            guard let found = hay[index...].firstIndex(of: letter) else { return nil }
            if found == previous + 1 { score += 15 }
            if isBoundary(hay, found) { score += 25 }
            score -= (found - index)
            previous = found
            index = found + 1
        }
        return score - length
    }

    /// The better of matching a file's name and its whole path, so `auth` finds `src/auth.ts` before `author/notes.md`.
    public static func score(_ query: String, path: String) -> Int? {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        let name = trimmed.split(separator: "/").last.map(String.init) ?? trimmed
        let whole = score(query, in: path)
        let base = score(query, in: name).map { $0 + 500 }
        switch (whole, base) {
        case let (a?, b?): return max(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        default: return nil
        }
    }

    private static func substring(_ needle: [Character], in hay: [Character]) -> Int? {
        guard needle.count <= hay.count else { return nil }
        for start in 0...(hay.count - needle.count) where hay[start] == needle[0] {
            if Array(hay[start..<(start + needle.count)]) == needle { return start }
        }
        return nil
    }

    private static func isBoundary(_ hay: [Character], _ index: Int) -> Bool {
        guard index > 0 else { return true }
        let before = hay[index - 1]
        return before == "/" || before == "-" || before == "_" || before == "." || before == " " || before == ":"
    }
}
