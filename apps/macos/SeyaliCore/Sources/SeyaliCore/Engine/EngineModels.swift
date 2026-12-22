import Foundation

/// `providerID/id` reference to a model in the engine, e.g. `paraframes/qwen-coder`.
public struct EngineModelRef: Codable, Hashable, Sendable {
    public var id: String
    public var providerID: String
    public var variant: String?

    public init(providerID: String, id: String, variant: String? = nil) {
        self.providerID = providerID
        self.id = id
        self.variant = variant
    }

    /// Parses `provider/model`, where the model ID may itself contain `/` (e.g. `paraframes/openai/gpt-5`).
    public init?(string: String) {
        guard let slash = string.firstIndex(of: "/"), slash != string.startIndex else { return nil }
        let model = String(string[string.index(after: slash)...])
        guard !model.isEmpty else { return nil }
        providerID = String(string[..<slash])
        id = model
        variant = nil
    }

    public var string: String { "\(providerID)/\(id)" }

    /// Same model, whatever variant the engine filled in.
    public func sameModel(as other: EngineModelRef) -> Bool {
        id == other.id && providerID == other.providerID
    }

    private enum CodingKeys: String, CodingKey { case id, providerID, variant }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(providerID, forKey: .providerID)
        try container.encodeIfPresent(variant, forKey: .variant)
    }
}

public struct EngineLocation: Codable, Hashable, Sendable {
    public var directory: String
}

/// `GET /api/info`.
public struct EngineInfo: Codable, Sendable {
    public var version: String
    public var pid: Int
}

/// A session (`Session.Info`). Times are epoch milliseconds.
public struct EngineSession: Codable, Hashable, Sendable, Identifiable {
    public struct Time: Codable, Hashable, Sendable {
        public var created: Double
        public var updated: Double
        public var busy: Double?
        public var idle: Double?
        public var archived: Double?
    }

    public var id: String
    public var parentID: String?
    public var title: String?
    public var model: EngineModelRef?
    public var location: EngineLocation?
    public var outcome: String?
    public var cost: Double?
    public var time: Time

    public var displayTitle: String {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "New session" : trimmed
    }

    /// Running now: its latest execution started after the previous one ended.
    public var isBusy: Bool {
        guard let busy = time.busy else { return false }
        return busy > (time.idle ?? 0)
    }
}

/// `Model.Info`, reduced to what the picker needs.
public struct EngineModel: Codable, Hashable, Sendable, Identifiable {
    /// What the model reads and writes, e.g. `input: ["text", "image"]`.
    public struct Capabilities: Codable, Hashable, Sendable {
        public var input: [String]?

        public init(input: [String]?) {
            self.input = input
        }
    }

    public var id: String
    public var providerID: String
    public var name: String
    public var enabled: Bool?
    public var status: String?
    public var capabilities: Capabilities?

    public init(id: String, providerID: String, name: String, enabled: Bool? = nil, status: String? = nil, capabilities: Capabilities? = nil) {
        self.id = id
        self.providerID = providerID
        self.name = name
        self.enabled = enabled
        self.status = status
        self.capabilities = capabilities
    }

    public var ref: EngineModelRef { EngineModelRef(providerID: providerID, id: id) }

    /// True when the engine sends images to this model; nil when it does not say.
    public var acceptsImages: Bool? {
        capabilities?.input.map { inputs in inputs.contains { $0.hasPrefix("image") } }
    }
}

/// `Permission.Request`: the agent asks before doing something the rules mark `ask`.
public struct PermissionRequest: Codable, Hashable, Sendable, Identifiable {
    public struct Source: Codable, Hashable, Sendable {
        public var type: String
        public var messageID: String?
        public var id: String?
    }

    public var id: String
    public var sessionID: String
    /// What the agent wants to do, e.g. `shell`, `edit`, `read`.
    public var action: String
    /// What it applies to: commands, paths or URLs.
    public var resources: [String]
    /// Patterns the engine remembers for "Always". Absent when the answer cannot be remembered.
    public var save: [String]?
    public var message: String?
    public var metadata: JSONValue?
    public var source: Source?

    public var canAlwaysAllow: Bool { !(save ?? []).isEmpty }

    /// A sentence for the prompt, e.g. "Run a shell command".
    public var title: String {
        switch action {
        case "shell", "bash": return "Run a command"
        case "edit", "write", "patch": return "Change files"
        case "read": return "Read files"
        case "external_directory": return "Work outside this folder"
        case "webfetch": return "Fetch a web page"
        case "mcp": return "Use a connector"
        default: return "Use \(action)"
        }
    }
}

/// The three answers the engine accepts.
public enum PermissionDecision: String, Codable, Sendable {
    case once
    case always
    case reject
}

/// A failure the engine records on a message, step or execution.
public struct EngineError: Codable, Hashable, Sendable {
    public var type: String?
    public var message: String
}

/// One item of `GET /api/session/:id/message`. Kinds the app does not draw decode as `.other`.
public enum EngineMessage: Decodable, Hashable, Sendable, Identifiable {
    case user(id: String, created: Double, text: String, files: [TranscriptAttachment])
    case assistant(EngineAssistantMessage)
    case notice(id: String, created: Double, text: String)
    case shell(id: String, created: Double, command: String, output: String?)
    case idle(id: String, created: Double, outcome: String, error: EngineError?)
    case other(id: String, created: Double, type: String)

    public var id: String {
        switch self {
        case .user(let id, _, _, _), .notice(let id, _, _), .shell(let id, _, _, _), .idle(let id, _, _, _), .other(let id, _, _):
            return id
        case .assistant(let message):
            return message.id
        }
    }

    private enum Keys: String, CodingKey { case id, type, time, text, description, command, output, outcome, error, summary, status, files }
    private struct Time: Decodable { var created: Double }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let id = try container.decode(String.self, forKey: .id)
        let type = try container.decode(String.self, forKey: .type)
        let created = (try? container.decode(Time.self, forKey: .time))?.created ?? 0
        switch type {
        case "user":
            let files = (try? container.decode([EngineFile].self, forKey: .files)) ?? []
            self = .user(id: id, created: created, text: (try? container.decode(String.self, forKey: .text)) ?? "",
                         files: EngineFile.attachments(files, messageID: id))
        case "assistant":
            self = .assistant(try EngineAssistantMessage(from: decoder))
        case "synthetic", "system":
            let description = try? container.decode(String.self, forKey: .description)
            let text = (try? container.decode(String.self, forKey: .text)) ?? ""
            self = .notice(id: id, created: created, text: description ?? text)
        case "shell":
            let output = try? container.decode(JSONValue.self, forKey: .output)
            self = .shell(id: id, created: created, command: (try? container.decode(String.self, forKey: .command)) ?? "",
                          output: output?.stringValue ?? output?["text"]?.stringValue)
        case "compaction":
            let status = (try? container.decode(String.self, forKey: .status)) ?? ""
            self = .notice(id: id, created: created, text: status == "failed" ? "Summarizing the conversation failed." : "The conversation was summarized to save space.")
        case "idle":
            self = .idle(id: id, created: created, outcome: (try? container.decode(String.self, forKey: .outcome)) ?? "succeeded",
                         error: try? container.decode(EngineError.self, forKey: .error))
        default:
            self = .other(id: id, created: created, type: type)
        }
    }
}

public struct EngineAssistantMessage: Decodable, Hashable, Sendable {
    public var id: String
    public var model: EngineModelRef?
    public var content: [EngineContent]
    public var finish: String?
    public var error: EngineError?
    public var cost: Double?
    public var completed: Bool
    /// When the step started and finished, in milliseconds since 1970.
    public var createdAt: Double?
    public var completedAt: Double?

    private enum Keys: String, CodingKey { case id, model, content, finish, error, cost, time }
    private struct Time: Decodable {
        var created: Double?
        var completed: Double?
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        id = try container.decode(String.self, forKey: .id)
        model = try? container.decode(EngineModelRef.self, forKey: .model)
        content = (try? container.decode([EngineContent].self, forKey: .content)) ?? []
        finish = try? container.decode(String.self, forKey: .finish)
        error = try? container.decode(EngineError.self, forKey: .error)
        cost = try? container.decode(Double.self, forKey: .cost)
        let time = try? container.decode(Time.self, forKey: .time)
        createdAt = time?.created
        completedAt = time?.completed
        completed = time?.completed != nil
    }
}

/// One piece of an assistant message.
public enum EngineContent: Decodable, Hashable, Sendable {
    case text(String)
    case reasoning(String)
    case tool(EngineToolCall)
    case unknown(String)

    private enum Keys: String, CodingKey { case type, text }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let type = (try? container.decode(String.self, forKey: .type)) ?? ""
        switch type {
        case "text": self = .text((try? container.decode(String.self, forKey: .text)) ?? "")
        case "reasoning": self = .reasoning((try? container.decode(String.self, forKey: .text)) ?? "")
        case "tool": self = .tool(try EngineToolCall(from: decoder))
        default: self = .unknown(type)
        }
    }
}

public struct EngineToolCall: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String
    /// `streaming`, `running`, `completed` or `error`.
    public var status: String
    public var input: JSONValue?
    public var rawInput: String?
    public var content: [JSONValue]
    public var error: EngineError?

    private enum Keys: String, CodingKey { case id, name, state }
    private enum StateKeys: String, CodingKey { case status, input, content, error }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        id = try container.decode(String.self, forKey: .id)
        name = (try? container.decode(String.self, forKey: .name)) ?? "tool"
        let state = try container.nestedContainer(keyedBy: StateKeys.self, forKey: .state)
        status = (try? state.decode(String.self, forKey: .status)) ?? "running"
        let input = try? state.decode(JSONValue.self, forKey: .input)
        if case .string(let text)? = input {
            rawInput = text
            self.input = nil
        } else {
            rawInput = nil
            self.input = input
        }
        content = (try? state.decode([JSONValue].self, forKey: .content)) ?? []
        error = try? state.decode(EngineError.self, forKey: .error)
    }
}
