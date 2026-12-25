import Foundation

/// What a tool call is doing, for one collapsible row.
public struct ToolActivity: Hashable, Sendable {
    public enum Status: String, Sendable {
        case preparing, running, completed, failed
    }

    public var callID: String
    public var name: String
    public var status: Status
    public var input: JSONValue?
    public var rawInput: String
    public var output: String
    public var error: String?

    /// One line describing the call, e.g. the command or the file it touches.
    public var summary: String {
        if let input = input {
            for key in ["description", "command", "filePath", "path", "pattern", "url", "query", "name"] {
                if let value = input[key]?.stringValue, !value.isEmpty { return ToolActivity.oneLine(value) }
            }
            let text = input.jsonString()
            return text == "{}" ? "" : ToolActivity.oneLine(text)
        }
        return ToolActivity.oneLine(rawInput)
    }

    static func oneLine(_ text: String, limit: Int = 140) -> String {
        let line = text.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
        return line.count > limit ? String(line.prefix(limit)) + "…" : line
    }

    static func outputText(_ content: [JSONValue]) -> String {
        content.compactMap { item -> String? in
            if item["type"]?.stringValue == "text" { return item["text"]?.stringValue }
            if item["type"]?.stringValue == "file" {
                return "[file] " + (item["name"]?.stringValue ?? item["uri"]?.stringValue ?? "")
            }
            return nil
        }
        .joined(separator: "\n")
    }
}

public struct TranscriptPart: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case text(String)
        case reasoning(String)
        case tool(ToolActivity)
    }

    public var id: String
    public var kind: Kind
}

public struct TranscriptMessage: Identifiable, Hashable, Sendable {
    public enum Role: Hashable, Sendable {
        case user
        case assistant
        case notice
    }

    public var id: String
    public var role: Role
    public var parts: [TranscriptPart]
    public var error: String?
    public var streaming: Bool
    /// When the message was sent or the step started, and when the step finished, in milliseconds since 1970.
    public var created: Double? = nil
    public var completed: Double? = nil
    /// The model that wrote an assistant message.
    public var model: EngineModelRef? = nil
    /// Images and files the person attached to their message.
    public var attachments: [TranscriptAttachment] = []

    public var text: String {
        parts.compactMap { part -> String? in
            if case .text(let text) = part.kind { return text }
            return nil
        }
        .joined(separator: "\n\n")
    }
}

/// The messages of one session, built from `GET /api/session/:id/message` and kept current by applying stream events.
/// Pure value logic, so the streaming rules are unit tested without an engine.
public struct Transcript: Hashable, Sendable {
    public let sessionID: String
    public private(set) var messages: [TranscriptMessage] = []
    /// True between `session.execution.started` and its end.
    public private(set) var running = false
    /// The last execution failure, shown under the transcript.
    public private(set) var failure: String?

    public init(sessionID: String) {
        self.sessionID = sessionID
    }

    public init(sessionID: String, messages: [EngineMessage], running: Bool = false) {
        self.sessionID = sessionID
        self.running = running
        load(messages)
    }

    public mutating func load(_ engineMessages: [EngineMessage]) {
        messages = []
        failure = nil
        for message in engineMessages {
            switch message {
            case .user(let id, let created, let text, let files):
                messages.append(TranscriptMessage(id: id, role: .user, parts: [TranscriptPart(id: "text", kind: .text(text))], error: nil, streaming: false,
                                                  created: created > 0 ? created : nil, attachments: files))
            case .assistant(let assistant):
                var parts: [TranscriptPart] = []
                var textOrdinal = 0
                var reasoningOrdinal = 0
                for content in assistant.content {
                    switch content {
                    case .text(let text):
                        parts.append(TranscriptPart(id: "text-\(textOrdinal)", kind: .text(text)))
                        textOrdinal += 1
                    case .reasoning(let text):
                        parts.append(TranscriptPart(id: "reasoning-\(reasoningOrdinal)", kind: .reasoning(text)))
                        reasoningOrdinal += 1
                    case .tool(let call):
                        parts.append(TranscriptPart(id: "tool-\(call.id)", kind: .tool(Transcript.activity(call))))
                    case .unknown:
                        break
                    }
                }
                messages.append(TranscriptMessage(id: assistant.id, role: .assistant, parts: parts, error: assistant.error.map { GuardRefusal.plainMessage($0.message) },
                                                  streaming: !assistant.completed && running,
                                                  created: assistant.createdAt, completed: assistant.completedAt, model: assistant.model))
            case .notice(let id, _, let text):
                messages.append(TranscriptMessage(id: id, role: .notice, parts: [TranscriptPart(id: "text", kind: .text(text))], error: nil, streaming: false))
            case .shell(let id, _, let command, let output):
                let activity = ToolActivity(callID: id, name: "shell", status: .completed, input: ["command": .string(command)],
                                            rawInput: command, output: output ?? "", error: nil)
                messages.append(TranscriptMessage(id: id, role: .notice, parts: [TranscriptPart(id: "tool-\(id)", kind: .tool(activity))], error: nil, streaming: false))
            case .idle(_, _, let outcome, let error):
                if outcome == "failed" { failure = error.map { GuardRefusal.plainMessage($0.message) } ?? "The agent stopped with an error." }
                else { failure = nil }
            case .other:
                break
            }
        }
    }

    static func activity(_ call: EngineToolCall) -> ToolActivity {
        let status: ToolActivity.Status
        switch call.status {
        case "streaming": status = .preparing
        case "completed": status = .completed
        case "error": status = .failed
        default: status = .running
        }
        return ToolActivity(callID: call.id, name: call.name, status: status, input: call.input, rawInput: call.rawInput ?? "",
                            output: ToolActivity.outputText(call.content), error: call.error?.message)
    }

    /// Applies one stream event. Returns true when anything visible changed.
    @discardableResult
    public mutating func apply(_ event: EngineEvent) -> Bool {
        guard event.sessionID == sessionID else { return false }
        switch event.type {
        case "session.execution.started":
            running = true
            failure = nil
            return true
        case "session.execution.succeeded", "session.execution.interrupted":
            running = false
            finishStreaming(at: event.created)
            return true
        case "session.execution.failed":
            running = false
            failure = event.errorMessage ?? "The agent stopped with an error."
            finishStreaming(at: event.created)
            return true
        case "session.inbox.enqueued":
            guard let id = event.data["inboxID"]?.stringValue, event.data["item"]?["type"]?.stringValue == "user",
                  !messages.contains(where: { $0.id == id }) else { return false }
            let payload = event.data["item"]?["payload"]
            let text = payload?["text"]?.stringValue ?? ""
            let files = (payload?["files"]?.arrayValue ?? []).compactMap { file -> EngineFile? in
                guard let mime = file["mime"]?.stringValue else { return nil }
                return EngineFile(data: file["data"]?.stringValue, mime: mime, name: file["name"]?.stringValue,
                                  uri: file["uri"]?.stringValue, bytes: file["bytes"]?.intValue)
            }
            messages.append(TranscriptMessage(id: id, role: .user, parts: [TranscriptPart(id: "text", kind: .text(text))], error: nil, streaming: false,
                                              created: event.created, attachments: EngineFile.attachments(files, messageID: id)))
            return true
        case "session.inbox.cancelled":
            guard let id = event.data["inboxID"]?.stringValue, let index = messages.firstIndex(where: { $0.id == id }) else { return false }
            messages.remove(at: index)
            return true
        case "session.step.started":
            guard let id = event.messageID else { return false }
            let index = assistantIndex(id)
            if messages[index].created == nil { messages[index].created = event.created }
            if messages[index].model == nil, let model = event.data["model"], let ref = Transcript.modelRef(model) {
                messages[index].model = ref
            }
            return true
        case "session.step.failed":
            guard let id = event.messageID else { return false }
            let index = assistantIndex(id)
            messages[index].error = event.errorMessage
            messages[index].streaming = false
            messages[index].completed = event.created ?? messages[index].completed
            return true
        case "session.step.ended":
            guard let id = event.messageID, let index = messages.firstIndex(where: { $0.id == id }) else { return false }
            messages[index].streaming = false
            messages[index].completed = event.created ?? messages[index].completed
            return true
        case "session.text.started":
            return updateText(event, kind: "text") { _ in "" }
        case "session.text.delta":
            return updateText(event, kind: "text") { $0 + (event.delta ?? "") }
        case "session.text.ended":
            return updateText(event, kind: "text") { event.text ?? $0 }
        case "session.reasoning.started":
            return updateText(event, kind: "reasoning") { _ in "" }
        case "session.reasoning.delta":
            return updateText(event, kind: "reasoning") { $0 + (event.delta ?? "") }
        case "session.reasoning.ended":
            return updateText(event, kind: "reasoning") { event.text ?? $0 }
        case "session.tool.input.started":
            return updateTool(event) { activity in
                activity.name = event.data["name"]?.stringValue ?? activity.name
                activity.status = .preparing
            }
        case "session.tool.input.delta":
            return updateTool(event) { $0.rawInput += event.delta ?? "" }
        case "session.tool.input.ended":
            return updateTool(event) { $0.rawInput = event.text ?? $0.rawInput }
        case "session.tool.called":
            return updateTool(event) { activity in
                activity.input = event.data["input"]
                activity.status = .running
            }
        case "session.tool.success":
            return updateTool(event) { activity in
                activity.status = .completed
                activity.output = ToolActivity.outputText(event.data["content"]?.arrayValue ?? [])
            }
        case "session.tool.failed":
            return updateTool(event) { activity in
                activity.status = .failed
                activity.error = event.errorMessage
                activity.output = ToolActivity.outputText(event.data["content"]?.arrayValue ?? [])
            }
        default:
            return false
        }
    }

    @discardableResult
    private mutating func assistantIndex(_ id: String) -> Int {
        if let index = messages.firstIndex(where: { $0.id == id }) { return index }
        messages.append(TranscriptMessage(id: id, role: .assistant, parts: [], error: nil, streaming: true))
        return messages.count - 1
    }

    /// `{providerID, id}` or `"provider/model"`, as events may carry either.
    static func modelRef(_ value: JSONValue) -> EngineModelRef? {
        if let text = value.stringValue { return EngineModelRef(string: text) }
        guard let id = value["id"]?.stringValue, let provider = value["providerID"]?.stringValue else { return nil }
        return EngineModelRef(providerID: provider, id: id)
    }

    private mutating func updateText(_ event: EngineEvent, kind: String, _ change: (String) -> String) -> Bool {
        guard let id = event.messageID else { return false }
        let message = assistantIndex(id)
        let partID = "\(kind)-\(event.ordinal)"
        let current: String
        if let index = messages[message].parts.firstIndex(where: { $0.id == partID }) {
            switch messages[message].parts[index].kind {
            case .text(let text), .reasoning(let text): current = text
            case .tool: current = ""
            }
            let next = change(current)
            messages[message].parts[index].kind = kind == "text" ? .text(next) : .reasoning(next)
        } else {
            let next = change("")
            messages[message].parts.append(TranscriptPart(id: partID, kind: kind == "text" ? .text(next) : .reasoning(next)))
        }
        return true
    }

    private mutating func updateTool(_ event: EngineEvent, _ change: (inout ToolActivity) -> Void) -> Bool {
        guard let id = event.messageID, let callID = event.callID else { return false }
        let message = assistantIndex(id)
        let partID = "tool-\(callID)"
        if let index = messages[message].parts.firstIndex(where: { $0.id == partID }), case .tool(var activity) = messages[message].parts[index].kind {
            change(&activity)
            messages[message].parts[index].kind = .tool(activity)
        } else {
            var activity = ToolActivity(callID: callID, name: event.data["name"]?.stringValue ?? "tool", status: .preparing,
                                        input: nil, rawInput: "", output: "", error: nil)
            change(&activity)
            messages[message].parts.append(TranscriptPart(id: partID, kind: .tool(activity)))
        }
        return true
    }

    private mutating func finishStreaming(at time: Double?) {
        for index in messages.indices where messages[index].streaming {
            messages[index].streaming = false
            if messages[index].completed == nil { messages[index].completed = time }
        }
    }
}
