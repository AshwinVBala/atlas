import Foundation

// The console's remote-session runner API (`apps/seyali-admin/docs/remote-sessions.md`, "Computer API"), as this Mac
// speaks it. Field names, nullability and limits follow the console's schemas exactly: a required nullable field is
// sent as `null`, an optional one is left out. Unknown fields in answers are ignored.

/// What other devices may reach on this Mac: nothing, only sessions a phone started, or also sessions started here
/// once a phone attaches to one.
public enum RunnerAccess: String, Codable, Sendable, CaseIterable {
    case off
    case created
    case all

    var rank: Int {
        switch self {
        case .off: return 0
        case .created: return 1
        case .all: return 2
        }
    }

    /// The narrower of the two.
    public func narrowed(to other: RunnerAccess) -> RunnerAccess {
        rank <= other.rank ? self : other
    }
}

/// The organization's policy, repeated on every work poll and session report: the most an owner may allow, and
/// whether a computer whose owner never chose allows nothing.
public struct RunnerAccessPolicy: Equatable, Sendable, Decodable {
    public var ceiling: RunnerAccess
    public var optIn: Bool

    public init(ceiling: RunnerAccess, optIn: Bool) {
        self.ceiling = ceiling
        self.optIn = optIn
    }

    private enum Keys: String, CodingKey { case ceiling, optIn }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        // A ceiling this app does not know is treated as the narrowest.
        ceiling = (try? container.decode(String.self, forKey: .ceiling)).flatMap(RunnerAccess.init(rawValue:)) ?? .off
        optIn = (try? container.decodeIfPresent(Bool.self, forKey: .optIn)) ?? false
    }

    /// The access in force: the owner's choice, or what applies when they never chose, narrowed to the ceiling.
    /// Without a policy only sessions a phone started can be reached. `all` also needs the console to have accepted
    /// `remote_session_access_v1`.
    public static func effective(choice: RunnerAccess?, policy: RunnerAccessPolicy?, accessCapable: Bool = true) -> RunnerAccess {
        if choice == .off { return .off }
        let base = choice ?? (policy?.optIn == true ? .off : .created)
        let narrowed = base.narrowed(to: policy?.ceiling ?? .created)
        return narrowed == .all && !accessCapable ? .created : narrowed
    }
}

// MARK: Registration

/// `POST /v1/session-runners/token`.
public struct RunnerRegistration: Codable, Equatable, Sendable {
    /// What the native Mac runner can do. It never runs scheduled Automations.
    public static let capabilities = [
        "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1",
        "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1",
    ]

    public var runnerId: String
    public var protocolVersion: Int
    public var supportedExecutionTargets: [String]
    public var capabilities: [String]
    public var appVersion: String
    public var platform: String
    public var concurrency: Int

    public init(runnerId: String, appVersion: String) {
        self.runnerId = runnerId
        protocolVersion = 1
        supportedExecutionTargets = ["desktop"]
        capabilities = RunnerRegistration.capabilities
        self.appVersion = appVersion
        platform = "darwin"
        concurrency = 1
    }

    /// A new runner id for this Mac: `mac-` and a random UUID, kept in the app's settings.
    public static func newRunnerId() -> String {
        "mac-" + UUID().uuidString.lowercased()
    }
}

/// The answer to a token request. The token lasts one hour and is opaque.
public struct RunnerTokenGrant: Decodable, Equatable, Sendable {
    public var token: String
    /// Epoch milliseconds.
    public var expiresAt: Int64
    public var eventsPath: String?
}

/// What a client may read from a runner token: its first segment is base64url JSON.
public struct RunnerTokenClaims: Decodable, Equatable, Sendable {
    /// The base URL the token is bound to.
    public var a: String?
    /// The organization and member, used only to keep one journal per account.
    public var o: String?
    public var m: String?
    /// Runner id.
    public var r: String?
    /// Accepted capabilities.
    public var c: [String]?

    public static func read(_ token: String) -> RunnerTokenClaims? {
        guard let first = token.split(separator: ".").first else { return nil }
        var text = first.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while text.count % 4 != 0 { text += "=" }
        guard let data = Data(base64Encoded: text) else { return nil }
        return try? JSONDecoder().decode(RunnerTokenClaims.self, from: data)
    }
}

// MARK: Work

/// `GET /v1/automation-runner/work`.
public struct RunnerWork: Decodable, Sendable {
    public var items: [RunnerWorkItem]
    public var sessionAccess: RunnerAccessPolicy?

    private enum Keys: String, CodingKey { case items, sessionAccess }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        items = (try? container.decode([RunnerWorkItem].self, forKey: .items)) ?? []
        sessionAccess = try? container.decodeIfPresent(RunnerAccessPolicy.self, forKey: .sessionAccess)
    }
}

/// One item of the work list. Kinds this runner does not know are ignored.
public struct RunnerWorkItem: Decodable, Hashable, Sendable {
    public var kind: String
    public var commandId: String?
    public var requestId: String?

    public var isCommand: Bool { (kind == "remote_session_create" || kind == "remote_session_attach") && commandId != nil }
    public var isRequest: Bool { kind == "remote_session_request" && requestId != nil }
}

// MARK: Commands

/// `{providerId, modelId, variant}`. The console names its own models with provider `lpr_seyali`.
public struct RunnerModel: Codable, Hashable, Sendable {
    public var providerId: String
    public var modelId: String
    public var variant: String?

    public init(providerId: String, modelId: String, variant: String? = nil) {
        self.providerId = providerId
        self.modelId = modelId
        self.variant = variant
    }
}

/// A claimed command: start a session with a first prompt, or attach to one that was started on this Mac.
public struct RunnerCommand: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case create = "remote_session_create"
        case attach = "remote_session_attach"
    }

    public var commandId: String
    public var kind: Kind
    public var title: String
    public var prompt: String?
    public var model: RunnerModel?
    /// Epoch milliseconds.
    public var expiresAt: Int64
    public var workspaceId: String?
    /// Attach only.
    public var sessionId: String?

    public init(commandId: String, kind: Kind, title: String, prompt: String?, model: RunnerModel?, expiresAt: Int64,
                workspaceId: String?, sessionId: String? = nil) {
        self.commandId = commandId
        self.kind = kind
        self.title = title
        self.prompt = prompt
        self.model = model
        self.expiresAt = expiresAt
        self.workspaceId = workspaceId
        self.sessionId = sessionId
    }
}

/// `{assignment}` of a command claim.
struct RunnerCommandClaim: Decodable {
    var assignment: RunnerCommand
}

/// The local session a delivered command holds.
public struct RunnerReceipt: Codable, Hashable, Sendable {
    public var sessionId: String
    public var workspaceId: String

    public init(sessionId: String, workspaceId: String) {
        self.sessionId = sessionId
        self.workspaceId = workspaceId
    }
}

/// `{code, message}`: a failed command, request or turn. The console takes a code of at most 60 characters and a
/// message of 1 to 2000.
public struct RunnerError: Codable, Hashable, Sendable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        let trimmedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        self.code = String((trimmedCode.isEmpty ? "execution_failed" : trimmedCode).prefix(60))
        self.message = String((trimmedMessage.isEmpty ? "Something went wrong on the computer." : trimmedMessage).prefix(2000))
    }
}

/// `POST /v1/remote-session-commands/{id}/complete`.
public enum RunnerCompletion: Codable, Hashable, Sendable {
    case delivered(RunnerReceipt)
    case failed(RunnerError)

    private enum Keys: String, CodingKey { case status, sessionId, workspaceId, error }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        if try container.decode(String.self, forKey: .status) == "delivered" {
            self = .delivered(RunnerReceipt(sessionId: try container.decode(String.self, forKey: .sessionId),
                                            workspaceId: try container.decode(String.self, forKey: .workspaceId)))
        } else {
            self = .failed(try container.decode(RunnerError.self, forKey: .error))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .delivered(let receipt):
            try container.encode("delivered", forKey: .status)
            try container.encode(receipt.sessionId, forKey: .sessionId)
            try container.encode(receipt.workspaceId, forKey: .workspaceId)
        case .failed(let error):
            try container.encode("failed", forKey: .status)
            try container.encode(error, forKey: .error)
        }
    }

    public var error: RunnerError? {
        if case .failed(let error) = self { return error }
        return nil
    }
}

// MARK: Session state

public enum RunnerStatus: String, Codable, Hashable, Sendable {
    case running
    case waiting
    case idle
    case error
}

public enum RunnerWaitingFor: String, Codable, Hashable, Sendable {
    case permission
    case question
}

public struct RunnerQuestionOption: Codable, Hashable, Sendable {
    public var label: String
    public var description: String

    public init(label: String, description: String = "") {
        self.label = label
        self.description = description
    }
}

public struct RunnerQuestion: Codable, Hashable, Sendable {
    public var header: String
    public var question: String
    public var options: [RunnerQuestionOption]
    public var multiple: Bool
    public var custom: Bool

    public init(header: String, question: String, options: [RunnerQuestionOption], multiple: Bool, custom: Bool) {
        self.header = header
        self.question = question
        self.options = options
        self.multiple = multiple
        self.custom = custom
    }
}

/// What a session waits on the person for. Text only.
public enum RunnerPending: Codable, Hashable, Sendable {
    case permission(requestId: String, title: String, detail: String, command: String?)
    case question(requestId: String, questions: [RunnerQuestion])

    public var requestId: String {
        switch self {
        case .permission(let id, _, _, _), .question(let id, _): return id
        }
    }

    public var kind: RunnerWaitingFor {
        switch self {
        case .permission: return .permission
        case .question: return .question
        }
    }

    private enum Keys: String, CodingKey { case kind, requestId, title, detail, command, questions }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let requestId = try container.decode(String.self, forKey: .requestId)
        if try container.decode(String.self, forKey: .kind) == "permission" {
            self = .permission(requestId: requestId, title: try container.decode(String.self, forKey: .title),
                               detail: (try? container.decode(String.self, forKey: .detail)) ?? "",
                               command: try container.decodeIfPresent(String.self, forKey: .command))
        } else {
            self = .question(requestId: requestId, questions: try container.decode([RunnerQuestion].self, forKey: .questions))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .permission(let requestId, let title, let detail, let command):
            try container.encode("permission", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(title, forKey: .title)
            try container.encode(detail, forKey: .detail)
            try container.encodeIfPresent(command, forKey: .command)
        case .question(let requestId, let questions):
            try container.encode("question", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(questions, forKey: .questions)
        }
    }
}

/// `POST /v1/remote-session-commands/{id}/session` without its tail: how a held session is doing.
public struct RunnerProgress: Codable, Hashable, Sendable {
    public var status: RunnerStatus
    public var waitingFor: RunnerWaitingFor?
    public var engine: String?
    public var model: RunnerModel?
    /// Only on `idle`: the last answer, at most 20 000 characters.
    public var finalText: String?
    public var error: RunnerError?
    public var messageCount: Int?
    /// What the agent does now, in words, at most 240 characters.
    public var latestStep: String?
    public var pending: RunnerPending?
    /// Epoch milliseconds. Never goes backwards for one command.
    public var observedAt: Int64

    public init(status: RunnerStatus, waitingFor: RunnerWaitingFor? = nil, engine: String? = nil, model: RunnerModel? = nil,
                finalText: String? = nil, error: RunnerError? = nil, messageCount: Int? = nil, latestStep: String? = nil,
                pending: RunnerPending? = nil, observedAt: Int64) {
        self.status = status
        self.waitingFor = waitingFor
        self.engine = engine
        self.model = model
        self.finalText = finalText
        self.error = error
        self.messageCount = messageCount
        self.latestStep = latestStep
        self.pending = pending
        self.observedAt = observedAt
    }

    enum Keys: String, CodingKey { case status, waitingFor, engine, model, finalText, error, messageCount, latestStep, pending, observedAt, tail }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        status = try container.decode(RunnerStatus.self, forKey: .status)
        waitingFor = try container.decodeIfPresent(RunnerWaitingFor.self, forKey: .waitingFor)
        engine = try container.decodeIfPresent(String.self, forKey: .engine)
        model = try container.decodeIfPresent(RunnerModel.self, forKey: .model)
        finalText = try container.decodeIfPresent(String.self, forKey: .finalText)
        error = try container.decodeIfPresent(RunnerError.self, forKey: .error)
        messageCount = try container.decodeIfPresent(Int.self, forKey: .messageCount)
        latestStep = try container.decodeIfPresent(String.self, forKey: .latestStep)
        pending = try container.decodeIfPresent(RunnerPending.self, forKey: .pending)
        observedAt = try container.decode(Int64.self, forKey: .observedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try encodeFields(into: &container)
    }

    func encodeFields(into container: inout KeyedEncodingContainer<Keys>) throws {
        try container.encode(status, forKey: .status)
        try container.encode(waitingFor, forKey: .waitingFor)
        try container.encodeIfPresent(engine, forKey: .engine)
        try container.encode(model, forKey: .model)
        try container.encodeIfPresent(finalText, forKey: .finalText)
        try container.encode(error, forKey: .error)
        try container.encodeIfPresent(messageCount, forKey: .messageCount)
        try container.encode(latestStep, forKey: .latestStep)
        try container.encode(pending, forKey: .pending)
        try container.encode(observedAt, forKey: .observedAt)
    }

    /// Same report apart from when it was observed.
    public func sameObservation(as other: RunnerProgress?) -> Bool {
        guard var other = other else { return false }
        other.observedAt = observedAt
        return other == self
    }
}

/// The body of a progress report: the progress and, when it could be read, the newest transcript page.
public struct RunnerProgressReport: Encodable, Sendable {
    public var progress: RunnerProgress
    public var tail: RunnerReadResult?

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: RunnerProgress.Keys.self)
        try progress.encodeFields(into: &container)
        if let tail = tail {
            var adjusted = tail
            adjusted.messageCount = max(tail.messageCount, progress.messageCount ?? 0)
            try container.encode(adjusted, forKey: .tail)
        }
    }
}

// MARK: Transcript

public struct RunnerToolCall: Codable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var status: String?
    public var input: String?
    public var output: String?
    public var error: String?
    public var truncated: Bool

    private enum Keys: String, CodingKey { case id, name, status, input, output, error, truncated }

    public init(id: String, name: String, status: String?, input: String?, output: String?, error: String?, truncated: Bool) {
        self.id = id
        self.name = name
        self.status = status
        self.input = input
        self.output = output
        self.error = error
        self.truncated = truncated
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(id, forKey: .id)
        try container.encode(name, forKey: .name)
        try container.encode(status, forKey: .status)
        try container.encode(input, forKey: .input)
        try container.encode(output, forKey: .output)
        try container.encode(error, forKey: .error)
        try container.encode(truncated, forKey: .truncated)
    }
}

/// One step of a message, in order.
public enum RunnerTranscriptPart: Codable, Hashable, Sendable {
    case text(String)
    case reasoning(String)
    case tool(RunnerToolCall, title: String?)
    /// An image the person attached: its type, name and size only. The bytes stay on the computer.
    case image(mime: String, name: String?, bytes: Int?)

    private enum Keys: String, CodingKey { case type, text, title, mime, name, bytes }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        switch try container.decode(String.self, forKey: .type) {
        case "text": self = .text(try container.decode(String.self, forKey: .text))
        case "reasoning": self = .reasoning(try container.decode(String.self, forKey: .text))
        case "image": self = .image(mime: try container.decode(String.self, forKey: .mime), name: try container.decodeIfPresent(String.self, forKey: .name),
                                    bytes: try container.decodeIfPresent(Int.self, forKey: .bytes))
        default: self = .tool(try RunnerToolCall(from: decoder), title: try container.decodeIfPresent(String.self, forKey: .title))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .text(let text):
            try container.encode("text", forKey: .type)
            try container.encode(text, forKey: .text)
        case .reasoning(let text):
            try container.encode("reasoning", forKey: .type)
            try container.encode(text, forKey: .text)
        case .tool(let call, let title):
            try container.encode("tool", forKey: .type)
            try container.encodeIfPresent(title, forKey: .title)
            try call.encode(to: encoder)
        case .image(let mime, let name, let bytes):
            try container.encode("image", forKey: .type)
            try container.encode(mime, forKey: .mime)
            try container.encodeIfPresent(name, forKey: .name)
            try container.encodeIfPresent(bytes, forKey: .bytes)
        }
    }
}

public struct RunnerTranscriptMessage: Codable, Hashable, Sendable {
    public enum Role: String, Codable, Sendable {
        case user
        case assistant
    }

    public var id: String
    public var role: Role
    public var createdAt: Int64?
    public var text: String
    public var truncated: Bool
    public var toolCalls: [RunnerToolCall]
    public var error: RunnerError?
    public var parts: [RunnerTranscriptPart]?
    public var completedAt: Int64?

    private enum Keys: String, CodingKey { case id, role, createdAt, text, truncated, toolCalls, error, parts, completedAt }

    public init(id: String, role: Role, createdAt: Int64?, text: String, truncated: Bool, toolCalls: [RunnerToolCall],
                error: RunnerError?, parts: [RunnerTranscriptPart]?, completedAt: Int64?) {
        self.id = id
        self.role = role
        self.createdAt = createdAt
        self.text = text
        self.truncated = truncated
        self.toolCalls = toolCalls
        self.error = error
        self.parts = parts
        self.completedAt = completedAt
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(id, forKey: .id)
        try container.encode(role, forKey: .role)
        try container.encode(createdAt, forKey: .createdAt)
        try container.encode(text, forKey: .text)
        try container.encode(truncated, forKey: .truncated)
        try container.encode(toolCalls, forKey: .toolCalls)
        try container.encode(error, forKey: .error)
        try container.encodeIfPresent(parts, forKey: .parts)
        try container.encodeIfPresent(completedAt, forKey: .completedAt)
    }
}

/// A transcript page: what `read` answers and what a progress report carries as its tail.
public struct RunnerReadResult: Codable, Hashable, Sendable {
    public var title: String?
    public var status: RunnerStatus
    public var waitingFor: RunnerWaitingFor?
    public var lastError: RunnerError?
    public var messageCount: Int
    /// `start` or `end`.
    public var from: String
    /// Oldest first.
    public var messages: [RunnerTranscriptMessage]
    public var nextCursor: String?
    /// `full`, or `context` when only the newest part of the session could be read.
    public var historyScope: String?
    public var pending: RunnerPending?
    public var pendingItems: [RunnerPending]?

    private enum Keys: String, CodingKey { case title, status, waitingFor, lastError, messageCount, from, messages, nextCursor, historyScope, pending, pendingItems }

    public init(title: String?, status: RunnerStatus, waitingFor: RunnerWaitingFor?, lastError: RunnerError?, messageCount: Int,
                from: String, messages: [RunnerTranscriptMessage], nextCursor: String?, historyScope: String? = nil,
                pending: RunnerPending? = nil, pendingItems: [RunnerPending]? = nil) {
        self.title = title
        self.status = status
        self.waitingFor = waitingFor
        self.lastError = lastError
        self.messageCount = messageCount
        self.from = from
        self.messages = messages
        self.nextCursor = nextCursor
        self.historyScope = historyScope
        self.pending = pending
        self.pendingItems = pendingItems
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(title, forKey: .title)
        try container.encode(status, forKey: .status)
        try container.encode(waitingFor, forKey: .waitingFor)
        try container.encode(lastError, forKey: .lastError)
        try container.encode(messageCount, forKey: .messageCount)
        try container.encode(from, forKey: .from)
        try container.encode(messages, forKey: .messages)
        try container.encode(nextCursor, forKey: .nextCursor)
        try container.encodeIfPresent(historyScope, forKey: .historyScope)
        try container.encodeIfPresent(pending, forKey: .pending)
        try container.encodeIfPresent(pendingItems, forKey: .pendingItems)
    }
}

// MARK: Requests

public struct RunnerReadInput: Codable, Hashable, Sendable {
    /// `start` or `end`.
    public var from: String
    public var cursor: String?
    public var limit: Int

    public init(from: String = "end", cursor: String? = nil, limit: Int = 30) {
        self.from = from
        self.cursor = cursor
        self.limit = limit
    }

    private enum Keys: String, CodingKey { case from, cursor, limit }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(from, forKey: .from)
        try container.encode(cursor, forKey: .cursor)
        try container.encode(limit, forKey: .limit)
    }
}

public struct RunnerSendInput: Codable, Hashable, Sendable {
    public var prompt: String
    public var messageId: String?
    public var model: RunnerModel?

    public init(prompt: String, messageId: String?, model: RunnerModel?) {
        self.prompt = prompt
        self.messageId = messageId
        self.model = model
    }

    private enum Keys: String, CodingKey { case prompt, messageId, model }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(prompt, forKey: .prompt)
        try container.encode(messageId, forKey: .messageId)
        try container.encode(model, forKey: .model)
    }
}

/// The person's answer. A phone never approves "always".
public enum RunnerAnswer: Codable, Hashable, Sendable {
    case permission(requestId: String, decision: String)
    case question(requestId: String, answers: [[String]])
    case dismiss(requestId: String)

    public var requestId: String {
        switch self {
        case .permission(let id, _), .question(let id, _), .dismiss(let id): return id
        }
    }

    private enum Keys: String, CodingKey { case kind, requestId, decision, answers }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let requestId = try container.decode(String.self, forKey: .requestId)
        switch try container.decode(String.self, forKey: .kind) {
        case "permission": self = .permission(requestId: requestId, decision: try container.decode(String.self, forKey: .decision))
        case "question": self = .question(requestId: requestId, answers: try container.decode([[String]].self, forKey: .answers))
        default: self = .dismiss(requestId: requestId)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .permission(let requestId, let decision):
            try container.encode("permission", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(decision, forKey: .decision)
        case .question(let requestId, let answers):
            try container.encode("question", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(answers, forKey: .answers)
        case .dismiss(let requestId):
            try container.encode("dismiss", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
        }
    }
}

/// What a request asks of a held session.
public enum RunnerCall: Hashable, Sendable {
    case read(RunnerReadInput)
    case send(RunnerSendInput)
    /// Stop the turn whose user message is this one, or the last one this Mac sent.
    case stop(messageId: String?)
    case answer(RunnerAnswer)

    public var action: String {
        switch self {
        case .read: return "read"
        case .send: return "send"
        case .stop: return "stop"
        case .answer: return "answer"
        }
    }
}

/// A claimed request about a session a delivered command holds.
public struct RunnerRequest: Codable, Hashable, Sendable {
    public var requestId: String
    public var commandId: String
    public var sessionId: String
    public var workspaceId: String
    public var engine: String?
    /// Epoch milliseconds.
    public var expiresAt: Int64
    public var call: RunnerCall

    public init(requestId: String, commandId: String, sessionId: String, workspaceId: String, engine: String? = nil,
                expiresAt: Int64, call: RunnerCall) {
        self.requestId = requestId
        self.commandId = commandId
        self.sessionId = sessionId
        self.workspaceId = workspaceId
        self.engine = engine
        self.expiresAt = expiresAt
        self.call = call
    }

    private enum Keys: String, CodingKey { case requestId, kind, commandId, sessionId, workspaceId, engine, expiresAt, action, input }
    private enum StopKeys: String, CodingKey { case messageId }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        requestId = try container.decode(String.self, forKey: .requestId)
        commandId = try container.decode(String.self, forKey: .commandId)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        engine = try container.decodeIfPresent(String.self, forKey: .engine)
        expiresAt = try container.decode(Int64.self, forKey: .expiresAt)
        switch try container.decode(String.self, forKey: .action) {
        case "read": call = .read(try container.decode(RunnerReadInput.self, forKey: .input))
        case "send": call = .send(try container.decode(RunnerSendInput.self, forKey: .input))
        case "stop":
            let input = try container.nestedContainer(keyedBy: StopKeys.self, forKey: .input)
            call = .stop(messageId: try input.decodeIfPresent(String.self, forKey: .messageId))
        case "answer": call = .answer(try container.decode(RunnerAnswer.self, forKey: .input))
        default:
            throw DecodingError.dataCorruptedError(forKey: .action, in: container, debugDescription: "Unknown request action")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(requestId, forKey: .requestId)
        try container.encode("remote_session_request", forKey: .kind)
        try container.encode(commandId, forKey: .commandId)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(workspaceId, forKey: .workspaceId)
        try container.encode(engine, forKey: .engine)
        try container.encode(expiresAt, forKey: .expiresAt)
        try container.encode(call.action, forKey: .action)
        switch call {
        case .read(let input): try container.encode(input, forKey: .input)
        case .send(let input): try container.encode(input, forKey: .input)
        case .stop(let messageId):
            var input = container.nestedContainer(keyedBy: StopKeys.self, forKey: .input)
            try input.encode(messageId, forKey: .messageId)
        case .answer(let answer): try container.encode(answer, forKey: .input)
        }
    }
}

struct RunnerRequestClaim: Decodable {
    var assignment: RunnerRequest
}

/// What a finished request reports.
public enum RunnerOutcome: Codable, Hashable, Sendable {
    case read(RunnerReadResult)
    case send(messageId: String?, alreadyPresent: Bool)
    case stop(stopped: Bool, reason: String?)
    case answer(requestId: String, alreadyAnswered: Bool)

    private enum Keys: String, CodingKey { case action, result }
    private enum ResultKeys: String, CodingKey { case messageId, alreadyPresent, stopped, reason, requestId, alreadyAnswered }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let action = try container.decode(String.self, forKey: .action)
        if action == "read" {
            self = .read(try container.decode(RunnerReadResult.self, forKey: .result))
            return
        }
        let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
        switch action {
        case "send":
            self = .send(messageId: try result.decodeIfPresent(String.self, forKey: .messageId),
                         alreadyPresent: try result.decode(Bool.self, forKey: .alreadyPresent))
        case "stop":
            self = .stop(stopped: try result.decode(Bool.self, forKey: .stopped), reason: try result.decodeIfPresent(String.self, forKey: .reason))
        default:
            self = .answer(requestId: try result.decode(String.self, forKey: .requestId),
                           alreadyAnswered: try result.decode(Bool.self, forKey: .alreadyAnswered))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .read(let page):
            try container.encode("read", forKey: .action)
            try container.encode(page, forKey: .result)
        case .send(let messageId, let alreadyPresent):
            try container.encode("send", forKey: .action)
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(messageId, forKey: .messageId)
            try result.encode(alreadyPresent, forKey: .alreadyPresent)
        case .stop(let stopped, let reason):
            try container.encode("stop", forKey: .action)
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(stopped, forKey: .stopped)
            try result.encode(reason, forKey: .reason)
        case .answer(let requestId, let alreadyAnswered):
            try container.encode("answer", forKey: .action)
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(requestId, forKey: .requestId)
            try result.encode(alreadyAnswered, forKey: .alreadyAnswered)
        }
    }
}

/// `POST /v1/remote-session-requests/{id}/complete`.
public enum RunnerRequestCompletion: Codable, Hashable, Sendable {
    case done(RunnerOutcome)
    case failed(RunnerError)

    private enum Keys: String, CodingKey { case status, outcome, error }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        if try container.decode(String.self, forKey: .status) == "done" {
            self = .done(try container.decode(RunnerOutcome.self, forKey: .outcome))
        } else {
            self = .failed(try container.decode(RunnerError.self, forKey: .error))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .done(let outcome):
            try container.encode("done", forKey: .status)
            try container.encode(outcome, forKey: .outcome)
        case .failed(let error):
            try container.encode("failed", forKey: .status)
            try container.encode(error, forKey: .error)
        }
    }

    public var error: RunnerError? {
        if case .failed(let error) = self { return error }
        return nil
    }
}

// MARK: Inventory and session list

/// `PUT /v1/automation-runner/inventory`: this Mac's name and folders, for the phone's folder and model pickers.
public struct RunnerInventory: Codable, Hashable, Sendable {
    public struct Computer: Codable, Hashable, Sendable {
        public var label: String
        public var platform: String
        public var appVersion: String
    }

    public struct Model: Codable, Hashable, Sendable {
        public var providerId: String
        public var modelId: String
        public var name: String
    }

    public struct Workspace: Codable, Hashable, Sendable {
        public var workspaceId: String
        public var name: String
        public var active: Bool
        public var engine: String
        public var defaultModel: RunnerModel?
        public var models: [Model]

        private enum Keys: String, CodingKey { case workspaceId, name, active, engine, defaultModel, models }

        public init(workspaceId: String, name: String, active: Bool, engine: String, defaultModel: RunnerModel?, models: [Model]) {
            self.workspaceId = workspaceId
            self.name = name
            self.active = active
            self.engine = engine
            self.defaultModel = defaultModel
            self.models = models
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode(workspaceId, forKey: .workspaceId)
            try container.encode(name, forKey: .name)
            try container.encode(active, forKey: .active)
            try container.encode(engine, forKey: .engine)
            try container.encode(defaultModel, forKey: .defaultModel)
            try container.encode(models, forKey: .models)
        }
    }

    public var computer: Computer
    public var workspaces: [Workspace]
}

/// `PUT /v1/session-runners/sessions`.
public struct RunnerSessionReport: Codable, Hashable, Sendable {
    public struct Session: Codable, Hashable, Sendable {
        public var workspaceId: String
        public var sessionId: String
        public var title: String
        public var engine: String
        /// Epoch milliseconds.
        public var updatedAt: Int64
        public var working: Bool
    }

    public var access: RunnerAccess
    public var chosen: Bool
    /// Only while `access` is `all`; empty otherwise.
    public var sessions: [Session]
}

/// The answer to a session report: the organization's policy, again.
struct RunnerSessionReportAnswer: Decodable {
    var sessionAccess: RunnerAccessPolicy?
}
