import Foundation

/// One event from the engine's `GET /api/event` stream: `{id, type, created, location?, data, durable?}`.
/// `data` stays open-ended so a new field or event type never breaks the stream; typed accessors read what the app needs.
public struct EngineEvent: Hashable, Sendable {
    public var id: String
    public var type: String
    public var directory: String?
    public var data: JSONValue
    /// When the engine recorded the event, in milliseconds since 1970.
    public var created: Double?

    public init(id: String, type: String, directory: String? = nil, data: JSONValue, created: Double? = nil) {
        self.id = id
        self.type = type
        self.directory = directory
        self.data = data
        self.created = created
    }

    /// Decodes one SSE `data:` payload. Returns nil for text that is not an event.
    public static func decode(_ text: String) -> EngineEvent? {
        guard var value = try? JSONValue.parse(text) else { return nil }
        if case .string(let inner) = value, let parsed = try? JSONValue.parse(inner) { value = parsed }
        guard let type = value["type"]?.stringValue else { return nil }
        return EngineEvent(id: value["id"]?.stringValue ?? "", type: type,
                           directory: value["location"]?["directory"]?.stringValue,
                           data: value["data"] ?? .object([:]), created: value["created"]?.doubleValue)
    }

    public var sessionID: String? { data["sessionID"]?.stringValue }
    public var messageID: String? { data["assistantMessageID"]?.stringValue }
    public var ordinal: Int { data["ordinal"]?.intValue ?? 0 }
    public var callID: String? { data["id"]?.stringValue }
    public var delta: String? { data["delta"]?.stringValue }
    public var text: String? { data["text"]?.stringValue }
    public var errorMessage: String? { data["error"]?["message"]?.stringValue }

    /// The pending request in a `permission.asked` event.
    public var permission: PermissionRequest? {
        guard type == "permission.asked", let data = try? jsonBody(self.data) else { return nil }
        return try? JSONDecoder().decode(PermissionRequest.self, from: data)
    }

    /// Events after which the session list may have changed.
    public var changesSessionList: Bool {
        ["session.created", "session.renamed", "session.deleted", "session.archived", "session.unarchived",
         "session.execution.started", "session.execution.succeeded", "session.execution.failed",
         "session.execution.interrupted", "session.moved"].contains(type)
    }

    /// Events after which the commands a `/name` message can run may have changed.
    public var changesCommands: Bool {
        ["command.updated", "location.shutdown"].contains(type)
    }

    /// Events after which what the `/` and `@` menus offer may have changed.
    public var changesComposerCatalog: Bool {
        ["command.updated", "skill.updated", "agent.updated", "reference.updated", "location.shutdown"].contains(type)
    }

    /// Events after which the model list may have changed.
    public var changesModels: Bool {
        ["model.updated", "provider.updated", "catalog.updated", "location.shutdown"].contains(type)
    }
}
