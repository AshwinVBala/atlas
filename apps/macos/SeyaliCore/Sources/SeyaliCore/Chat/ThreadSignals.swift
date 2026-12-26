import Foundation

/// What the person watching a session should hear or feel, once: generation started, the reply finished, an approval
/// arrived, or the session failed. The chat compares the snapshot before and after each change, so VoiceOver speaks
/// "Working" once and the finished reply once, never per token, and haptics fire once per event.
public struct ThreadSnapshot: Equatable, Sendable {
    /// The transcript's first page arrived. Until then nothing is signaled, so opening a session never reads its
    /// history aloud.
    public var loaded: Bool
    /// The agent is generating.
    public var working: Bool
    /// The newest finished reply: its turn id and text.
    public var replyID: String?
    public var reply: String
    /// The request the session waits on (an approval or a question).
    public var pendingRequest: String?
    /// The error the thread shows, if any.
    public var error: String?

    public init(loaded: Bool = true, working: Bool, replyID: String? = nil, reply: String = "", pendingRequest: String? = nil,
                error: String? = nil) {
        self.loaded = loaded
        self.working = working
        self.replyID = replyID
        self.reply = reply
        self.pendingRequest = pendingRequest
        self.error = error
    }

    /// The snapshot of a conversation: `status` is the session's state (`running`, `waiting`, `idle`, `error`).
    public static func of(turns: [ChatTurn], loaded: Bool = true, status: String?, pendingRequest: String?, error: String?) -> ThreadSnapshot {
        let working = status == "running"
        var replyID: String?
        var reply = ""
        if case .agent(let agent)? = turns.last?.kind, !agent.streaming, !working, !agent.replyText.isEmpty {
            replyID = turns.last?.id
            reply = agent.replyText
        }
        return ThreadSnapshot(loaded: loaded, working: working, replyID: replyID, reply: reply, pendingRequest: pendingRequest, error: error)
    }
}

public enum ThreadSignal: Equatable, Sendable {
    /// Say "Working".
    case started
    /// The turn ended: confirm with a success haptic, and say the reply when it is already there ("Finished" when not).
    case finished(reply: String)
    /// The finished reply arrived after its turn ended: say it.
    case reply(String)
    /// Warn: the session waits for the person's approval or answer.
    case needsPerson
    /// Say the error as an alert.
    case failed(String)

    /// What changed from `before` to `after`. Nothing is signaled before the transcript loaded (`before` is nil or
    /// not loaded): opening a session must not read its history aloud.
    public static func between(_ before: ThreadSnapshot?, _ after: ThreadSnapshot) -> [ThreadSignal] {
        guard let before = before, before.loaded, after.loaded else { return [] }
        var signals: [ThreadSignal] = []
        if !before.working && after.working { signals.append(.started) }
        let newReply = after.replyID != nil && after.replyID != before.replyID && !after.reply.isEmpty
        if before.working && !after.working, after.pendingRequest == nil, after.error == nil {
            signals.append(.finished(reply: newReply ? after.reply : ""))
        } else if !after.working, newReply, after.error == nil {
            signals.append(.reply(after.reply))
        }
        if let request = after.pendingRequest, request != before.pendingRequest { signals.append(.needsPerson) }
        if let error = after.error, error != before.error { signals.append(.failed(error)) }
        return signals
    }
}
