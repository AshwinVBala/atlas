import Foundation

// The phone side of the console's remote sessions API (`apps/seyali-admin/docs/remote-sessions.md`, "Phone API").
// Every type decodes the console's JSON as it is; unknown fields are ignored and missing optional fields default, so
// a newer console never breaks an older phone.

/// `{code, message}` of a failed turn or command, with `retryable` where the console sends it.
public struct ControllerFailure: Codable, Hashable, Sendable {
    public var code: String
    public var message: String
    public var retryable: Bool?

    public init(code: String, message: String, retryable: Bool? = nil) {
        self.code = code
        self.message = message
        self.retryable = retryable
    }
}

/// A model as the computer names it: `{providerId, modelId, variant}`.
public struct ControllerModelRef: Codable, Hashable, Sendable {
    public var providerId: String
    public var modelId: String
    public var variant: String?

    public init(providerId: String, modelId: String, variant: String? = nil) {
        self.providerId = providerId
        self.modelId = modelId
        self.variant = variant
    }
}

// MARK: Computers

/// A folder of a computer, as `GET /v1/sessions` lists it.
public struct ControllerFolder: Codable, Hashable, Sendable, Identifiable {
    public var workspaceId: String
    public var name: String
    public var active: Bool

    public var id: String { workspaceId }

    public init(workspaceId: String, name: String, active: Bool) {
        self.workspaceId = workspaceId
        self.name = name
        self.active = active
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? workspaceId
        active = try container.decodeIfPresent(Bool.self, forKey: .active) ?? false
    }
}

/// One of the member's computers.
public struct ControllerComputer: Codable, Hashable, Sendable, Identifiable {
    public enum Platform: Hashable, Sendable {
        case mac, windows, linux, other
        /// The console's "Cloud": sessions that moved there from a Mac while it was away.
        case cloud
    }

    public var computerId: String
    public var label: String
    public var platform: String?
    /// `computer` or `cloud`; older consoles leave it out.
    public var kind: String?
    public var appVersion: String?
    public var online: Bool
    public var lastSeenAt: String?
    public var supportsAccess: Bool
    public var canAnswer: Bool
    public var access: String?
    public var chosen: Bool
    /// What phones can reach now: `off`, `created` or `all`.
    public var effectiveAccess: String
    public var sessionsUpdatedAt: String?
    public var workspaces: [ControllerFolder]

    public var id: String { computerId }

    public init(computerId: String, label: String, platform: String?, online: Bool, effectiveAccess: String = "all",
                workspaces: [ControllerFolder] = [], lastSeenAt: String? = nil, kind: String? = nil) {
        self.computerId = computerId
        self.label = label
        self.platform = platform
        self.kind = kind
        self.appVersion = nil
        self.online = online
        self.lastSeenAt = lastSeenAt
        self.supportsAccess = true
        self.canAnswer = true
        self.access = effectiveAccess
        self.chosen = true
        self.effectiveAccess = effectiveAccess
        self.sessionsUpdatedAt = nil
        self.workspaces = workspaces
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        computerId = try container.decode(String.self, forKey: .computerId)
        label = try container.decodeIfPresent(String.self, forKey: .label) ?? "Computer"
        platform = try container.decodeIfPresent(String.self, forKey: .platform)
        kind = try container.decodeIfPresent(String.self, forKey: .kind)
        appVersion = try container.decodeIfPresent(String.self, forKey: .appVersion)
        online = try container.decodeIfPresent(Bool.self, forKey: .online) ?? false
        lastSeenAt = try container.decodeIfPresent(String.self, forKey: .lastSeenAt)
        supportsAccess = try container.decodeIfPresent(Bool.self, forKey: .supportsAccess) ?? false
        canAnswer = try container.decodeIfPresent(Bool.self, forKey: .canAnswer) ?? false
        access = try container.decodeIfPresent(String.self, forKey: .access)
        chosen = try container.decodeIfPresent(Bool.self, forKey: .chosen) ?? true
        effectiveAccess = try container.decodeIfPresent(String.self, forKey: .effectiveAccess) ?? "off"
        sessionsUpdatedAt = try container.decodeIfPresent(String.self, forKey: .sessionsUpdatedAt)
        workspaces = try container.decodeIfPresent([ControllerFolder].self, forKey: .workspaces) ?? []
    }

    /// True for the console's Cloud, which only continues sessions that moved there.
    public var isCloud: Bool { kind == "cloud" }

    public var platformKind: Platform {
        if isCloud { return .cloud }
        switch platform {
        case "darwin": return .mac
        case "win32": return .windows
        case "linux": return .linux
        default: return .other
        }
    }

    public var lastSeen: Date? { ControllerTime.date(lastSeenAt) }

    /// True when a new task can start here: online, not turned off by its owner or the organization, and not the Cloud,
    /// which refuses new tasks (`cloud_continues_only`).
    public var takesTasks: Bool { online && effectiveAccess != "off" && !isCloud }
}

/// A model a computer offers in one folder.
public struct ControllerInventoryModel: Codable, Hashable, Sendable, Identifiable {
    public var providerId: String
    public var modelId: String
    public var name: String

    public var id: String { providerId + "/" + modelId }
    public var ref: ControllerModelRef { ControllerModelRef(providerId: providerId, modelId: modelId) }

    public init(providerId: String, modelId: String, name: String) {
        self.providerId = providerId
        self.modelId = modelId
        self.name = name
    }
}

/// A folder with its models, from `GET /v1/remote-sessions/computers/{computerId}`.
public struct ControllerInventoryFolder: Codable, Hashable, Sendable, Identifiable {
    public var workspaceId: String
    public var name: String
    public var active: Bool
    public var engine: String?
    public var defaultModel: ControllerModelRef?
    public var models: [ControllerInventoryModel]

    public var id: String { workspaceId }

    public init(workspaceId: String, name: String, active: Bool, defaultModel: ControllerModelRef?, models: [ControllerInventoryModel]) {
        self.workspaceId = workspaceId
        self.name = name
        self.active = active
        self.engine = nil
        self.defaultModel = defaultModel
        self.models = models
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? workspaceId
        active = try container.decodeIfPresent(Bool.self, forKey: .active) ?? false
        engine = try container.decodeIfPresent(String.self, forKey: .engine)
        defaultModel = try container.decodeIfPresent(ControllerModelRef.self, forKey: .defaultModel)
        models = try container.decodeIfPresent([ControllerInventoryModel].self, forKey: .models) ?? []
    }
}

/// `GET /v1/remote-sessions/computers/{computerId}`.
public struct ControllerComputerDetail: Decodable, Hashable, Sendable {
    public var computer: ControllerComputer
    public var workspaces: [ControllerInventoryFolder]

    public init(computer: ControllerComputer, workspaces: [ControllerInventoryFolder]) {
        self.computer = computer
        self.workspaces = workspaces
    }

    /// The folder a new task starts in: the computer's active folder, else its first.
    public var defaultFolder: ControllerInventoryFolder? {
        workspaces.first(where: \.active) ?? workspaces.first
    }
}

// MARK: Pending requests

/// A permission the agent asks for.
public struct ControllerPermission: Codable, Hashable, Sendable {
    public var requestId: String
    public var title: String
    public var detail: String
    public var command: String?

    public init(requestId: String, title: String, detail: String = "", command: String? = nil) {
        self.requestId = requestId
        self.title = title
        self.detail = detail
        self.command = command
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try container.decode(String.self, forKey: .requestId)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        detail = try container.decodeIfPresent(String.self, forKey: .detail) ?? ""
        command = try container.decodeIfPresent(String.self, forKey: .command)
    }
}

public struct ControllerQuestionOption: Codable, Hashable, Sendable {
    public var label: String
    public var description: String

    public init(label: String, description: String = "") {
        self.label = label
        self.description = description
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = try container.decode(String.self, forKey: .label)
        description = try container.decodeIfPresent(String.self, forKey: .description) ?? ""
    }
}

public struct ControllerQuestion: Codable, Hashable, Sendable {
    public var header: String
    public var question: String
    public var options: [ControllerQuestionOption]
    public var multiple: Bool
    public var custom: Bool

    public init(header: String, question: String, options: [ControllerQuestionOption], multiple: Bool, custom: Bool) {
        self.header = header
        self.question = question
        self.options = options
        self.multiple = multiple
        self.custom = custom
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        header = try container.decodeIfPresent(String.self, forKey: .header) ?? ""
        question = try container.decodeIfPresent(String.self, forKey: .question) ?? ""
        options = try container.decodeIfPresent([ControllerQuestionOption].self, forKey: .options) ?? []
        multiple = try container.decodeIfPresent(Bool.self, forKey: .multiple) ?? false
        custom = try container.decodeIfPresent(Bool.self, forKey: .custom) ?? false
    }
}

/// What a session waits on the person for (the doc's `Pending`). Text only: never turned into links or run.
public enum ControllerPending: Decodable, Hashable, Sendable {
    case permission(ControllerPermission)
    case question(requestId: String, questions: [ControllerQuestion])
    case other(kind: String, requestId: String)

    private enum CodingKeys: String, CodingKey {
        case kind, requestId, questions
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        let requestId = try container.decode(String.self, forKey: .requestId)
        switch kind {
        case "permission":
            self = .permission(try ControllerPermission(from: decoder))
        case "question":
            self = .question(requestId: requestId, questions: try container.decodeIfPresent([ControllerQuestion].self, forKey: .questions) ?? [])
        default:
            self = .other(kind: kind, requestId: requestId)
        }
    }

    public var requestId: String {
        switch self {
        case .permission(let permission): return permission.requestId
        case .question(let requestId, _): return requestId
        case .other(_, let requestId): return requestId
        }
    }
}

/// The list's short form of a pending request.
public struct ControllerPendingSummary: Decodable, Hashable, Sendable {
    public var kind: String
    public var requestId: String
    public var title: String?
    public var question: String?
    public var options: [String]
    public var questionCount: Int?

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decode(String.self, forKey: .kind)
        requestId = try container.decodeIfPresent(String.self, forKey: .requestId) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title)
        question = try container.decodeIfPresent(String.self, forKey: .question)
        options = try container.decodeIfPresent([String].self, forKey: .options) ?? []
        questionCount = try container.decodeIfPresent(Int.self, forKey: .questionCount)
    }

    private enum CodingKeys: String, CodingKey {
        case kind, requestId, title, question, options, questionCount
    }

    /// One line for the session list: the permission's title or the question.
    public var line: String {
        if kind == "permission" { return title ?? "Wants to do something" }
        return question ?? title ?? ""
    }
}

// MARK: Sessions

/// What a session row shows, from its `state` and `waitingFor`.
public enum ControllerSessionStatus: String, Hashable, Sendable {
    case starting, running, needsApproval, question, idle, failed, unknown

    public var label: String {
        switch self {
        case .starting: return "Starting"
        case .running: return "Running"
        case .needsApproval: return "Needs approval"
        case .question: return "Has a question"
        case .idle: return "Idle"
        case .failed: return "Error"
        case .unknown: return "Not reported"
        }
    }

    /// True for the states that wait on the person.
    public var needsPerson: Bool { self == .needsApproval || self == .question }
}

/// One session in `GET /v1/sessions`.
public struct ControllerSession: Decodable, Hashable, Sendable, Identifiable {
    /// `sessionRef`, or `command:<commandId>` while a new session starts.
    public var key: String
    public var sessionRef: String?
    public var computerId: String
    public var computerLabel: String?
    public var workspaceId: String?
    public var workspaceName: String?
    public var sessionId: String?
    public var title: String
    /// `remote` (a phone started it) or `local`.
    public var origin: String
    /// `reachable`, `connecting` or `attachable`.
    public var reach: String
    public var commandId: String?
    /// `starting`, `running`, `waiting`, `idle`, `error` or `unknown`.
    public var state: String
    public var waitingFor: String?
    public var pending: ControllerPendingSummary?
    public var pendingDetail: ControllerPending?
    public var latestStep: String?
    public var preview: String?
    public var error: ControllerFailure?
    public var updatedAt: String?

    public var id: String { key }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = try container.decode(String.self, forKey: .key)
        sessionRef = try container.decodeIfPresent(String.self, forKey: .sessionRef)
        computerId = try container.decode(String.self, forKey: .computerId)
        computerLabel = try container.decodeIfPresent(String.self, forKey: .computerLabel)
        workspaceId = try container.decodeIfPresent(String.self, forKey: .workspaceId)
        workspaceName = try container.decodeIfPresent(String.self, forKey: .workspaceName)
        sessionId = try container.decodeIfPresent(String.self, forKey: .sessionId)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        origin = try container.decodeIfPresent(String.self, forKey: .origin) ?? "remote"
        reach = try container.decodeIfPresent(String.self, forKey: .reach) ?? "reachable"
        commandId = try container.decodeIfPresent(String.self, forKey: .commandId)
        state = try container.decodeIfPresent(String.self, forKey: .state) ?? "unknown"
        waitingFor = try container.decodeIfPresent(String.self, forKey: .waitingFor)
        pending = try container.decodeIfPresent(ControllerPendingSummary.self, forKey: .pending)
        pendingDetail = try container.decodeIfPresent(ControllerPending.self, forKey: .pendingDetail)
        latestStep = try container.decodeIfPresent(String.self, forKey: .latestStep)
        preview = try container.decodeIfPresent(String.self, forKey: .preview)
        error = try container.decodeIfPresent(ControllerFailure.self, forKey: .error)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    private enum CodingKeys: String, CodingKey {
        case key, sessionRef, computerId, computerLabel, workspaceId, workspaceName, sessionId, title, origin, reach, commandId,
             state, waitingFor, pending, pendingDetail, latestStep, preview, error, updatedAt
    }

    public var status: ControllerSessionStatus {
        switch state {
        case "starting": return .starting
        case "running": return .running
        case "waiting": return waitingFor == "question" ? .question : .needsApproval
        case "idle": return .idle
        case "error": return .failed
        default: return .unknown
        }
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Untitled task" : trimmed
    }

    public var updated: Date? { ControllerTime.date(updatedAt) }

    /// The permission waiting for an answer, when there is one.
    public var permission: ControllerPermission? {
        if case .permission(let permission) = pendingDetail { return permission }
        return nil
    }

    /// True when read, send, stop and answer work without attaching first.
    public var isReachable: Bool { reach == "reachable" && sessionRef != nil }
}

/// `GET /v1/sessions`, and the stream's `snapshot`.
public struct ControllerSessionList: Decodable, Hashable, Sendable {
    public var ceiling: String?
    public var optIn: Bool?
    public var computers: [ControllerComputer]
    public var sessions: [ControllerSession]

    public init(computers: [ControllerComputer], sessions: [ControllerSession]) {
        self.ceiling = nil
        self.optIn = nil
        self.computers = computers
        self.sessions = sessions
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ceiling = try container.decodeIfPresent(String.self, forKey: .ceiling)
        optIn = try container.decodeIfPresent(Bool.self, forKey: .optIn)
        computers = try container.decodeIfPresent([ControllerComputer].self, forKey: .computers) ?? []
        sessions = try container.decodeIfPresent([ControllerSession].self, forKey: .sessions) ?? []
    }

    private enum CodingKeys: String, CodingKey {
        case ceiling, optIn, computers, sessions
    }
}

// MARK: Transcripts

/// A tool call, from a message's `toolCalls` or a `tool` part.
public struct ControllerToolCall: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var status: String?
    public var title: String?
    public var input: String?
    public var output: String?
    public var error: String?
    public var truncated: Bool
    public var startedAt: Double?
    public var endedAt: Double?

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? "tool"
        status = try container.decodeIfPresent(String.self, forKey: .status)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        input = try container.decodeIfPresent(String.self, forKey: .input)
        output = try container.decodeIfPresent(String.self, forKey: .output)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        startedAt = try container.decodeIfPresent(Double.self, forKey: .startedAt)
        endedAt = try container.decodeIfPresent(Double.self, forKey: .endedAt)
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, status, title, input, output, error, truncated, startedAt, endedAt
    }
}

/// One step of a message, in the order the computer recorded it.
public enum ControllerPart: Decodable, Hashable, Sendable {
    case text(String)
    case reasoning(String)
    case tool(ControllerToolCall)
    /// An image attached to the person's message. Only its type, name and size travel; the bytes stay on the computer.
    case image(mime: String, name: String?, bytes: Int?)
    case unknown

    private enum CodingKeys: String, CodingKey {
        case type, text, mime, name, bytes
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decodeIfPresent(String.self, forKey: .type) ?? ""
        switch type {
        case "text": self = .text(try container.decodeIfPresent(String.self, forKey: .text) ?? "")
        case "reasoning": self = .reasoning(try container.decodeIfPresent(String.self, forKey: .text) ?? "")
        case "tool": self = .tool(try ControllerToolCall(from: decoder))
        case "image":
            self = .image(mime: try container.decodeIfPresent(String.self, forKey: .mime) ?? "image",
                          name: try container.decodeIfPresent(String.self, forKey: .name),
                          bytes: try container.decodeIfPresent(Int.self, forKey: .bytes))
        default: self = .unknown
        }
    }
}

public struct ControllerMessage: Decodable, Hashable, Sendable, Identifiable {
    public var id: String
    /// `user` or `assistant`.
    public var role: String
    /// Milliseconds since 1970.
    public var createdAt: Double?
    public var completedAt: Double?
    public var text: String
    public var truncated: Bool
    public var toolCalls: [ControllerToolCall]
    public var error: ControllerFailure?
    public var parts: [ControllerPart]?

    public init(id: String, role: String, text: String, createdAt: Double? = nil) {
        self.id = id
        self.role = role
        self.createdAt = createdAt
        self.completedAt = nil
        self.text = text
        self.truncated = false
        self.toolCalls = []
        self.error = nil
        self.parts = nil
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        role = try container.decodeIfPresent(String.self, forKey: .role) ?? "assistant"
        createdAt = try container.decodeIfPresent(Double.self, forKey: .createdAt)
        completedAt = try container.decodeIfPresent(Double.self, forKey: .completedAt)
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        toolCalls = try container.decodeIfPresent([ControllerToolCall].self, forKey: .toolCalls) ?? []
        error = try container.decodeIfPresent(ControllerFailure.self, forKey: .error)
        parts = try container.decodeIfPresent([ControllerPart].self, forKey: .parts)
    }

    private enum CodingKeys: String, CodingKey {
        case id, role, createdAt, completedAt, text, truncated, toolCalls, error, parts
    }
}

/// A page of a transcript (the doc's `ReadResult`). Messages are oldest first.
public struct ControllerReadResult: Decodable, Hashable, Sendable {
    public var title: String?
    /// `running`, `waiting`, `idle` or `error`.
    public var status: String
    public var waitingFor: String?
    public var lastError: ControllerFailure?
    public var messageCount: Int
    public var from: String
    public var messages: [ControllerMessage]
    /// The cursor of the next (older, for `from: end`) page, or nil at the start.
    public var nextCursor: String?
    public var historyScope: String?
    public var pending: ControllerPending?
    public var pendingItems: [ControllerPending]

    public init(status: String, messages: [ControllerMessage], nextCursor: String? = nil) {
        self.title = nil
        self.status = status
        self.waitingFor = nil
        self.lastError = nil
        self.messageCount = messages.count
        self.from = "end"
        self.messages = messages
        self.nextCursor = nextCursor
        self.historyScope = nil
        self.pending = nil
        self.pendingItems = []
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        waitingFor = try container.decodeIfPresent(String.self, forKey: .waitingFor)
        lastError = try container.decodeIfPresent(ControllerFailure.self, forKey: .lastError)
        messages = try container.decodeIfPresent([ControllerMessage].self, forKey: .messages) ?? []
        messageCount = try container.decodeIfPresent(Int.self, forKey: .messageCount) ?? messages.count
        from = try container.decodeIfPresent(String.self, forKey: .from) ?? "end"
        nextCursor = try container.decodeIfPresent(String.self, forKey: .nextCursor)
        historyScope = try container.decodeIfPresent(String.self, forKey: .historyScope)
        pending = try container.decodeIfPresent(ControllerPending.self, forKey: .pending)
        pendingItems = try container.decodeIfPresent([ControllerPending].self, forKey: .pendingItems) ?? []
    }

    private enum CodingKeys: String, CodingKey {
        case title, status, waitingFor, lastError, messageCount, from, messages, nextCursor, historyScope, pending, pendingItems
    }
}

/// `GET /v1/remote-sessions/tail/{sessionRef}`.
public struct ControllerTail: Decodable, Hashable, Sendable {
    public var sessionRef: String
    public var tail: ControllerReadResult?
    public var updatedAt: Double?
    public var expiresAt: Double?
}

// MARK: Commands and requests

/// A command view: the answer to create, attach and `GET /v1/remote-sessions/commands/{commandId}`.
public struct ControllerCommand: Decodable, Hashable, Sendable {
    public var commandId: String
    /// `create` or `attach`.
    public var kind: String
    /// `queued`, `started`, `attached` or `failed`.
    public var state: String
    public var computerId: String
    public var workspaceId: String?
    public var sessionId: String?
    public var sessionRef: String?
    public var expiresAt: String?
    public var error: ControllerFailure?

    public var isFailed: Bool { state == "failed" }
    public var isDelivered: Bool { state == "started" || state == "attached" }
}

/// Where "Open on this iPhone" is, as the session screen shows it.
public enum ControllerAttachState: Hashable, Sendable {
    case idle
    /// The console is asking the computer.
    case opening
    /// The computer has not answered yet; the phone keeps waiting for it.
    case waiting
    case opened(sessionRef: String?)
    /// The console's message.
    case failed(String)

    static let unlisted = "This session can't be opened from here. Pull to refresh the list and try again."
    static let refused = "The computer couldn't open this session."

    public var isBusy: Bool { self == .opening || self == .waiting }

    public var failure: String? {
        if case .failed(let message) = self { return message }
        return nil
    }
}

/// The answer to read, send, stop and answer, and to `GET /v1/remote-sessions/requests/{requestId}`.
public struct ControllerRequestResult: Decodable, Hashable, Sendable {
    /// `pending`, `done` (read), `sent`, `stopped`, `answered` or `failed`.
    public var state: String
    public var requestId: String
    public var commandId: String?
    public var sessionRef: String?
    public var action: String
    /// The transcript page of a finished read.
    public var page: ControllerReadResult?
    public var messageId: String?
    public var alreadyPresent: Bool?
    public var stopped: Bool?
    public var reason: String?
    public var answeredRequestId: String?
    public var alreadyAnswered: Bool?
    /// Set when the computer failed the request: the doc sends `error` as a code string here, with `message`.
    public var failure: ControllerFailure?

    private enum CodingKeys: String, CodingKey {
        case state, requestId, commandId, sessionRef, action, messageId, alreadyPresent, stopped, reason, answeredRequestId,
             alreadyAnswered, error, message, retryable
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = try container.decode(String.self, forKey: .state)
        requestId = try container.decodeIfPresent(String.self, forKey: .requestId) ?? ""
        commandId = try container.decodeIfPresent(String.self, forKey: .commandId)
        sessionRef = try container.decodeIfPresent(String.self, forKey: .sessionRef)
        action = try container.decodeIfPresent(String.self, forKey: .action) ?? ""
        messageId = try container.decodeIfPresent(String.self, forKey: .messageId)
        alreadyPresent = try container.decodeIfPresent(Bool.self, forKey: .alreadyPresent)
        stopped = try container.decodeIfPresent(Bool.self, forKey: .stopped)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
        answeredRequestId = try container.decodeIfPresent(String.self, forKey: .answeredRequestId)
        alreadyAnswered = try container.decodeIfPresent(Bool.self, forKey: .alreadyAnswered)
        page = state == "done" ? try ControllerReadResult(from: decoder) : nil
        if state == "failed" {
            let code = try container.decodeIfPresent(String.self, forKey: .error) ?? "failed"
            let message = try container.decodeIfPresent(String.self, forKey: .message) ?? "The computer couldn't do that."
            failure = ControllerFailure(code: code, message: message, retryable: try container.decodeIfPresent(Bool.self, forKey: .retryable))
        } else {
            failure = nil
        }
    }

    public var isPending: Bool { state == "pending" }
}

/// The stream's `request` event.
public struct ControllerRequestEvent: Decodable, Hashable, Sendable {
    public var requestId: String
    public var commandId: String?
    public var sessionRef: String?
    public var action: String
    public var state: String
}

// MARK: Push

public struct ControllerPushDevice: Decodable, Hashable, Sendable, Identifiable {
    public var id: String
    public var platform: String
    /// `sandbox` or `production`.
    public var environment: String
    public var name: String
    public var enabled: Bool
    public var tokenSuffix: String
    public var createdAt: Double?
    public var updatedAt: Double?
}

struct ControllerDeviceEnvelope: Decodable {
    var device: ControllerPushDevice
}

struct ControllerDeviceList: Decodable {
    var devices: [ControllerPushDevice]
}

/// What a notification tells the phone: only opaque ids and the kind, never what the session says.
public struct ControllerPushPayload: Hashable, Sendable {
    public enum Kind: String, Sendable {
        case permission, question, finished, failed, test, other
    }

    public var sessionRef: String?
    public var computerId: String?
    public var kind: Kind

    public init(sessionRef: String?, computerId: String?, kind: Kind) {
        self.sessionRef = sessionRef
        self.computerId = computerId
        self.kind = kind
    }

    /// Reads a notification's `userInfo`. Returns nil for a notification that is not from the console.
    public init?(userInfo: [AnyHashable: Any]) {
        guard let kind = userInfo["kind"] as? String else { return nil }
        let ref = userInfo["sessionRef"] as? String
        self.sessionRef = ref.flatMap { $0.hasPrefix("srf_") ? $0 : nil }
        self.computerId = userInfo["computerId"] as? String
        self.kind = Kind(rawValue: kind) ?? .other
    }
}

// MARK: Times

public enum ControllerTime {
    /// Parses the console's ISO 8601 times, with or without fractional seconds.
    public static func date(_ text: String?) -> Date? {
        guard let text = text, !text.isEmpty else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }

    /// "now", "5m ago", "3h ago", "2d ago".
    public static func ago(_ date: Date?, now: Date = Date()) -> String {
        guard let date = date else { return "" }
        let seconds = now.timeIntervalSince(date)
        if seconds < 45 { return "now" }
        return ChatTurn.relativeAge(of: date.timeIntervalSince1970 * 1000, now: now.timeIntervalSince1970 * 1000) + " ago"
    }
}
