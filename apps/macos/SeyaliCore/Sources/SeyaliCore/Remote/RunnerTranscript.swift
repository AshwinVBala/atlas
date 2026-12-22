import Foundation

// How a local session looks from the phone: its state, transcript pages and what it waits on. Pure functions over
// the engine's messages, ported from the Electron runner (`remoteSessionObservation`, `remoteSessionTranscriptPage`,
// `permissionPending`, `v2FormPending`, `answerRefusal`, `v2FormAnswer`, `latestStep`), with the console's limits.

public enum RunnerTranscript {
    static let textLimit = 20_000
    static let reasoningLimit = 4_000
    static let toolFieldLimit = 2_000
    static let partsLimit = 200
    static let toolCallsLimit = 200
    static let toolBudgetBytes = 64 * 1024
    static let pageBudgetBytes = 224 * 1024
    static let messageLimit = 2_000
    static let latestStepLimit = 120
    public static let pendingItemsLimit = 5

    /// What one look at a session says: the doc's session states.
    public struct State: Hashable, Sendable {
        public var status: RunnerStatus
        public var waitingFor: RunnerWaitingFor?
        public var finalText: String?
        public var error: RunnerError?
        public var messageCount: Int
        public var lastUserMessageId: String?
        public var repliedAfterLastUser: Bool
    }

    /// The user and assistant messages, the only ones the phone sees.
    static func visible(_ messages: [EngineMessage]) -> [EngineMessage] {
        messages.filter { message in
            switch message {
            case .user, .assistant: return true
            default: return false
            }
        }
    }

    /// Running, waiting on the person (only while running), failed (the current turn's last reply or its end
    /// failed) or idle with the last answer.
    public static func state(messages: [EngineMessage], running: Bool, waitingFor: RunnerWaitingFor?) -> State {
        let shown = visible(messages)
        let lastUser = messages.lastIndex(where: { if case .user = $0 { return true }; return false })
        let turn = lastUser.map { Array(messages[($0 + 1)...]) } ?? messages
        let replies: [EngineAssistantMessage] = turn.compactMap { if case .assistant(let reply) = $0 { return reply }; return nil }
        let lastUserId: String? = lastUser.map { messages[$0].id }
        let replied = replies.contains(where: hasOutput)
        var failure: RunnerError?
        if let failed = replies.last(where: { $0.error != nil }), let error = failed.error {
            failure = classify(error)
        }
        for message in turn {
            if case .idle(_, _, let outcome, let error) = message {
                failure = outcome == "failed" ? classify(error ?? EngineError(type: nil, message: "The agent stopped with an error.")) : nil
            }
        }
        var state = State(status: .idle, waitingFor: nil, finalText: nil, error: nil, messageCount: shown.count,
                          lastUserMessageId: lastUserId, repliedAfterLastUser: replied)
        if let failure = failure, !running {
            state.status = .error
            state.error = failure
            return state
        }
        if running, let waitingFor = waitingFor {
            state.status = .waiting
            state.waitingFor = waitingFor
            return state
        }
        if running {
            state.status = .running
            return state
        }
        if let text = replies.reversed().map(replyText).first(where: { !$0.isEmpty }) {
            state.finalText = String(text.prefix(textLimit))
        }
        return state
    }

    /// One page of the transcript. Cursors are message ids: from `start` a page goes forward after the cursor, from
    /// `end` backward before it. Pages stop early to stay within the console's 256 KiB answer.
    public static func page(messages: [EngineMessage], input: RunnerReadInput, title: String?, running: Bool,
                            pending: RunnerPending?, pendingItems: [RunnerPending]?, completeHistory: Bool) throws -> RunnerReadResult {
        let shown = visible(messages)
        let limit = min(max(input.limit, 1), 100)
        var cursorIndex = -1
        if let cursor = input.cursor {
            guard let found = shown.firstIndex(where: { $0.id == cursor }) else {
                throw RunnerFailure("invalid_cursor", "No message \(cursor) in this session; read again without a cursor.")
            }
            cursorIndex = found
        }
        let forward = input.from == "start"
        var page: [RunnerTranscriptMessage] = []
        var bytes = 0
        var index = forward ? (input.cursor != nil ? cursorIndex + 1 : 0) : (input.cursor != nil ? cursorIndex - 1 : shown.count - 1)
        while index >= 0 && index < shown.count && page.count < limit {
            let mapped = transcriptMessage(shown[index])
            let size = jsonBytes(mapped)
            if !page.isEmpty && bytes + size > pageBudgetBytes { break }
            page.append(mapped)
            bytes += size
            index += forward ? 1 : -1
        }
        let more = index >= 0 && index < shown.count
        if !forward { page.reverse() }
        let observed = state(messages: messages, running: running, waitingFor: pending?.kind)
        return RunnerReadResult(
            title: title.map { String($0.prefix(240)) }, status: observed.status,
            waitingFor: observed.status == .waiting ? observed.waitingFor : nil, lastError: observed.error,
            messageCount: shown.count, from: forward ? "start" : "end", messages: page,
            nextCursor: more && !page.isEmpty ? (forward ? page.last?.id : page.first?.id) : nil,
            historyScope: completeHistory ? "full" : "context", pending: pending,
            pendingItems: pendingItems.map { Array($0.prefix(pendingItemsLimit)) })
    }

    static func jsonBytes<T: Encodable>(_ value: T) -> Int {
        (try? JSONEncoder().encode(value).count) ?? 0
    }

    static func hasOutput(_ reply: EngineAssistantMessage) -> Bool {
        reply.content.contains { content in
            switch content {
            case .tool: return true
            case .text(let text), .reasoning(let text): return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            case .unknown: return false
            }
        }
    }

    static func replyText(_ reply: EngineAssistantMessage) -> String {
        reply.content.compactMap { content -> String? in
            if case .text(let text) = content {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
            return nil
        }
        .joined(separator: "\n\n")
    }

    /// A turn's failure as the phone shows it. A provider's credential refusal is named; anything else keeps the
    /// engine's message.
    static func classify(_ error: EngineError) -> RunnerError {
        let text = "\(error.type ?? "") \(error.message)"
        if error.type == "ProviderAuthError" || text.range(of: #"invalid\s+api\s+key|authentication\s+failed|unauthori[sz]ed|\b401\b"#,
                                                         options: [.regularExpression, .caseInsensitive]) != nil {
            return RunnerError(code: "provider_auth_failed", message: "The model provider rejected its credentials.")
        }
        return RunnerError(code: "execution_failed", message: String(error.message.prefix(messageLimit)))
    }

    static func millis(_ value: Double?) -> Int64? {
        guard let value = value, value.isFinite, value >= 0 else { return nil }
        return Int64(value)
    }

    private static func bounded(_ text: String?) -> (String?, Bool) {
        guard let text = text else { return (nil, false) }
        return text.count > toolFieldLimit ? (String(text.prefix(toolFieldLimit)), true) : (text, false)
    }

    static func toolCall(_ call: EngineToolCall) -> RunnerToolCall {
        let inputText: String? = call.input.map { $0.jsonString() } ?? call.rawInput
        let output = ToolActivity.outputText(call.content)
        let (input, inputCut) = bounded(inputText)
        let (out, outputCut) = bounded(output.isEmpty ? nil : output)
        let (error, errorCut) = bounded(call.error?.message)
        return RunnerToolCall(id: String(call.id.prefix(240)), name: String(call.name.prefix(240)), status: String(call.status.prefix(60)),
                              input: input, output: out, error: error, truncated: inputCut || outputCut || errorCut)
    }

    /// Past the per-message budget a tool step keeps its name and status only.
    private static func withinBudget(_ call: RunnerToolCall, budget: inout Int) -> RunnerToolCall {
        let size = jsonBytes(call)
        if size > budget {
            budget = 0
            var listed = call
            listed.truncated = call.truncated || call.input != nil || call.output != nil || call.error != nil
            listed.input = nil
            listed.output = nil
            listed.error = nil
            return listed
        }
        budget -= size
        return call
    }

    static func transcriptMessage(_ message: EngineMessage) -> RunnerTranscriptMessage {
        switch message {
        case .user(let id, let created, let text, let files):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let images: [RunnerTranscriptPart] = files.prefix(partsLimit - 1).map { file in
                .image(mime: String(file.mime.prefix(100)), name: file.name.map { String($0.prefix(200)) }, bytes: file.byteCount)
            }
            return RunnerTranscriptMessage(id: String(id.prefix(240)), role: .user, createdAt: created > 0 ? millis(created) : nil,
                                           text: String(trimmed.prefix(textLimit)), truncated: trimmed.count > textLimit, toolCalls: [],
                                           error: nil, parts: images + (trimmed.isEmpty ? [] : [.text(String(trimmed.prefix(textLimit)))]),
                                           completedAt: nil)
        case .assistant(let reply):
            let text = replyText(reply)
            let tools: [EngineToolCall] = reply.content.compactMap { if case .tool(let call) = $0 { return call }; return nil }
            var toolBudget = toolBudgetBytes
            let calls = tools.prefix(toolCallsLimit).map { withinBudget(toolCall($0), budget: &toolBudget) }
            var parts: [RunnerTranscriptPart] = []
            var partBudget = toolBudgetBytes
            var prose = textLimit
            for content in reply.content where parts.count < partsLimit {
                switch content {
                case .text(let value):
                    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { continue }
                    let kept = String(value.prefix(min(textLimit, prose)))
                    prose -= kept.count
                    parts.append(.text(kept))
                case .reasoning(let value):
                    guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                    let kept = String(value.prefix(min(reasoningLimit, prose)))
                    prose -= kept.count
                    parts.append(.reasoning(kept))
                case .tool(let call):
                    parts.append(.tool(withinBudget(toolCall(call), budget: &partBudget), title: nil))
                case .unknown:
                    continue
                }
            }
            return RunnerTranscriptMessage(id: String(reply.id.prefix(240)), role: .assistant, createdAt: millis(reply.createdAt),
                                           text: String(text.prefix(textLimit)), truncated: text.count > textLimit || tools.count > toolCallsLimit,
                                           toolCalls: Array(calls), error: reply.error.map(classify), parts: parts,
                                           completedAt: millis(reply.completedAt))
        default:
            return RunnerTranscriptMessage(id: message.id, role: .assistant, createdAt: nil, text: "", truncated: false, toolCalls: [],
                                           error: nil, parts: nil, completedAt: nil)
        }
    }

    // MARK: Latest step

    /// The last tool step of the current turn as a sentence ("Ran the tests", "Read plan.md"), or nil.
    public static func latestStep(_ messages: [EngineMessage]) -> String? {
        for message in messages.reversed() {
            switch message {
            case .user:
                return nil
            case .assistant(let reply):
                for content in reply.content.reversed() {
                    if case .tool(let call) = content, let sentence = stepSentence(call) {
                        return clipStep(sentence)
                    }
                }
            default:
                continue
            }
        }
        return nil
    }

    static func stepSentence(_ call: EngineToolCall) -> String? {
        let tool = call.name.trimmingCharacters(in: .whitespaces)
        guard !tool.isEmpty else { return nil }
        let input: JSONValue? = call.input ?? call.rawInput.flatMap { try? JSONValue.parse($0) }
        func field(_ names: String...) -> String? {
            for name in names {
                if let value = input?[name]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty { return value }
            }
            return nil
        }
        func capitalized(_ text: String) -> String { text.prefix(1).uppercased() + text.dropFirst() }
        switch tool.lowercased() {
        case "bash", "shell":
            return field("description").map { "Ran \(capitalized($0))" } ?? "Ran a command"
        case "read", "write", "edit", "multiedit", "patch":
            let verb = tool.lowercased() == "read" ? "Read" : tool.lowercased() == "write" ? "Wrote" : "Edited"
            return field("filePath", "path", "file").map { "\(verb) \(($0 as NSString).lastPathComponent)" } ?? "\(verb) a file"
        case "grep", "glob":
            return field("pattern", "query").map { "Searched for \"\($0)\"" } ?? "Searched files"
        case "websearch", "web_search":
            return field("query").map { "Searched web \($0)" } ?? "Searched the web"
        case "webfetch", "fetch":
            guard let url = field("url") else { return "Opened a page" }
            return "Opened \(URL(string: url)?.host ?? url)"
        case "task":
            guard let description = field("description") else { return "Asked a helper" }
            return "Asked a helper to \(description.prefix(1).lowercased() + description.dropFirst())"
        case "todowrite", "todoread":
            return "Updated the plan"
        default:
            return "Used \(tool)"
        }
    }

    private static func clipStep(_ text: String) -> String {
        let line = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return line.count > latestStepLimit ? String(line.prefix(latestStepLimit - 1)) + "…" : line
    }

    // MARK: Pending requests

    private static let permissionTitles: [String: String] = [
        "bash": "Run a command", "shell": "Run a command", "edit": "Edit files", "write": "Write files", "read": "Read files",
        "webfetch": "Fetch a web page", "websearch": "Search the web", "external_directory": "Use a folder outside the workspace",
        "task": "Start a helper", "doom_loop": "Keep repeating the same step",
    ]

    private static func words(_ value: String) -> String {
        var spaced = ""
        var previous: Character?
        for character in value {
            if let previous = previous, character.isUppercase, previous.isLowercase || previous.isNumber { spaced.append(" ") }
            spaced.append(["_", "-", "."].contains(character) ? " " : character)
            previous = character
        }
        let trimmed = spaced.trimmingCharacters(in: .whitespaces).lowercased()
        return trimmed.isEmpty ? "Use a tool" : trimmed.prefix(1).uppercased() + trimmed.dropFirst()
    }

    /// A permission request as the phone shows it: what it asks in words, and the command when it runs one.
    public static func pending(_ request: PermissionRequest) -> RunnerPending {
        let action = request.action
        let described = request.metadata?["description"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var command = request.metadata?["command"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        if command?.isEmpty != false {
            command = (action == "bash" || action == "shell") ? request.resources.first?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
            if command?.isEmpty == true { command = nil }
        }
        let detail = described.isEmpty ? request.resources.filter { $0 != command }.joined(separator: ", ") : described
        return .permission(requestId: String(request.id.prefix(240)), title: String((permissionTitles[action] ?? words(action)).prefix(240)),
                           detail: String(detail.prefix(2000)), command: command.map { String($0.prefix(2000)) })
    }

    /// A pending form and how each answer maps back to its field.
    public struct Form: Hashable, Sendable {
        public struct Field: Hashable, Sendable {
            public var key: String
            /// `text`, `boolean`, `number` or `integer`.
            public var type: String
            public var multiple: Bool
            public var values: [String: String]
            public var minimum: Double?
            public var maximum: Double?
            public var when: [Condition]
        }

        public struct Condition: Hashable, Sendable {
            public var key: String
            public var equal: Bool
            public var value: JSONValue
        }

        public var pending: RunnerPending
        public var fields: [Field]
        public var preset: [String: JSONValue]
        public var answerable: Bool
    }

    /// An engine form as questions. Yes/no fields offer Yes and No, number fields take a typed number, hidden fields
    /// keep their default. A form with a link to open is shown but cannot be answered from the phone.
    public static func form(_ row: JSONValue) -> Form? {
        guard let id = row["id"]?.stringValue, !id.isEmpty, let rawFields = row["fields"]?.arrayValue, !rawFields.isEmpty else { return nil }
        let requestId = String(id.prefix(240))
        var preset: [String: JSONValue] = [:]
        var asked: [JSONValue] = []
        var external: JSONValue?
        for field in rawFields {
            guard let key = field["key"]?.stringValue, let type = field["type"]?.stringValue else { return nil }
            if type == "external" {
                if external == nil { external = field }
            } else if field["hidden"]?.boolValue != true {
                asked.append(field)
            } else if let value = field["default"], isFormValue(value) {
                preset[key] = value
            }
        }
        if external != nil || asked.isEmpty {
            let title = external?["title"]?.stringValue ?? row["title"]?.stringValue ?? ""
            let question = external != nil ? "This step opens a link, so it can't be answered from here." : "This step can't be answered from here."
            return Form(pending: .question(requestId: requestId, questions: [RunnerQuestion(header: String(title.prefix(240)), question: question,
                                                                                           options: [], multiple: false, custom: false)]),
                        fields: [], preset: [:], answerable: false)
        }
        let fields = Array(asked.prefix(10))
        let questions = fields.map { field -> RunnerQuestion in
            let type = field["type"]?.stringValue ?? "string"
            let options: [RunnerQuestionOption] = type == "boolean"
                ? [RunnerQuestionOption(label: "Yes"), RunnerQuestionOption(label: "No")]
                : (field["options"]?.arrayValue ?? []).prefix(50).compactMap { option in
                    guard let label = option["label"]?.stringValue, !label.isEmpty else { return nil }
                    return RunnerQuestionOption(label: String(label.prefix(240)), description: String((option["description"]?.stringValue ?? "").prefix(1000)))
                }
            let custom = type == "boolean" ? false : (type == "number" || type == "integer") ? true : field["custom"]?.boolValue != false
            return RunnerQuestion(header: String((field["title"]?.stringValue ?? "").prefix(240)),
                                  question: String((field["description"]?.stringValue ?? field["title"]?.stringValue ?? "").prefix(2000)),
                                  options: options, multiple: type == "multiselect", custom: custom)
        }
        let mapped = fields.map { field -> Form.Field in
            let type = field["type"]?.stringValue ?? "string"
            var values: [String: String] = [:]
            for option in field["options"]?.arrayValue ?? [] {
                if let label = option["label"]?.stringValue, let value = option["value"]?.stringValue { values[label] = value }
            }
            let conditions: [Form.Condition] = (field["when"]?.arrayValue ?? []).compactMap { condition in
                guard let key = condition["key"]?.stringValue, let op = condition["op"]?.stringValue, let value = condition["value"] else { return nil }
                return Form.Condition(key: key, equal: op == "eq", value: value)
            }
            return Form.Field(key: field["key"]?.stringValue ?? "", type: ["boolean", "number", "integer"].contains(type) ? type : "text",
                              multiple: type == "multiselect", values: values, minimum: field["minimum"]?.doubleValue,
                              maximum: field["maximum"]?.doubleValue, when: conditions)
        }
        return Form(pending: .question(requestId: requestId, questions: questions), fields: mapped, preset: preset, answerable: true)
    }

    private static func isFormValue(_ value: JSONValue) -> Bool {
        switch value {
        case .string, .bool: return true
        case .number(let number): return number.isFinite
        case .array(let items): return items.allSatisfy { $0.stringValue != nil }
        default: return false
        }
    }

    /// Why answers don't fit the live question (one answer per question, one choice unless it takes several, free
    /// text only where accepted), or nil.
    public static func answerRefusal(_ questions: [RunnerQuestion], _ answers: [[String]]) -> String? {
        if answers.count != questions.count {
            return "Expected \(questions.count) answer\(questions.count == 1 ? "" : "s"), one per question, got \(answers.count)."
        }
        for (index, question) in questions.enumerated() {
            let answer = answers[index]
            if answer.isEmpty { return "Question \(index + 1) needs an answer." }
            if !question.multiple && answer.count > 1 { return "Question \(index + 1) takes one answer." }
            let labels = Set(question.options.map(\.label))
            if answer.contains(where: { !labels.contains($0) }) && !question.custom {
                return "Question \(index + 1) does not take that answer; choose one of its options."
            }
        }
        return nil
    }

    /// The engine's reply by field key, each value in the field's own type. Throws `invalid_answer` when a typed
    /// number does not fit its field.
    public static func formValues(_ form: Form, _ answers: [[String]]) throws -> [String: JSONValue] {
        var values = form.preset
        for (index, field) in form.fields.enumerated() {
            let applies = field.when.allSatisfy { condition in
                guard let value = values[condition.key] else { return false }
                let matches: Bool
                if case .array(let items) = value {
                    matches = items.contains(.string(condition.value.stringValue ?? condition.value.jsonString()))
                } else {
                    matches = value == condition.value
                }
                return condition.equal ? matches : !matches
            }
            guard applies else { continue }
            let given = index < answers.count ? answers[index] : []
            switch field.type {
            case "boolean":
                values[field.key] = .bool(given.first == "Yes")
            case "number", "integer":
                guard let text = given.first?.trimmingCharacters(in: .whitespaces), let number = Double(text), number.isFinite else {
                    throw RunnerFailure("invalid_answer", "Question \(index + 1) takes a number.")
                }
                if field.type == "integer" && number.rounded() != number {
                    throw RunnerFailure("invalid_answer", "Question \(index + 1) takes a whole number.")
                }
                if let minimum = field.minimum, number < minimum { throw RunnerFailure("invalid_answer", "Question \(index + 1) must be at least \(minimum).") }
                if let maximum = field.maximum, number > maximum { throw RunnerFailure("invalid_answer", "Question \(index + 1) must be at most \(maximum).") }
                values[field.key] = .number(number)
            default:
                let chosen = given.map { field.values[$0] ?? $0 }
                values[field.key] = field.multiple ? .array(chosen.map { .string($0) }) : .string(chosen.first ?? "")
            }
        }
        return values
    }
}
