import Foundation

/// One row of the `/` or `@` menu.
public struct ComposerSuggestion: Identifiable, Hashable, Sendable {
    public enum Kind: String, Hashable, Sendable {
        case command, skill, action, agent, reference, file, folder
    }

    public var kind: Kind
    /// The command, skill, action or agent name, the reference's name, or the path relative to the folder.
    public var name: String
    /// The row's text: `/review`, `@explore`, `src/auth.ts`.
    public var title: String
    /// One line under or beside the title: what it does, or the folder a file is in.
    public var detail: String?
    /// Where it came from, such as "from Claude Code". Nil when it is the engine's or the app's own.
    public var source: String?
    /// A reference's absolute path.
    public var path: String?

    public init(kind: Kind, name: String, title: String, detail: String? = nil, source: String? = nil, path: String? = nil) {
        self.kind = kind
        self.name = name
        self.title = title
        self.detail = detail
        self.source = source
        self.path = path
    }

    public var id: String { "\(kind.rawValue):\(name)" }

    /// What VoiceOver and Narrator read for the row, e.g. "Command review, Review the changes for bugs, from Claude Code".
    public var accessibilityLabel: String {
        let noun: String
        switch kind {
        case .command: noun = "Command"
        case .skill: noun = "Skill"
        case .action: noun = "Action"
        case .agent: noun = "Agent"
        case .reference: noun = "Reference"
        case .file: noun = "File"
        case .folder: noun = "Folder"
        }
        return [ "\(noun) \(name)", detail, source ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
    }

    /// The token text it puts in the draft, or nil for a command or action, which are not tokens.
    public var tokenText: String? {
        switch kind {
        case .command, .action: return nil
        case .skill: return "/" + name
        case .agent, .reference, .file, .folder: return "@" + name
        }
    }

    public var tokenKind: ComposerToken.Kind? {
        switch kind {
        case .command, .action: return nil
        case .skill: return .skill(id: name)
        case .agent: return .agent(name: name)
        case .reference: return .reference(name: name, path: path ?? "")
        case .file: return .file(path: name)
        case .folder: return .folder(path: name)
        }
    }
}

/// Builds and ranks the rows of the menus.
public enum ComposerSuggestions {
    /// The composer's empty-field prompt, the same in every app.
    public static let placeholder = "Describe your task, / for commands, @ for files"

    /// At most this many rows, and files asked of the engine.
    public static let limit = 50

    /// The `/` menu: commands, then skills the chosen model is offered, then the app's own actions, best match first.
    public static func commands(query: String, catalog: ComposerCatalog, model: EngineModelRef?) -> [ComposerSuggestion] {
        var rows: [(ComposerSuggestion, Int, Int)] = []
        var order = 0
        func add(_ row: ComposerSuggestion) {
            if let score = FuzzyMatch.score(query, in: row.name) { rows.append((row, score, order)) }
            order += 1
        }
        for command in catalog.commands {
            add(ComposerSuggestion(kind: .command, name: command.name, title: "/" + command.name,
                                   detail: oneLine(command.description), source: catalog.source(ofCommand: command.name)))
        }
        let commandNames = catalog.commandNames
        for skill in catalog.skills where skill.isInMenu && skill.isOffered(to: model) && !commandNames.contains(skill.id) {
            add(ComposerSuggestion(kind: .skill, name: skill.id, title: "/" + skill.id, detail: oneLine(skill.description),
                                   source: catalog.source(of: skill)))
        }
        for action in catalog.actions {
            add(ComposerSuggestion(kind: .action, name: action.name, title: "/" + action.name, detail: action.description))
        }
        return ranked(rows, query: query)
    }

    /// The `@` menu: agents and references that match, then the files and folders the engine found, in its order
    /// among equally good matches.
    public static func mentions(query: String, catalog: ComposerCatalog, files: [EngineFileEntry]) -> [ComposerSuggestion] {
        var named: [(ComposerSuggestion, Int, Int)] = []
        var order = 0
        for agent in catalog.agents where agent.isMentionable {
            if let score = FuzzyMatch.score(query, in: agent.id) {
                named.append((ComposerSuggestion(kind: .agent, name: agent.id, title: "@" + agent.id, detail: oneLine(agent.description),
                                                 source: "Agent"), score, order))
            }
            order += 1
        }
        for reference in catalog.references {
            if let score = FuzzyMatch.score(query, in: reference.name) {
                named.append((ComposerSuggestion(kind: .reference, name: reference.name, title: "@" + reference.name,
                                                 detail: oneLine(reference.description) ?? reference.path, source: "Reference",
                                                 path: reference.path), score, order))
            }
            order += 1
        }
        var found: [(ComposerSuggestion, Int, Int)] = []
        var seen = Set<String>()
        for (index, entry) in files.enumerated() where !seen.contains(entry.path) {
            seen.insert(entry.path)
            guard let score = FuzzyMatch.score(query, path: entry.path) else { continue }
            let folder = entry.type == .directory
            let trimmed = folder && entry.path.hasSuffix("/") ? String(entry.path.dropLast()) : entry.path
            let parent = trimmed.split(separator: "/").dropLast().joined(separator: "/")
            let name = folder ? trimmed + "/" : trimmed
            found.append((ComposerSuggestion(kind: folder ? .folder : .file, name: name, title: name,
                                             detail: parent.isEmpty ? nil : parent), score, index))
        }
        let people = ranked(named, query: query)
        return Array((people + ranked(found, query: query)).prefix(limit))
    }

    private static func ranked(_ rows: [(ComposerSuggestion, Int, Int)], query: String) -> [ComposerSuggestion] {
        let sorted = query.isEmpty ? rows.sorted { $0.2 < $1.2 } : rows.sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.2 < $1.2 }
        return Array(sorted.prefix(limit).map(\.0))
    }

    private static func oneLine(_ text: String?) -> String? {
        guard let text = text else { return nil }
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        return line.isEmpty ? nil : line
    }
}

/// The `/` and `@` menu as the person types: when it opens, what it is searching for, which row is highlighted, and
/// what choosing a row does to the draft.
///
/// It opens only when the person types the trigger: `/` as the first character, or `@` at the start or after a space
/// or an opening bracket or quote. Pasted text never opens it. It stays open while the caret stays in the word after
/// the trigger, and closes on a space, Esc, a choice, or when the caret leaves.
public struct ComposerMenu: Equatable, Sendable {
    public enum Trigger: Equatable, Sendable {
        case command
        case mention
    }

    public private(set) var trigger: Trigger?
    /// Where the trigger character is, in UTF-16 code units.
    public private(set) var anchor = 0
    public private(set) var query = ""
    public private(set) var items: [ComposerSuggestion] = []
    public private(set) var highlighted = 0
    /// True while files are still being looked for.
    public private(set) var searching = false

    public init() {}

    public var isOpen: Bool { trigger != nil }

    public var selection: ComposerSuggestion? {
        items.indices.contains(highlighted) ? items[highlighted] : nil
    }

    /// The text the choice replaces: the trigger and the query after it.
    public var replacedRange: Range<Int> { anchor..<(anchor + 1 + query.utf16.count) }

    /// What the menu says when it has no rows: "Searching…" while files are still on their way, else "No matches".
    public var emptyText: String? {
        guard isOpen, items.isEmpty else { return nil }
        return searching ? "Searching…" : "No matches"
    }

    /// Follows the draft after a change to its text (`edit`) or a caret move (`edit` nil). Returns true when the menu
    /// opened or its query changed, so the rows need building again.
    @discardableResult
    public mutating func update(draft: ComposerDraft, caret: Int, edit: ComposerEdit?) -> Bool {
        let units = Array(draft.text.utf16)
        if let trigger = trigger {
            if let query = ComposerMenu.query(units: units, draft: draft, trigger: trigger, anchor: anchor, caret: caret) {
                guard query != self.query else { return false }
                self.query = query
                return true
            }
            close()
            return false
        }
        guard let edit = edit, edit.inserted == "/" || edit.inserted == "@", caret == edit.caretAfter else { return false }
        let kind: Trigger = edit.inserted == "/" ? .command : .mention
        guard let query = ComposerMenu.query(units: units, draft: draft, trigger: kind, anchor: edit.location, caret: caret) else { return false }
        trigger = kind
        anchor = edit.location
        self.query = query
        items = []
        highlighted = 0
        searching = kind == .mention
        return true
    }

    /// New rows for the current query. The highlight stays on the same row when it is still there.
    public mutating func show(_ rows: [ComposerSuggestion], searching: Bool) {
        let kept = selection?.id
        items = rows
        self.searching = searching
        highlighted = kept.flatMap { id in rows.firstIndex { $0.id == id } } ?? 0
    }

    /// Up (-1) and Down (+1), wrapping around.
    public mutating func move(_ delta: Int) {
        guard !items.isEmpty else { return }
        highlighted = ((highlighted + delta) % items.count + items.count) % items.count
    }

    public mutating func highlight(_ id: String) {
        if let index = items.firstIndex(where: { $0.id == id }) { highlighted = index }
    }

    public mutating func close() {
        trigger = nil
        query = ""
        items = []
        highlighted = 0
        searching = false
    }

    /// What choosing `suggestion` did: where the caret goes, and the app action to run, if it was one.
    public struct Choice: Equatable, Sendable {
        public var caret: Int
        public var action: String?
        /// The command chosen, whose description the composer shows until the message is sent.
        public var command: String?
    }

    /// Puts the choice in the draft in place of the trigger and query, and closes the menu. A command becomes the text
    /// `/name `; an app action removes the typed text and is returned to run; anything else becomes a token.
    public mutating func choose(_ suggestion: ComposerSuggestion, in draft: inout ComposerDraft) -> Choice {
        let range = replacedRange
        close()
        switch suggestion.kind {
        case .command:
            let units = Array(draft.text.utf16)
            let followed = range.upperBound < units.count && ComposerDraft.isWhitespace(units[range.upperBound])
            let caret = draft.replace(range, with: "/" + suggestion.name + (followed ? "" : " "))
            return Choice(caret: followed ? caret + 1 : caret, action: nil, command: suggestion.name)
        case .action:
            let caret = draft.replace(range, with: "")
            return Choice(caret: caret, action: suggestion.name, command: nil)
        default:
            guard let kind = suggestion.tokenKind, let text = suggestion.tokenText else { return Choice(caret: range.lowerBound) }
            return Choice(caret: draft.insertToken(kind, text: text, replacing: range), action: nil, command: nil)
        }
    }

    /// The query after a trigger at `anchor`, or nil when the trigger no longer applies at `caret`.
    static func query(units: [UInt16], draft: ComposerDraft, trigger: Trigger, anchor: Int, caret: Int) -> String? {
        guard anchor >= 0, anchor < units.count, caret > anchor, caret <= units.count else { return nil }
        switch trigger {
        case .command:
            guard anchor == 0, units[0] == ComposerDraft.slash else { return nil }
        case .mention:
            guard units[anchor] == ComposerDraft.at else { return nil }
            if anchor > 0 {
                let before = units[anchor - 1]
                let opening: Set<UInt16> = [0x28, 0x5B, 0x7B, 0x22, 0x27] // ( [ { " '
                guard ComposerDraft.isWhitespace(before) || opening.contains(before) else { return nil }
            }
        }
        guard draft.token(at: anchor) == nil else { return nil }
        let typed = units[(anchor + 1)..<caret]
        guard !typed.contains(where: ComposerDraft.isWhitespace) else { return nil }
        guard !draft.tokens.contains(where: { $0.start > anchor && $0.start < caret }) else { return nil }
        return String(decoding: typed, as: UTF16.self)
    }
}
