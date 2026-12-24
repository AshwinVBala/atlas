import Foundation

/// What a journal entry records. The engine writes `.seyali/journal/YYYY-MM.md` in the project as the agent works.
public enum AgentJournalType: String, Codable, Hashable, Sendable, CaseIterable {
    case decision
    case deadEnd = "dead-end"
    case assumption
    case question
    case verification

    public var label: String {
        switch self {
        case .decision: return "Decision"
        case .deadEnd: return "Dead end"
        case .assumption: return "Assumption"
        case .question: return "Open question"
        case .verification: return "Verification"
        }
    }

    /// The plural for a filter menu.
    public var filterLabel: String {
        switch self {
        case .decision: return "Decisions"
        case .deadEnd: return "Dead ends"
        case .assumption: return "Assumptions"
        case .question: return "Questions"
        case .verification: return "Checks"
        }
    }
}

/// A check the engine captured from the shell tool's own result.
public struct AgentJournalProof: Codable, Hashable, Sendable {
    public var command: String
    public var exit: Int?
    public var excerpt: String
    public var call: String?

    public init(command: String, exit: Int?, excerpt: String, call: String? = nil) {
        self.command = command
        self.exit = exit
        self.excerpt = excerpt
        self.call = call
    }

    public var passed: Bool { exit == 0 }
}

public struct AgentJournalEntry: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    /// ISO 8601, UTC.
    public var time: String
    public var type: AgentJournalType
    public var title: String
    public var body: String
    public var refs: [String]
    public var session: String?
    public var proof: AgentJournalProof?
    public var resolved: Bool?
    public var file: String

    public init(id: String, time: String, type: AgentJournalType, title: String, body: String = "", refs: [String] = [],
                session: String? = nil, proof: AgentJournalProof? = nil, resolved: Bool? = nil, file: String = ".seyali/journal/") {
        self.id = id
        self.time = time
        self.type = type
        self.title = title
        self.body = body
        self.refs = refs
        self.session = session
        self.proof = proof
        self.resolved = resolved
        self.file = file
    }

    public var date: Date? { AgentJournalEntry.parseTime(time) }

    /// An open question nobody has answered yet.
    public var isOpenQuestion: Bool { type == .question && resolved != true }

    static func parseTime(_ text: String) -> Date? {
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = precise.date(from: text) { return date }
        return ISO8601DateFormatter().date(from: text)
    }
}

public struct AgentJournalSettings: Codable, Hashable, Sendable {
    /// The agent writes entries and new sessions read the digest.
    public var enabled: Bool
    /// The journal goes into git with the project.
    public var git: Bool
    /// The organization turned the journal off.
    public var blocked: Bool

    public init(enabled: Bool = true, git: Bool = false, blocked: Bool = false) {
        self.enabled = enabled
        self.git = git
        self.blocked = blocked
    }
}

public struct AgentJournalList: Codable, Hashable, Sendable {
    public var entries: [AgentJournalEntry]
    public var settings: AgentJournalSettings
}

/// The fields of an entry the person can change. Nil leaves a field as it is.
public struct AgentJournalUpdate: Encodable, Hashable, Sendable {
    public var title: String?
    public var body: String?
    public var type: AgentJournalType?
    public var resolved: Bool?

    public init(title: String? = nil, body: String? = nil, type: AgentJournalType? = nil, resolved: Bool? = nil) {
        self.title = title
        self.body = body
        self.type = type
        self.resolved = resolved
    }
}

// MARK: The catch-up

/// The "While you were away" card: what the agent did, decided and needs, from the entries written since the person
/// last looked. Built from the journal only, so it says why, not what changed.
public struct AgentJournalCatchUp: Hashable, Sendable {
    public struct Line: Hashable, Sendable, Identifiable {
        public var id: String
        public var text: String
        public var detail: String?
        /// For a check: whether it passed.
        public var passed: Bool?
    }

    /// Checks it ran and approaches it dropped.
    public var did: [Line]
    /// Decisions and assumptions.
    public var decided: [Line]
    /// Open questions for the person.
    public var needs: [Line]
    public var since: Date
    public var count: Int

    public var isEmpty: Bool { count == 0 }

    /// One sentence for a notification or a collapsed card.
    public var headline: String {
        var parts: [String] = []
        if !did.isEmpty { parts.append(AgentJournalCatchUp.counted(did.count, "check or attempt", "checks and attempts")) }
        if !decided.isEmpty { parts.append(AgentJournalCatchUp.counted(decided.count, "decision", "decisions")) }
        if !needs.isEmpty { parts.append(AgentJournalCatchUp.counted(needs.count, "question for you", "questions for you")) }
        return parts.isEmpty ? "No journal entries." : parts.joined(separator: ", ")
    }

    static func counted(_ count: Int, _ one: String, _ many: String) -> String {
        "\(count) \(count == 1 ? one : many)"
    }

    /// Entries written after `since`; `session`, when given, keeps only that session's. Each section keeps its newest
    /// `limit` lines, oldest first; open questions are never cut.
    public static func build(entries: [AgentJournalEntry], since: Date, session: String? = nil, limit: Int = 4) -> AgentJournalCatchUp {
        let recent = entries
            .filter { entry in
                guard let date = entry.date, date > since else { return false }
                return session == nil || entry.session == session
            }
            .sorted { ($0.date ?? .distantPast, $0.id) < ($1.date ?? .distantPast, $1.id) }
        func line(_ entry: AgentJournalEntry) -> Line {
            switch entry.type {
            case .verification:
                if let proof = entry.proof {
                    let outcome = proof.exit.map { $0 == 0 ? "passed" : "failed (exit \($0))" } ?? "ended without an exit code"
                    let excerpt = proof.excerpt.split(separator: "\n").first.map(String.init)
                    return Line(id: entry.id, text: "\(entry.title): `\(proof.command)` \(outcome)", detail: excerpt, passed: proof.exit == 0)
                }
                return Line(id: entry.id, text: entry.title, detail: nil, passed: nil)
            case .deadEnd:
                return Line(id: entry.id, text: "Tried and dropped: \(entry.title)", detail: firstSentence(entry.body), passed: nil)
            case .assumption:
                return Line(id: entry.id, text: "Assumed: \(entry.title)", detail: firstSentence(entry.body), passed: nil)
            case .decision, .question:
                return Line(id: entry.id, text: entry.title, detail: firstSentence(entry.body), passed: nil)
            }
        }
        let did = recent.filter { $0.type == .verification || $0.type == .deadEnd }.map(line)
        let decided = recent.filter { $0.type == .decision || $0.type == .assumption }.map(line)
        let needs = recent.filter(\.isOpenQuestion).map(line)
        return AgentJournalCatchUp(did: Array(did.suffix(limit)), decided: Array(decided.suffix(limit)), needs: needs,
                                   since: since, count: did.count + decided.count + needs.count)
    }

    static func firstSentence(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let line = trimmed.split(separator: "\n").first.map(String.init) ?? trimmed
        if let end = line.range(of: ". ") { return String(line[..<end.lowerBound]) + "." }
        return line.count > 160 ? String(line.prefix(157)) + "..." : line
    }
}

// MARK: The timeline

/// The Journal view's days: entries grouped by local day, newest first, after the type filter and search.
public struct AgentJournalDay: Hashable, Sendable, Identifiable {
    public var id: String { key }
    /// `2026-12-24` in the time zone the view was built for.
    public var key: String
    public var date: Date
    public var entries: [AgentJournalEntry]
}

public enum AgentJournalTimeline {
    public static func days(_ entries: [AgentJournalEntry], types: Set<AgentJournalType> = Set(AgentJournalType.allCases),
                            search: String = "", calendar: Calendar = .current) -> [AgentJournalDay] {
        let terms = search.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        let matching = entries.filter { entry in
            guard types.contains(entry.type) else { return false }
            if terms.isEmpty { return true }
            let text = ([entry.title, entry.body, entry.type.label, entry.proof?.command ?? ""] + entry.refs).joined(separator: " ").lowercased()
            return terms.allSatisfy { text.contains($0) }
        }
        var groups: [String: (Date, [AgentJournalEntry])] = [:]
        let format = DateFormatter()
        format.calendar = calendar
        format.timeZone = calendar.timeZone
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd"
        for entry in matching {
            guard let date = entry.date else { continue }
            let key = format.string(from: date)
            let start = calendar.startOfDay(for: date)
            groups[key, default: (start, [])].1.append(entry)
        }
        return groups
            .map { key, value in
                AgentJournalDay(key: key, date: value.0, entries: value.1.sorted { ($0.date ?? .distantPast) > ($1.date ?? .distantPast) })
            }
            .sorted { $0.key > $1.key }
    }
}

// MARK: The file on disk

/// The journal's Markdown files, as far as a cloud return needs them: each entry starts with a `<!-- journal {...} -->`
/// line that names its id and time.
public enum AgentJournalFile {
    public static let directory = ".seyali/journal"

    /// True for a month's journal file such as `.seyali/journal/2026-12.md`.
    public static func isJournal(_ path: String) -> Bool {
        guard path.hasPrefix(directory + "/") else { return false }
        let name = String(path.dropFirst(directory.count + 1))
        return name.range(of: #"^\d{4}-\d{2}\.md$"#, options: .regularExpression) != nil
    }

    /// True for anything under `.seyali/journal/`, including a pattern written to an ignore file for it.
    public static func coversJournal(_ pattern: String) -> Bool {
        var text = pattern.trimmingCharacters(in: .whitespaces)
        while text.hasPrefix("/") { text.removeFirst() }
        while text.hasSuffix("/") || text.hasSuffix("*") { text.removeLast() }
        return text == directory
    }

    struct Block {
        var id: String
        var time: String
        var text: String
    }

    static func blocks(_ text: String) -> (preamble: String, blocks: [Block]) {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var preamble: [String] = []
        var blocks: [Block] = []
        var current: (id: String, time: String, lines: [String])?
        func finish() {
            guard let open = current else { return }
            var body = open.lines
            while let last = body.last, last.trimmingCharacters(in: .whitespaces).isEmpty { body.removeLast() }
            blocks.append(Block(id: open.id, time: open.time, text: body.joined(separator: "\n")))
            current = nil
        }
        for line in lines {
            if let meta = meta(line) {
                finish()
                current = (meta.id, meta.time, [line])
            } else if current != nil {
                current?.lines.append(line)
            } else {
                preamble.append(line)
            }
        }
        finish()
        while let last = preamble.last, last.trimmingCharacters(in: .whitespaces).isEmpty { preamble.removeLast() }
        return (preamble.joined(separator: "\n"), blocks)
    }

    static func meta(_ line: String) -> (id: String, time: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("<!-- journal {"), trimmed.hasSuffix("} -->") else { return nil }
        let json = trimmed.dropFirst("<!-- journal ".count).dropLast(" -->".count)
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? String, let time = object["time"] as? String else { return nil }
        return (id, time)
    }

    /// Both versions of one month merged entry by entry: every entry of either side is kept in time order, and an
    /// entry both sides hold keeps `primary`'s text. `primary`'s heading stays. Nil when either is not UTF-8 text.
    public static func merge(primary: Data, other: Data) -> Data? {
        guard let mine = String(data: primary, encoding: .utf8), let theirs = String(data: other, encoding: .utf8) else { return nil }
        let left = blocks(mine)
        let right = blocks(theirs)
        let ids = Set(left.blocks.map(\.id))
        let merged = (left.blocks + right.blocks.filter { !ids.contains($0.id) }).sorted { ($0.time, $0.id) < ($1.time, $1.id) }
        let preamble = left.preamble.isEmpty ? right.preamble : left.preamble
        let parts = (preamble.isEmpty ? [] : [preamble + "\n"]) + merged.map { $0.text + "\n" }
        return Data(parts.joined(separator: "\n").utf8)
    }
}

// MARK: When the person last looked

/// When the person last looked at each session, so the catch-up shows only what the agent wrote since. Kept in the
/// app's defaults for the newest 500 sessions; a session never seen on this device has no time.
public struct AgentJournalSeen: @unchecked Sendable {
    public static let limit = 500
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = "JournalSeen") {
        self.defaults = defaults
        self.key = key
    }

    private var times: [String: Double] {
        (defaults.dictionary(forKey: key) as? [String: Double]) ?? [:]
    }

    public func lastSeen(_ session: String) -> Date? {
        times[session].map { Date(timeIntervalSince1970: $0) }
    }

    public func markSeen(_ session: String, at date: Date = Date()) {
        var next = times
        next[session] = date.timeIntervalSince1970
        if next.count > AgentJournalSeen.limit {
            for (old, _) in next.sorted(by: { $0.value < $1.value }).prefix(next.count - AgentJournalSeen.limit) { next.removeValue(forKey: old) }
        }
        defaults.set(next, forKey: key)
    }
}

// MARK: From the conversation

extension AgentJournalCatchUp {
    /// The catch-up for a session followed from the iPhone, which reads the session's conversation rather than the
    /// project's files: the entries the agent's `journal` tool calls wrote in messages newer than `since`.
    public static func build(messages: [ControllerMessage], since: Date, limit: Int = 4) -> AgentJournalCatchUp {
        build(entries: entries(in: messages), since: since, limit: limit)
    }

    /// The entries the `journal` tool wrote, as the conversation records them. Calls the tool refused or merged into
    /// an earlier entry are left out.
    public static func entries(in messages: [ControllerMessage]) -> [AgentJournalEntry] {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return messages.filter { $0.role == "assistant" }.flatMap { message in
            message.toolCalls.compactMap { call -> AgentJournalEntry? in
                guard call.name == "journal", call.status != "error", call.error == nil,
                      let output = call.output, output.hasPrefix("Journal entry "),
                      let data = call.input?.data(using: .utf8),
                      let input = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = (input["type"] as? String).flatMap(AgentJournalType.init(rawValue:)),
                      let title = input["title"] as? String,
                      let millis = call.endedAt ?? message.createdAt else { return nil }
                var proof: AgentJournalProof?
                if type == .verification, let command = input["command"] as? String {
                    let exit = output.range(of: #"\(exit (-?\d+)\)"#, options: .regularExpression)
                        .flatMap { Int(output[$0].dropFirst("(exit ".count).dropLast()) }
                    proof = AgentJournalProof(command: command, exit: exit, excerpt: "", call: call.id)
                }
                return AgentJournalEntry(id: call.id, time: format.string(from: Date(timeIntervalSince1970: millis / 1000)), type: type, title: title,
                                         body: input["body"] as? String ?? "", refs: input["refs"] as? [String] ?? [], proof: proof)
            }
        }
    }
}
