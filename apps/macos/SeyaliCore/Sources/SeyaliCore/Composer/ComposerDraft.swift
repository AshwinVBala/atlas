import Foundation

/// Something the person picked from the `@` or `/` menu that sits in the draft as visible text, such as `@src/auth.ts`,
/// `@explore` or `/brand-voice`, and goes to the engine as an attachment whose mention is that text.
///
/// Offsets count UTF-16 code units, as the engine (JavaScript), `NSTextView` and .NET strings do.
public struct ComposerToken: Hashable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
        /// A file, by its path relative to the session's folder.
        case file(path: String)
        /// A folder, by its path relative to the session's folder, ending in `/`.
        case folder(path: String)
        case agent(name: String)
        case skill(id: String)
        /// Another folder the project refers to, by its absolute path.
        case reference(name: String, path: String)
    }

    public var id: Int
    public var kind: Kind
    public var start: Int
    public var text: String

    public init(id: Int, kind: Kind, start: Int, text: String) {
        self.id = id
        self.kind = kind
        self.start = start
        self.text = text
    }

    public var length: Int { text.utf16.count }
    public var end: Int { start + length }
    public var range: Range<Int> { start..<end }
}

/// One change to the draft's text: `removed` code units at `location` replaced by `inserted`.
public struct ComposerEdit: Equatable, Sendable {
    public var location: Int
    public var removed: Int
    public var inserted: String

    public init(location: Int, removed: Int, inserted: String) {
        self.location = location
        self.removed = removed
        self.inserted = inserted
    }

    /// Where the caret is after typing this change.
    public var caretAfter: Int { location + inserted.utf16.count }
}

/// What a sent draft becomes: a message, or a command the engine knows with its arguments.
public enum ComposerSubmission: Equatable, Sendable {
    case prompt(EnginePrompt)
    case command(name: String, arguments: EnginePrompt)
}

/// The composer's text and the tokens in it. Tokens before an edit stay put, tokens after it move with the text, and a
/// token an edit cuts into is dropped, so every token always covers exactly its own text.
public struct ComposerDraft: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var tokens: [ComposerToken]
    private var nextID: Int

    public init(text: String = "") {
        self.text = text
        tokens = []
        nextID = 1
    }

    public var isBlank: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// The text field changed to `newText`. Returns the edit, or nil when nothing changed.
    @discardableResult
    public mutating func setText(_ newText: String) -> ComposerEdit? {
        guard newText != text else { return nil }
        let edit = ComposerDraft.difference(from: Array(text.utf16), to: Array(newText.utf16))
        text = newText
        let delta = edit.inserted.utf16.count - edit.removed
        let removedEnd = edit.location + edit.removed
        tokens = tokens.compactMap { token in
            if token.end <= edit.location { return token }
            guard token.start >= removedEnd else { return nil }
            var moved = token
            moved.start += delta
            return moved
        }
        tokens = tokens.filter { substring($0.range) == $0.text }
        return edit
    }

    /// Empties the draft.
    public mutating func clear() {
        text = ""
        tokens = []
    }

    /// The range Backspace (`forward` false) or Delete should remove so a token goes as a whole: the token the caret
    /// is right after (or before), or every token a selection touches together with the selection. Nil leaves the key
    /// to the text field.
    public func deletionRange(selection: Range<Int>, forward: Bool) -> Range<Int>? {
        if selection.isEmpty {
            let caret = selection.lowerBound
            let hit = tokens.first { token in
                forward ? (caret >= token.start && caret < token.end) : (caret > token.start && caret <= token.end)
            }
            return hit?.range
        }
        let touched = tokens.filter { $0.start < selection.upperBound && $0.end > selection.lowerBound }
        guard !touched.isEmpty else { return nil }
        let lower = min(selection.lowerBound, touched.map(\.start).min() ?? selection.lowerBound)
        let upper = max(selection.upperBound, touched.map(\.end).max() ?? selection.upperBound)
        return lower == selection.lowerBound && upper == selection.upperBound ? nil : lower..<upper
    }

    /// The token covering `offset`, if any, for hit tests such as a click.
    public func token(at offset: Int) -> ComposerToken? {
        tokens.first { $0.start <= offset && offset < $0.end }
    }

    /// Replaces `range` with `string` and returns the caret after it.
    @discardableResult
    public mutating func replace(_ range: Range<Int>, with string: String) -> Int {
        var units = Array(text.utf16)
        let lower = min(max(range.lowerBound, 0), units.count)
        let upper = min(max(range.upperBound, lower), units.count)
        units.replaceSubrange(lower..<upper, with: Array(string.utf16))
        setText(String(decoding: units, as: UTF16.self))
        return lower + string.utf16.count
    }

    /// Replaces `range` with a token and a space after it (unless whitespace already follows), and returns the caret
    /// after that space.
    @discardableResult
    public mutating func insertToken(_ kind: ComposerToken.Kind, text tokenText: String, replacing range: Range<Int>) -> Int {
        let units = Array(text.utf16)
        let upper = min(range.upperBound, units.count)
        let followedBySpace = upper < units.count && ComposerDraft.isWhitespace(units[upper])
        let caret = replace(range, with: followedBySpace ? tokenText : tokenText + " ")
        let start = min(range.lowerBound, units.count)
        tokens.removeAll { $0.start < start + tokenText.utf16.count && $0.end > start }
        tokens.append(ComposerToken(id: nextID, kind: kind, start: start, text: tokenText))
        tokens.sort { $0.start < $1.start }
        nextID += 1
        return followedBySpace ? caret + 1 : caret
    }

    // MARK: Sending

    /// The message for the engine: the trimmed text and an attachment for every token, its mention measured in that
    /// text. A draft that starts with `/name` for a command in `known` (typed, not a skill token) runs the command
    /// with the rest as its arguments, and the mentions measured in the arguments.
    public func submission(known: Set<String>, directory: String) -> ComposerSubmission {
        let units = Array(text.utf16)
        var start = 0
        while start < units.count && ComposerDraft.isWhitespace(units[start]) { start += 1 }
        var end = units.count
        while end > start && ComposerDraft.isWhitespace(units[end - 1]) { end -= 1 }
        if start < end, units[start] == ComposerDraft.slash, !tokens.contains(where: { $0.start == start }) {
            var nameEnd = start + 1
            while nameEnd < end && !ComposerDraft.isWhitespace(units[nameEnd]) { nameEnd += 1 }
            let name = String(decoding: units[(start + 1)..<nameEnd], as: UTF16.self)
            if !name.isEmpty, known.contains(name) {
                var argumentStart = nameEnd
                while argumentStart < end && ComposerDraft.isWhitespace(units[argumentStart]) { argumentStart += 1 }
                return .command(name: name, arguments: prompt(units: units, range: argumentStart..<end, directory: directory))
            }
        }
        return .prompt(prompt(units: units, range: start..<end, directory: directory))
    }

    private func prompt(units: [UInt16], range: Range<Int>, directory: String) -> EnginePrompt {
        let body = String(decoding: units[range], as: UTF16.self)
        var prompt = EnginePrompt(text: body)
        for token in tokens where token.start >= range.lowerBound && token.end <= range.upperBound {
            let mention = EnginePromptMention(start: token.start - range.lowerBound, end: token.end - range.lowerBound, text: token.text)
            switch token.kind {
            case .file(let path):
                prompt.files.append(EnginePromptFile(uri: ComposerDraft.fileURI(directory: directory, relative: path, isDirectory: false),
                                                     name: path, mention: mention))
            case .folder(let path):
                let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
                prompt.files.append(EnginePromptFile(uri: ComposerDraft.fileURI(directory: directory, relative: trimmed, isDirectory: true),
                                                     name: trimmed, mention: mention))
            case .reference(let name, let path):
                prompt.files.append(EnginePromptFile(uri: ComposerDraft.fileURI(absolute: path, isDirectory: true), name: name, mention: mention))
            case .agent(let name):
                prompt.agents.append(EnginePromptAgent(name: name, mention: mention))
            case .skill(let id):
                prompt.skills.append(EnginePromptSkill(id: id, mention: mention))
            }
        }
        return prompt
    }

    /// A `file://` URL for `relative` inside `directory` on the machine the engine runs on. A Windows path such as
    /// `C:\Users\dev` becomes `file:///C:/Users/dev/...`.
    public static func fileURI(directory: String, relative: String, isDirectory: Bool) -> String {
        let separator: Character = directory.contains("\\") && !directory.contains("/") ? "\\" : "/"
        var base = directory
        while base.count > 1 && (base.hasSuffix("/") || base.hasSuffix("\\")) { base.removeLast() }
        let rest = relative.split(separator: "/").map(String.init).joined(separator: String(separator))
        let joined = base.hasSuffix(String(separator)) ? base + rest : base + String(separator) + rest
        return fileURI(absolute: joined, isDirectory: isDirectory)
    }

    public static func fileURI(absolute: String, isDirectory: Bool) -> String {
        var path = absolute.replacingOccurrences(of: "\\", with: "/")
        if !path.hasPrefix("/") { path = "/" + path }
        if isDirectory && !path.hasSuffix("/") { path += "/" }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/:")
        return "file://" + (path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path)
    }

    // MARK: Text helpers

    static let slash: UInt16 = 0x2F
    static let at: UInt16 = 0x40

    static func isWhitespace(_ unit: UInt16) -> Bool {
        unit == 0x20 || unit == 0x09 || unit == 0x0A || unit == 0x0D || unit == 0xA0 || unit == 0x2028 || unit == 0x2029 || unit == 0x3000
    }

    func substring(_ range: Range<Int>) -> String {
        let units = Array(text.utf16)
        guard range.lowerBound >= 0, range.upperBound <= units.count, range.lowerBound <= range.upperBound else { return "" }
        return String(decoding: units[range], as: UTF16.self)
    }

    /// The single replacement that turns `old` into `new`: the common start and end are kept, never splitting a
    /// character made of two code units.
    static func difference(from old: [UInt16], to new: [UInt16]) -> ComposerEdit {
        var prefix = 0
        let shortest = min(old.count, new.count)
        while prefix < shortest && old[prefix] == new[prefix] { prefix += 1 }
        if prefix > 0 && UTF16.isLeadSurrogate(old[prefix - 1]) && prefix < shortest { prefix -= 1 }
        var suffix = 0
        while suffix < shortest - prefix && old[old.count - 1 - suffix] == new[new.count - 1 - suffix] { suffix += 1 }
        if suffix > 0 && UTF16.isTrailSurrogate(old[old.count - suffix]) && suffix < shortest - prefix { suffix -= 1 }
        let inserted = String(decoding: new[prefix..<(new.count - suffix)], as: UTF16.self)
        return ComposerEdit(location: prefix, removed: old.count - suffix - prefix, inserted: inserted)
    }
}
