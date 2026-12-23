import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The engine calls cloud handoff needs. `EngineClient` is the real one; tests use a fake.
public protocol HandoffEngine: Sendable {
    /// The UTF-8 JSON of the `data` object of `GET /api/experimental/session/:id/export`: `{info, messages}`. These
    /// exact bytes are hashed and uploaded.
    func exportSession(sessionID: String) async throws -> Data
    /// `DELETE /api/session/:id`. A session that is already gone is not an error.
    func deleteSession(sessionID: String) async throws
    /// `POST /api/experimental/session/import` with the export and `location: {directory}`. Keeps the session id.
    func importSession(_ export: Data, directory: String) async throws
    func isRunning(sessionID: String) async throws -> Bool
    @discardableResult
    func interrupt(sessionID: String) async throws -> Bool
    /// Sends a user message with this id, starting the agent.
    func prompt(sessionID: String, messageID: String, text: String) async throws
}

extension EngineClient: HandoffEngine {
    public func exportSession(sessionID: String) async throws -> Data {
        let data = try await transport.checked(try request("GET", "/api/experimental/session/\(handoffSegment(sessionID))/export"))
        guard let value = try? JSONValue.parse(data), let export = value["data"], export["info"] != nil else {
            throw HandoffFailure.engine("The engine did not export the session.")
        }
        return try HandoffExport.serialize(export)
    }

    public func deleteSession(sessionID: String) async throws {
        do {
            try await delete(sessionID: sessionID)
        } catch SeyaliError.http(404, _, _) {
            return
        }
    }

    public func importSession(_ export: Data, directory: String) async throws {
        guard case .object(var body)? = try? JSONValue.parse(export) else { throw HandoffFailure.corrupt("The cloud's session is not readable.") }
        body["location"] = .object(["directory": .string(directory)])
        _ = try await transport.checked(try request("POST", "/api/experimental/session/import", body: JSONValue.object(body)))
    }

    public func isRunning(sessionID: String) async throws -> Bool {
        do {
            return try await runnerActiveSessions().contains(sessionID)
        } catch SeyaliError.http(404, _, _) {
            return try await runnerSession(id: sessionID).busy
        }
    }

    public func prompt(sessionID: String, messageID: String, text: String) async throws {
        try await runnerPrompt(sessionID: sessionID, messageID: messageID, text: text)
    }

    private func handoffSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? value
    }
}

/// A session export as the bytes that are hashed and uploaded.
public enum HandoffExport {
    public static func serialize(_ value: JSONValue) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    /// The export's session id and whether it is a top-level session (only those can move).
    public static func info(_ export: Data) -> (id: String, topLevel: Bool)? {
        guard let value = try? JSONValue.parse(export), let id = value["info"]?["id"]?.stringValue else { return nil }
        let parent = value["info"]?["parentID"]
        return (id, parent == nil || parent?.isNull == true)
    }
}
