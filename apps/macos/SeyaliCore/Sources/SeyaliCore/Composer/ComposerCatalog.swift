import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A command the engine runs for `/name` (`GET /api/command`), including the ones it imports from other agents.
public struct EngineCommandInfo: Decodable, Hashable, Sendable {
    public var name: String
    public var description: String?

    public init(name: String, description: String? = nil) {
        self.name = name
        self.description = description
    }
}

/// A skill the engine can load into a message (`GET /api/skill`).
public struct EngineSkillInfo: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var description: String?
    /// The models the skill is offered to, as `<provider>/<model>` or a bare model ID. Nil means every model.
    public var models: [String]?
    /// The skill's SKILL.md, or a `skill://` address for one built into the engine.
    public var path: String

    public init(id: String, name: String, description: String? = nil, models: [String]? = nil, path: String = "") {
        self.id = id
        self.name = name
        self.description = description
        self.models = models
        self.path = path
    }

    /// Skills built into the engine that the model may load but the `/` menu leaves out: `opencode` answers questions
    /// about the engine itself, which people using Seyali Agent never ask for by name.
    public static let menuHidden: Set<String> = ["opencode"]

    /// Shown in the `/` menu: every skill except the engine's own ones in `menuHidden`.
    public var isInMenu: Bool {
        !(path.hasPrefix("skill://") && EngineSkillInfo.menuHidden.contains(id))
    }

    /// The engine's own rule (`SkillModelGate.allows`): offered to every model without `models`, otherwise only to a
    /// model an entry names, and never while no model is chosen.
    public func isOffered(to model: EngineModelRef?) -> Bool {
        guard let models = models, !models.isEmpty else { return true }
        guard let model = model else { return false }
        return models.contains { $0 == "\(model.providerID)/\(model.id)" || $0 == model.id }
    }
}

/// An agent the engine knows (`GET /api/agent`). Subagents that are not hidden can be mentioned with `@id`.
public struct EngineAgentInfo: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var description: String?
    public var mode: String
    public var hidden: Bool

    public init(id: String, name: String, description: String? = nil, mode: String = "subagent", hidden: Bool = false) {
        self.id = id
        self.name = name
        self.description = description
        self.mode = mode
        self.hidden = hidden
    }

    public var isMentionable: Bool { !hidden && mode != "primary" }
}

/// Another folder or repository the project points the agent at (`GET /api/reference`), mentioned with `@name`.
public struct EngineReferenceInfo: Decodable, Hashable, Sendable {
    public var name: String
    public var path: String
    public var description: String?
    public var hidden: Bool?

    public init(name: String, path: String, description: String? = nil, hidden: Bool? = nil) {
        self.name = name
        self.path = path
        self.description = description
        self.hidden = hidden
    }
}

/// One answer of `GET /api/fs/find`: a path relative to the folder, ending in `/` for a folder.
public struct EngineFileEntry: Decodable, Hashable, Sendable {
    public enum Kind: String, Decodable, Sendable {
        case file
        case directory
    }

    public var path: String
    public var type: Kind

    public init(path: String, type: Kind) {
        self.path = path
        self.type = type
    }
}

/// Something the app itself does for `/name`, such as starting a new session. Never shadows an engine command.
public struct ComposerAction: Hashable, Sendable {
    public var name: String
    public var description: String

    public init(name: String, description: String) {
        self.name = name
        self.description = description
    }
}

/// What the `/` and `@` menus offer for one folder, read from the engine the session runs on.
public struct ComposerCatalog: Equatable, Sendable {
    public var commands: [EngineCommandInfo]
    public var skills: [EngineSkillInfo]
    public var agents: [EngineAgentInfo]
    public var references: [EngineReferenceInfo]
    /// Where imported commands and skills came from, by name.
    public var commandSources: [String: ImportedTool]
    public var skillSources: [String: ImportedTool]
    public var actions: [ComposerAction]

    public init(commands: [EngineCommandInfo] = [], skills: [EngineSkillInfo] = [], agents: [EngineAgentInfo] = [],
                references: [EngineReferenceInfo] = [], imported: ImportedSetupSummary? = nil, actions: [ComposerAction] = []) {
        self.commands = commands
        self.skills = skills
        self.agents = agents
        self.references = references.filter { $0.hidden != true }
        var commandSources: [String: ImportedTool] = [:]
        for command in imported?.commands ?? [] where command.status == .active { commandSources[command.name] = command.tool }
        var skillSources: [String: ImportedTool] = [:]
        for skill in imported?.skills ?? [] where skill.status == .active { skillSources[skill.name] = skill.tool }
        self.commandSources = commandSources
        self.skillSources = skillSources
        let names = Set(commands.map(\.name))
        self.actions = actions.filter { !names.contains($0.name) }
    }

    public static let empty = ComposerCatalog()

    public var commandNames: Set<String> { Set(commands.map(\.name)) }

    /// The command a draft starts with (`/review the login`), so the composer can say what it does while the person
    /// adds the arguments. Nil when the draft does not start with a command's name and a space.
    public func command(startingDraft draft: ComposerDraft) -> EngineCommandInfo? {
        let text = draft.text
        guard text.hasPrefix("/"), draft.token(at: 0) == nil else { return nil }
        let name = String(text.dropFirst().prefix { !$0.isWhitespace })
        guard !name.isEmpty, text.count > name.count + 1 else { return nil }
        return commands.first { $0.name == name }
    }

    /// "from Claude Code" for a command or skill another agent brought, "Built in" for a skill inside the engine.
    public func source(ofCommand name: String) -> String? {
        commandSources[name].map { "from \($0.label)" }
    }

    public func source(of skill: EngineSkillInfo) -> String? {
        if let tool = skillSources[skill.name] ?? skillSources[skill.id] { return "from \(tool.label)" }
        if skill.path.hasPrefix("skill://") { return "Built in" }
        return nil
    }
}

extension EngineClient {
    /// The commands the engine offers in `directory`, with their descriptions.
    public func commandList(directory: String) async throws -> [EngineCommandInfo] {
        try await located("/api/command", directory: directory, as: [EngineCommandInfo].self)
    }

    public func skills(directory: String) async throws -> [EngineSkillInfo] {
        try await located("/api/skill", directory: directory, as: [EngineSkillInfo].self)
    }

    public func agents(directory: String) async throws -> [EngineAgentInfo] {
        try await located("/api/agent", directory: directory, as: [EngineAgentInfo].self)
    }

    public func references(directory: String) async throws -> [EngineReferenceInfo] {
        try await located("/api/reference", directory: directory, as: [EngineReferenceInfo].self)
    }

    /// Files and folders in `directory` that match `query`, best first, at most `limit`. The engine's own `/` entry
    /// for the folder itself is left out.
    public func findFiles(directory: String, query: String, limit: Int = ComposerSuggestions.limit) async throws -> [EngineFileEntry] {
        let extra = [URLQueryItem(name: "query", value: query), URLQueryItem(name: "limit", value: String(limit))]
        let entries = try await located("/api/fs/find", directory: directory, extra: extra, as: [EngineFileEntry].self)
        return entries.filter { $0.path != "/" && !$0.path.isEmpty }
    }

    /// Everything the menus need for `directory`. Lists that fail come back empty, so one missing route never hides
    /// the others; the imported summary only adds where commands came from.
    public func composerCatalog(directory: String, actions: [ComposerAction] = []) async -> ComposerCatalog {
        async let commands = try? commandList(directory: directory)
        async let skills = try? skills(directory: directory)
        async let agents = try? agents(directory: directory)
        async let references = try? references(directory: directory)
        async let imported = try? importedSetup(directory: directory)
        return ComposerCatalog(commands: await commands ?? [], skills: await skills ?? [], agents: await agents ?? [],
                               references: await references ?? [], imported: await imported, actions: actions)
    }

    private func located<T: Decodable>(_ path: String, directory: String, extra: [URLQueryItem] = [], as type: T.Type) async throws -> T {
        let query = [URLQueryItem(name: "location[directory]", value: directory)] + extra
        return try await transport.json(try request("GET", path, query: query), as: LocatedEnvelope<T>.self).data
    }
}

/// `{location, data}`, the answer of the engine's location-scoped list routes.
private struct LocatedEnvelope<T: Decodable>: Decodable {
    var data: T
}
