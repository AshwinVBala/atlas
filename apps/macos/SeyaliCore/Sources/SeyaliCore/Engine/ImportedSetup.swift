import Foundation

/// The coding agents whose setup the engine picks up for a project.
public enum ImportedTool: String, Codable, Hashable, Sendable, CaseIterable {
    case claudeCode = "claude-code"
    case codex
    case cursor
    case copilot
    case vscode
    case windsurf

    public var label: String {
        switch self {
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .cursor: return "Cursor"
        case .copilot: return "GitHub Copilot"
        case .vscode: return "VS Code"
        case .windsurf: return "Windsurf"
        }
    }
}

public enum ImportedScope: String, Codable, Hashable, Sendable {
    case project
    case user
}

/// An instruction file: `always` goes with every message, `glob` when the agent opens a matching file, `onRequest`
/// when the agent decides it fits.
public struct ImportedInstruction: Decodable, Hashable, Sendable {
    public enum Kind: String, Decodable, Sendable {
        case always
        case glob
        case onRequest = "on-request"
    }

    public enum Status: String, Decodable, Sendable {
        case active
        case listed
        case duplicate
        case skipped
    }

    public var path: String
    public var tool: ImportedTool
    public var scope: ImportedScope
    public var kind: Kind
    public var status: Status
    public var description: String?
    public var globs: [String]?
    public var importedBy: String?
    public var reason: String?
}

public struct ImportedSkill: Decodable, Hashable, Sendable {
    public enum Status: String, Decodable, Sendable {
        case active
        case blocked
    }

    public var name: String
    public var tool: ImportedTool
    public var scope: ImportedScope
    public var path: String
    public var status: Status
    public var reason: String?
}

public struct ImportedCommand: Decodable, Hashable, Sendable {
    public enum Status: String, Decodable, Sendable {
        case active
        case duplicate
    }

    public var name: String
    public var tool: ImportedTool
    public var scope: ImportedScope
    public var path: String
    public var status: Status
    public var reason: String?
}

/// An MCP server found in another agent's config. It runs only after the person turns it on for the project, and only
/// when the organization allows it.
public struct ImportedServer: Decodable, Hashable, Sendable, Identifiable {
    public enum Status: String, Decodable, Sendable {
        case on
        case off
        case blocked
        case unavailable
    }

    public enum Transport: String, Decodable, Sendable {
        case local
        case remote
    }

    public var id: String
    public var name: String
    public var tools: [ImportedTool]
    public var scope: ImportedScope
    public var path: String
    public var transport: Transport
    /// The command or address with credentials hidden.
    public var summary: String
    /// Names of the variables it uses, never their values.
    public var variables: [String]
    public var status: Status
    /// True once the person turned it on or off for this project.
    public var decided: Bool
    public var reason: String?

    /// Waiting for the person's yes or no.
    public var isNew: Bool { status == .off && !decided }
    /// The person can turn it on or off.
    public var canToggle: Bool { status == .on || status == .off }

    /// A readable name: `github` becomes "GitHub", `postgres-local` becomes "Postgres Local".
    public var displayName: String { ImportedServer.displayName(name) }

    static let knownNames: [String: String] = [
        "github": "GitHub", "gitlab": "GitLab", "postgres": "Postgres", "postgresql": "PostgreSQL", "sqlite": "SQLite",
        "mysql": "MySQL", "mongodb": "MongoDB", "jira": "Jira", "linear": "Linear", "slack": "Slack", "notion": "Notion",
        "sentry": "Sentry", "figma": "Figma", "aws": "AWS", "gcp": "GCP", "playwright": "Playwright", "puppeteer": "Puppeteer",
    ]

    public static func displayName(_ name: String) -> String {
        if let known = knownNames[name.lowercased()] { return known }
        let words = name.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == " " || $0 == "." })
        guard !words.isEmpty else { return name }
        return words.map { word in
            let lower = word.lowercased()
            if let known = knownNames[lower] { return known }
            return lower.prefix(1).uppercased() + lower.dropFirst()
        }.joined(separator: " ")
    }
}

/// A deny rule or ignore pattern from another agent. Only rules that take access away are imported.
public struct ImportedRule: Decodable, Hashable, Sendable {
    public enum Status: String, Decodable, Sendable {
        case active
        case skipped
    }

    public var tool: ImportedTool
    public var path: String
    public var rule: String
    public var status: Status
    public var denies: [String]
    public var reason: String?
}

/// Everything the engine found for one project folder (`GET /api/experimental/config/imported`).
public struct ImportedSetupSummary: Decodable, Hashable, Sendable {
    public var directory: String
    public var instructions: [ImportedInstruction]
    public var skills: [ImportedSkill]
    public var commands: [ImportedCommand]
    public var servers: [ImportedServer]
    public var permissions: [ImportedRule]

    public init(directory: String, instructions: [ImportedInstruction] = [], skills: [ImportedSkill] = [], commands: [ImportedCommand] = [],
                servers: [ImportedServer] = [], permissions: [ImportedRule] = []) {
        self.directory = directory
        self.instructions = instructions
        self.skills = skills
        self.commands = commands
        self.servers = servers
        self.permissions = permissions
    }

    public var isEmpty: Bool {
        instructions.isEmpty && skills.isEmpty && commands.isEmpty && servers.isEmpty && permissions.isEmpty
    }

    /// Servers waiting for the person's yes or no, in the engine's order.
    public var newServers: [ImportedServer] { servers.filter(\.isNew) }

    /// The question to ask about `newServers`, e.g. "Found 3 tools from Claude Code and Cursor: GitHub, Postgres,
    /// Linear. Turn them on?". Nil when nothing waits.
    public var serverPrompt: String? {
        let waiting = newServers
        guard !waiting.isEmpty else { return nil }
        var sources: [ImportedTool] = []
        for tool in waiting.flatMap(\.tools) where !sources.contains(tool) { sources.append(tool) }
        let noun = waiting.count == 1 ? "1 tool" : "\(waiting.count) tools"
        let pronoun = waiting.count == 1 ? "it" : "them"
        return "Found \(noun) from \(ImportedSetupSummary.list(sources.map(\.label))): \(waiting.map(\.displayName).joined(separator: ", ")). Turn \(pronoun) on?"
    }

    /// What was found per agent, for the "Imported from" list: one entry per agent that had anything.
    public var sources: [ImportedSource] {
        ImportedTool.allCases.compactMap { tool in
            let instructions = self.instructions.filter { $0.tool == tool }
            let skills = self.skills.filter { $0.tool == tool }
            let commands = self.commands.filter { $0.tool == tool }
            let servers = self.servers.filter { $0.tools.first == tool }
            let rules = permissions.filter { $0.tool == tool }
            if instructions.isEmpty && skills.isEmpty && commands.isEmpty && servers.isEmpty && rules.isEmpty { return nil }
            return ImportedSource(tool: tool, instructions: instructions, skills: skills, commands: commands, servers: servers, rules: rules)
        }
    }

    /// "Claude Code", "Claude Code and Cursor", "Claude Code, Cursor and Codex".
    public static func list(_ names: [String]) -> String {
        switch names.count {
        case 0: return ""
        case 1: return names[0]
        case 2: return "\(names[0]) and \(names[1])"
        default: return names.dropLast().joined(separator: ", ") + " and " + (names.last ?? "")
        }
    }
}

/// What one agent contributed to a project.
public struct ImportedSource: Hashable, Sendable, Identifiable {
    public var tool: ImportedTool
    public var instructions: [ImportedInstruction]
    public var skills: [ImportedSkill]
    public var commands: [ImportedCommand]
    public var servers: [ImportedServer]
    public var rules: [ImportedRule]

    public var id: String { tool.rawValue }

    /// One line per kind of thing found, in plain words, such as "2 instruction files in use, 1 read when needed".
    public var lines: [ImportedLine] {
        var lines: [ImportedLine] = []
        let used = instructions.filter { $0.status == .active }.count
        let listed = instructions.filter { $0.status == .listed }.count
        let unused = instructions.filter { $0.status == .duplicate || $0.status == .skipped }.count
        if used + listed + unused > 0 {
            var parts: [String] = []
            if used > 0 { parts.append("\(ImportedSource.count(used, "instruction file")) in use") }
            if listed > 0 { parts.append("\(listed) read when needed") }
            if unused > 0 { parts.append("\(unused) not used") }
            lines.append(ImportedLine(title: "Instructions", detail: parts.joined(separator: ", "), active: used + listed > 0))
        }
        if !skills.isEmpty {
            let active = skills.filter { $0.status == .active }.count
            let blocked = skills.count - active
            lines.append(ImportedLine(title: "Skills", detail: blocked > 0 ? "\(active) in use, \(blocked) turned off" : "\(active) in use", active: active > 0))
        }
        if !commands.isEmpty {
            let active = commands.filter { $0.status == .active }
            let names = active.prefix(4).map { "/\($0.name)" }.joined(separator: ", ")
            let more = active.count > 4 ? " and \(active.count - 4) more" : ""
            lines.append(ImportedLine(title: "Commands", detail: active.isEmpty ? "None in use" : names + more, active: !active.isEmpty))
        }
        if !servers.isEmpty {
            let on = servers.filter { $0.status == .on }.count
            let off = servers.filter { $0.status == .off }.count
            let blocked = servers.filter { $0.status == .blocked }.count
            let unavailable = servers.filter { $0.status == .unavailable }.count
            var parts: [String] = []
            if on > 0 { parts.append("\(on) on") }
            if off > 0 { parts.append("\(off) off") }
            if blocked > 0 { parts.append("\(blocked) blocked by your organization") }
            if unavailable > 0 { parts.append("\(unavailable) can't run here") }
            lines.append(ImportedLine(title: ImportedSource.count(servers.count, "tool").capitalizedFirst, detail: parts.joined(separator: ", "), active: on > 0))
        }
        if !rules.isEmpty {
            let active = rules.filter { $0.status == .active }.count
            lines.append(ImportedLine(title: "File limits", detail: "\(ImportedSource.count(active, "rule")) keeping files away from the agent", active: active > 0))
        }
        return lines
    }

    static func count(_ value: Int, _ noun: String) -> String {
        value == 1 ? "1 \(noun)" : "\(value) \(noun)s"
    }
}

public struct ImportedLine: Hashable, Sendable {
    public var title: String
    public var detail: String
    public var active: Bool
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

/// A `/name arguments` message for an engine command. Text that names no known command stays a message.
public struct SlashCommand: Equatable, Sendable {
    public var name: String
    public var arguments: String

    public static func parse(_ text: String, known: Set<String>) -> SlashCommand? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        let body = trimmed.dropFirst()
        let name = String(body.prefix { !$0.isWhitespace })
        guard !name.isEmpty, known.contains(name) else { return nil }
        let arguments = body.dropFirst(name.count).trimmingCharacters(in: .whitespacesAndNewlines)
        return SlashCommand(name: name, arguments: arguments)
    }
}
