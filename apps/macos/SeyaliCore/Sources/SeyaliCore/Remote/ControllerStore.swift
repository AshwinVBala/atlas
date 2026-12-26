import Foundation

/// A computer and its sessions, newest first, for one section of the phone's home screen.
public struct ControllerComputerGroup: Identifiable, Hashable, Sendable {
    public var computer: ControllerComputer
    public var sessions: [ControllerSession]

    public var id: String { computer.computerId }
}

/// What the phone knows about the member's computers and sessions, kept current from `GET /v1/sessions` and the
/// stream's events. Pure value logic, so the update rules are tested without a console.
public struct ControllerState: Hashable, Sendable {
    public private(set) var computers: [ControllerComputer] = []
    public private(set) var sessions: [ControllerSession] = []
    /// The organization's ceiling for phone access (`off`, `created`, `all`).
    public private(set) var ceiling: String?
    public private(set) var loaded = false

    public init() {}

    public init(_ list: ControllerSessionList) {
        replace(with: list)
    }

    public mutating func replace(with list: ControllerSessionList) {
        computers = list.computers
        sessions = list.sessions
        ceiling = list.ceiling
        loaded = true
    }

    /// Applies one event of the unfiltered stream.
    public mutating func apply(_ event: ControllerStreamEvent) {
        switch event {
        case .snapshot(let list):
            replace(with: list)
        case .computer(let computer):
            if let index = computers.firstIndex(where: { $0.computerId == computer.computerId }) {
                computers[index] = computer
            } else {
                computers.append(computer)
            }
        case .session(let session, _):
            upsert(session)
        case .command(let command):
            guard command.isFailed, let index = sessions.firstIndex(where: { $0.key == "command:" + command.commandId }) else { return }
            sessions[index].state = "error"
            sessions[index].error = command.error
        case .request, .other:
            break
        }
    }

    /// Replaces the row with the same key. A started session also replaces its `command:` row.
    public mutating func upsert(_ session: ControllerSession) {
        if let commandId = session.commandId, session.sessionRef != nil {
            sessions.removeAll { $0.key == "command:" + commandId && $0.key != session.key }
        }
        if let index = sessions.firstIndex(where: { $0.key == session.key }) {
            sessions[index] = session
        } else {
            sessions.insert(session, at: 0)
        }
    }

    /// The session a screen shows: by key, and a starting `command:` key follows its command once it started.
    public func session(key: String) -> ControllerSession? {
        if let found = sessions.first(where: { $0.key == key }) { return found }
        if key.hasPrefix("command:") {
            let commandId = String(key.dropFirst("command:".count))
            return sessions.first(where: { $0.commandId == commandId })
        }
        return sessions.first(where: { $0.sessionRef == key })
    }

    public func computer(_ computerId: String) -> ControllerComputer? {
        computers.first(where: { $0.computerId == computerId })
    }

    /// Computers in the console's order, each with its sessions, newest first.
    public var groups: [ControllerComputerGroup] {
        computers.map { computer in
            let mine = sessions.filter { $0.computerId == computer.computerId }
            return ControllerComputerGroup(computer: computer, sessions: ControllerState.newestFirst(mine))
        }
    }

    /// Sessions that wait on the person: approvals and questions. The app badge shows this count.
    public var waitingCount: Int {
        sessions.filter { $0.status.needsPerson }.count
    }

    /// Computers a new task can start on.
    public var computersTakingTasks: [ControllerComputer] {
        computers.filter(\.takesTasks)
    }

    /// Every session, newest first, for the sessions drawer's Recents.
    public var recents: [ControllerSession] {
        ControllerState.newestFirst(sessions)
    }

    /// The dot a session shows in a list: what needs the person first, then failures, then where and whether it runs.
    public func dot(for session: ControllerSession) -> ControllerSessionDot {
        switch session.status {
        case .needsApproval, .question: return .waiting
        case .failed: return .failed
        default: break
        }
        if computer(session.computerId)?.isCloud == true { return .inCloud }
        switch session.status {
        case .running, .starting: return .running
        case .idle: return .done
        default: return .unknown
        }
    }

    static func newestFirst(_ sessions: [ControllerSession]) -> [ControllerSession] {
        sessions.sorted { left, right in
            (left.updatedAt ?? "") > (right.updatedAt ?? "")
        }
    }
}

/// A session's state as one dot in a list.
public enum ControllerSessionDot: Hashable, Sendable {
    case running
    /// Waits for the person's approval or answer.
    case waiting
    case done
    case failed
    /// Continues in the cloud while its computer is away.
    case inCloud
    case unknown

    /// What VoiceOver says for the dot.
    public var label: String {
        switch self {
        case .running: return "Running"
        case .waiting: return "Waiting for you"
        case .done: return "Done"
        case .failed: return "Stopped with an error"
        case .inCloud: return "In the cloud"
        case .unknown: return "Not reported"
        }
    }
}

/// A message the person sent from the phone that the transcript does not show yet.
public struct ControllerOutgoing: Hashable, Sendable, Identifiable {
    public var id: String
    public var text: String
    /// Milliseconds since 1970.
    public var sentAt: Double
    public var failure: String?
}

/// One session's conversation on the phone: transcript pages merged by message id, plus follow-ups on their way.
public struct ControllerConversation: Hashable, Sendable {
    public private(set) var messages: [ControllerMessage] = []
    /// The cursor of the next older page, or nil when the start is shown.
    public private(set) var olderCursor: String?
    public private(set) var status: String?
    public private(set) var lastError: ControllerFailure?
    public private(set) var historyScope: String?
    public private(set) var loaded = false
    public private(set) var outbox: [ControllerOutgoing] = []

    public init() {}

    /// Applies the newest page (a tail or a read from the end). Messages before the page stay when the page
    /// overlaps them; a page that does not overlap replaces the transcript.
    public mutating func applyNewest(_ page: ControllerReadResult) {
        status = page.status
        lastError = page.lastError
        historyScope = page.historyScope ?? historyScope
        if let first = page.messages.first, let index = messages.firstIndex(where: { $0.id == first.id }) {
            messages = Array(messages[..<index]) + page.messages
        } else if !page.messages.isEmpty || !loaded {
            messages = page.messages
            olderCursor = page.nextCursor
        }
        loaded = true
        settleOutbox()
    }

    /// Adds an older page in front.
    public mutating func prependOlder(_ page: ControllerReadResult) {
        let known = Set(messages.map(\.id))
        messages = page.messages.filter { !known.contains($0.id) } + messages
        olderCursor = page.nextCursor
    }

    /// Records the session's state from the list, without a transcript page.
    public mutating func setStatus(_ status: String) {
        self.status = status
    }

    public mutating func queue(messageId: String, text: String, at time: Double) {
        outbox.append(ControllerOutgoing(id: messageId, text: text, sentAt: time, failure: nil))
    }

    public mutating func fail(messageId: String, reason: String) {
        guard let index = outbox.firstIndex(where: { $0.id == messageId }) else { return }
        outbox[index].failure = reason
    }

    public mutating func retry(messageId: String) {
        guard let index = outbox.firstIndex(where: { $0.id == messageId }) else { return }
        outbox[index].failure = nil
    }

    public mutating func remove(messageId: String) {
        outbox.removeAll { $0.id == messageId }
    }

    /// A follow-up leaves the outbox once the transcript has it: by id, or the same text sent after it was queued.
    private mutating func settleOutbox() {
        outbox.removeAll { outgoing in
            messages.contains { message in
                if message.id == outgoing.id { return true }
                guard message.role == "user" else { return false }
                let sameText = message.text.trimmingCharacters(in: .whitespacesAndNewlines) == outgoing.text.trimmingCharacters(in: .whitespacesAndNewlines)
                return sameText && (message.createdAt ?? .greatestFiniteMagnitude) >= outgoing.sentAt - 60_000
            }
        }
    }

    public var running: Bool { status == "running" }

    /// True while a turn is unfinished: running, or waiting on the person in the middle of it. Its steps stay open.
    public var inTurn: Bool { status == "running" || status == "waiting" }

    /// The transcript as the chat views draw it, with follow-ups still on their way at the end.
    public var transcript: [TranscriptMessage] {
        var result = ControllerConversation.transcript(messages, running: inTurn)
        for outgoing in outbox where outgoing.failure == nil {
            result.append(TranscriptMessage(id: outgoing.id, role: .user, parts: [TranscriptPart(id: "text", kind: .text(outgoing.text))],
                                            error: nil, streaming: false, created: outgoing.sentAt))
        }
        return result
    }

    static func transcript(_ messages: [ControllerMessage], running: Bool) -> [TranscriptMessage] {
        let lastAssistant = messages.lastIndex(where: { $0.role != "user" })
        return messages.enumerated().map { index, message in
            if message.role == "user" {
                return TranscriptMessage(id: message.id, role: .user, parts: [TranscriptPart(id: "text", kind: .text(message.text))],
                                         error: message.error?.message, streaming: false, created: message.createdAt,
                                         attachments: attachments(message))
            }
            let live = running && index == lastAssistant && message.completedAt == nil
            return TranscriptMessage(id: message.id, role: .assistant, parts: parts(message), error: message.error?.message,
                                     streaming: live, created: message.createdAt, completed: message.completedAt)
        }
    }

    /// The images on the person's message, as chips: the phone never receives their bytes.
    static func attachments(_ message: ControllerMessage) -> [TranscriptAttachment] {
        (message.parts ?? []).enumerated().compactMap { index, part in
            guard case .image(let mime, let name, let bytes) = part else { return nil }
            return TranscriptAttachment(id: "\(message.id)-file-\(index)", mime: mime, name: name, byteCount: bytes, data: nil)
        }
    }

    static func parts(_ message: ControllerMessage) -> [TranscriptPart] {
        var result: [TranscriptPart] = []
        var textOrdinal = 0
        var reasoningOrdinal = 0
        let source: [ControllerPart]
        if let parts = message.parts, !parts.isEmpty {
            source = parts
        } else {
            source = message.toolCalls.map(ControllerPart.tool) + (message.text.isEmpty ? [] : [ControllerPart.text(message.text)])
        }
        for part in source {
            switch part {
            case .text(let text):
                result.append(TranscriptPart(id: "text-\(textOrdinal)", kind: .text(text)))
                textOrdinal += 1
            case .reasoning(let text):
                result.append(TranscriptPart(id: "reasoning-\(reasoningOrdinal)", kind: .reasoning(text)))
                reasoningOrdinal += 1
            case .tool(let call):
                result.append(TranscriptPart(id: "tool-\(call.id)", kind: .tool(activity(call))))
            case .image, .unknown:
                break
            }
        }
        return result
    }

    /// A tool call as the chat's `ToolActivity`. The computer sends `input` as text, often the JSON of the call's
    /// arguments; plain text is filed under the argument the tool's sentence reads.
    static func activity(_ call: ControllerToolCall) -> ToolActivity {
        let status: ToolActivity.Status
        switch call.status {
        case "pending": status = .preparing
        case "running": status = .running
        case "error", "failed": status = .failed
        default: status = .completed
        }
        let raw = call.input ?? ""
        var input: JSONValue? = nil
        if let parsed = try? JSONValue.parse(raw), parsed.objectValue != nil {
            input = parsed
        } else if !raw.isEmpty, let key = argumentKey(call.name) {
            input = .object([key: .string(raw)])
        } else if raw.isEmpty, let title = call.title, !title.isEmpty, let key = argumentKey(call.name) {
            input = .object([key: .string(title)])
        }
        return ToolActivity(callID: call.id, name: call.name, status: status, input: input, rawInput: raw,
                            output: call.output ?? "", error: call.error)
    }

    static func argumentKey(_ tool: String) -> String? {
        switch tool.lowercased() {
        case "shell", "bash": return "command"
        case "read", "write", "edit", "multiedit", "patch", "apply_patch", "list", "ls": return "filePath"
        case "glob", "grep", "search", "codesearch": return "pattern"
        case "webfetch", "fetch": return "url"
        case "websearch": return "query"
        case "task": return "description"
        default: return nil
        }
    }
}

// MARK: Sign-in

/// The phone's browser sign-in: the console hands back `seyali-mobile://den-auth?grant=…&denBaseUrl=…`.
public enum ControllerSignIn {
    public static let callbackScheme = "seyali-mobile"

    public static func signInURL(console: URL) -> URL {
        var components = URLComponents(url: console, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.path = "/desktop/sign-in"
        components.queryItems = [URLQueryItem(name: "desktopScheme", value: callbackScheme)]
        return components.url ?? console
    }

    /// The one-time code in a callback URL and the console that issued it, which the phone keeps.
    public static func read(callback url: URL, startedAt console: URL, pinned: Bool) throws -> SignInCallback {
        guard url.scheme?.lowercased() == callbackScheme else {
            throw SeyaliError.invalidSignInLink("This link is not a Seyali sign-in link.")
        }
        return try SignInCallback.read(url, startedAt: console, pinned: pinned)
    }

    public static func grant(fromPasted text: String) throws -> String {
        try DesktopSignIn.grant(fromPasted: text)
    }
}

// MARK: Push

public enum ControllerPush {
    /// The APNs device token as the console wants it: lowercase hexadecimal.
    public static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// The APNs environment to register with. `buildSetting` is the app's `SeyaliAPNsEnvironment` Info.plist value
    /// (`sandbox` for Debug, `production` for Release). A build signed with a development profile always gets
    /// sandbox tokens, whatever its configuration, so the profile's `aps-environment` wins when the app has one;
    /// App Store and TestFlight builds have no embedded profile.
    public static func environment(buildSetting: String?, provisioningProfile: Data?) -> String {
        if let profile = provisioningProfile, let value = apsEnvironment(inProfile: profile) {
            return value == "development" ? "sandbox" : "production"
        }
        return buildSetting == "sandbox" ? "sandbox" : "production"
    }

    /// The `aps-environment` entitlement in an `embedded.mobileprovision` (a signed file with a plist inside).
    static func apsEnvironment(inProfile data: Data) -> String? {
        let text = String(decoding: data, as: UTF8.self)
        guard let key = text.range(of: "<key>aps-environment</key>") else { return nil }
        let rest = text[key.upperBound...]
        guard let open = rest.range(of: "<string>"), let close = rest.range(of: "</string>"), open.upperBound <= close.lowerBound else { return nil }
        let value = rest[open.upperBound..<close.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
