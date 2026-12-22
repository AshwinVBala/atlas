import Foundation

/// The agent's answer to one message: the steps it took and the reply it wrote.
///
/// Steps are reasoning, tool calls and the text the agent wrote between them. The reply is the text after the last
/// step. A finished turn folds its steps into one "Worked for 3.2s" line; a running turn shows them.
public struct AgentTurn: Hashable, Sendable {
    public var messages: [TranscriptMessage]
    public var steps: [TranscriptPart]
    public var reply: [TranscriptPart]
    public var errors: [String]
    public var streaming: Bool
    /// Milliseconds since 1970.
    public var started: Double?
    public var finished: Double?
    public var model: EngineModelRef?

    public init(messages: [TranscriptMessage]) {
        self.messages = messages
        var parts: [TranscriptPart] = []
        for message in messages {
            for part in message.parts {
                parts.append(TranscriptPart(id: "\(message.id)-\(part.id)", kind: part.kind))
            }
        }
        let lastStep = parts.lastIndex(where: { part in
            if case .text = part.kind { return false }
            return true
        })
        if let lastStep = lastStep {
            steps = Array(parts[...lastStep]).filter { !AgentTurn.isEmpty($0) }
            reply = Array(parts[(lastStep + 1)...]).filter { !AgentTurn.isEmpty($0) }
        } else {
            steps = []
            reply = parts.filter { !AgentTurn.isEmpty($0) }
        }
        errors = messages.compactMap(\.error)
        streaming = messages.contains(where: \.streaming)
        started = messages.compactMap(\.created).min()
        finished = messages.compactMap(\.completed).max()
        model = messages.last(where: { $0.model != nil })?.model
    }

    /// Seconds from the first step to the last, when both are known.
    public var duration: Double? {
        guard let started = started, let finished = finished, finished >= started else { return nil }
        return (finished - started) / 1000
    }

    /// The reply as plain text, for the copy button.
    public var replyText: String {
        reply.compactMap { part -> String? in
            if case .text(let text) = part.kind { return text }
            return nil
        }
        .joined(separator: "\n\n")
    }

    /// The number of tool calls, for "Worked for 12s · 3 steps".
    public var toolCount: Int {
        steps.filter { part in
            if case .tool = part.kind { return true }
            return false
        }.count
    }

    static func isEmpty(_ part: TranscriptPart) -> Bool {
        switch part.kind {
        case .text(let text), .reasoning(let text):
            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .tool:
            return false
        }
    }
}

/// One row of the conversation: the person's message, a notice, or the agent's turn.
public struct ChatTurn: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case user(TranscriptMessage)
        case notice(TranscriptMessage)
        case agent(AgentTurn)
    }

    public var id: String
    public var kind: Kind

    /// Groups consecutive assistant messages (one per step) into one turn. A message that failed ends its turn, so a
    /// later attempt starts a new one and the error stays where it happened instead of trailing the newer work.
    public static func turns(_ messages: [TranscriptMessage]) -> [ChatTurn] {
        var turns: [ChatTurn] = []
        var pending: [TranscriptMessage] = []
        func flush() {
            guard let first = pending.first else { return }
            turns.append(ChatTurn(id: first.id, kind: .agent(AgentTurn(messages: pending))))
            pending = []
        }
        for message in messages {
            switch message.role {
            case .assistant:
                pending.append(message)
                if message.error != nil { flush() }
            case .user:
                flush()
                turns.append(ChatTurn(id: message.id, kind: .user(message)))
            case .notice:
                flush()
                turns.append(ChatTurn(id: message.id, kind: .notice(message)))
            }
        }
        flush()
        return turns
    }

    /// `0.7s`, `12s`, `1m 19s`, `2h 5m`.
    public static func formatDuration(_ seconds: Double) -> String {
        if seconds < 10 { return String(format: "%.1fs", max(0, seconds)) }
        let whole = Int(seconds.rounded())
        if whole < 60 { return "\(whole)s" }
        if whole < 3600 { return whole % 60 == 0 ? "\(whole / 60)m" : "\(whole / 60)m \(whole % 60)s" }
        let minutes = (whole % 3600) / 60
        return minutes == 0 ? "\(whole / 3600)h" : "\(whole / 3600)h \(minutes)m"
    }

    /// How long ago, the way the sidebar shows it: `1s`, `5m`, `3h`, `2d`. Times are milliseconds since 1970.
    public static func relativeAge(of time: Double, now: Double) -> String {
        let seconds = max(1, Int(((now - time) / 1000).rounded()))
        if seconds < 60 { return "\(seconds)s" }
        let minutes = Int((Double(seconds) / 60).rounded())
        if minutes < 60 { return "\(minutes)m" }
        let hours = Int((Double(minutes) / 60).rounded())
        if hours < 24 { return "\(hours)h" }
        return "\(Int((Double(hours) / 24).rounded()))d"
    }
}

/// A tool call as one sentence: "Ran echo hello", "Read notes.md", "Couldn't edit plan.md".
public struct ToolSentence: Hashable, Sendable {
    public var verb: String
    /// The command, file or query, drawn monospaced when `isCode`.
    public var detail: String
    public var isCode: Bool
}

extension ToolActivity {
    public var sentence: ToolSentence {
        let input = self.input
        func value(_ keys: [String]) -> String {
            for key in keys {
                if let text = input?[key]?.stringValue, !text.isEmpty { return ToolActivity.oneLine(text) }
            }
            return ""
        }
        func file(_ keys: [String]) -> String {
            let path = value(keys)
            guard !path.isEmpty else { return "" }
            let last = URL(fileURLWithPath: path).lastPathComponent
            return last.isEmpty ? path : last
        }
        let running = status == .preparing || status == .running
        let failed = status == .failed
        func verb(_ present: String, _ past: String, _ failure: String) -> String {
            failed ? failure : (running ? present : past)
        }
        switch name.lowercased() {
        case "shell", "bash":
            let command = value(["command"])
            return ToolSentence(verb: verb("Running", "Ran", "Couldn't run"), detail: command.isEmpty ? value(["description"]) : command,
                                isCode: !command.isEmpty)
        case "read":
            return ToolSentence(verb: verb("Reading", "Read", "Couldn't read"), detail: file(["filePath", "path"]), isCode: true)
        case "write":
            return ToolSentence(verb: verb("Writing", "Wrote", "Couldn't write"), detail: file(["filePath", "path"]), isCode: true)
        case "edit", "multiedit", "patch", "apply_patch":
            return ToolSentence(verb: verb("Editing", "Edited", "Couldn't edit"), detail: file(["filePath", "path"]), isCode: true)
        case "glob", "grep", "search", "codesearch":
            return ToolSentence(verb: verb("Searching for", "Searched for", "Couldn't search for"), detail: value(["pattern", "query"]), isCode: true)
        case "list", "ls":
            return ToolSentence(verb: verb("Listing", "Listed", "Couldn't list"), detail: file(["path"]), isCode: true)
        case "webfetch", "fetch":
            return ToolSentence(verb: verb("Opening", "Opened", "Couldn't open"), detail: value(["url"]), isCode: false)
        case "websearch":
            return ToolSentence(verb: verb("Searching the web for", "Searched the web for", "Couldn't search the web for"),
                                detail: value(["query"]), isCode: false)
        case "todowrite", "todoread":
            return ToolSentence(verb: verb("Updating the plan", "Updated the plan", "Couldn't update the plan"), detail: "", isCode: false)
        case "task":
            return ToolSentence(verb: verb("Working on", "Worked on", "Couldn't finish"), detail: value(["description"]), isCode: false)
        default:
            let readable = name.replacingOccurrences(of: "_", with: " ")
            return ToolSentence(verb: verb("Using", "Used", "Couldn't use"), detail: readable, isCode: false)
        }
    }
}
