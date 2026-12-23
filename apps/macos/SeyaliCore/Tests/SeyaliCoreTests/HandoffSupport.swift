import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import SeyaliCore

/// An engine that keeps sessions as export bytes and records what handoff asked of it.
final class FakeHandoffEngine: HandoffEngine, @unchecked Sendable {
    private let lock = NSLock()
    private var exports: [String: Data] = [:]
    private var running: Set<String> = []
    private(set) var calls: [String] = []
    private(set) var prompts: [(sessionID: String, messageID: String, text: String)] = []
    private(set) var imported: [(export: Data, directory: String)] = []
    var failImports = 0

    init(sessions: [String: Data] = [:], running: Set<String> = []) {
        exports = sessions
        self.running = running
    }

    func session(_ id: String) -> Data? {
        locked { exports[id] }
    }

    private func record(_ call: String) {
        locked { calls.append(call) }
    }

    private func locked<T>(_ work: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try work()
    }

    func exportSession(sessionID: String) async throws -> Data {
        record("export \(sessionID)")
        guard let data = session(sessionID) else { throw SeyaliError.http(status: 404, code: "not_found", message: "no session") }
        return data
    }

    func deleteSession(sessionID: String) async throws {
        record("delete \(sessionID)")
        locked { exports[sessionID] = nil }
    }

    func importSession(_ export: Data, directory: String) async throws {
        record("import")
        try locked {
            if failImports > 0 {
                failImports -= 1
                throw SeyaliError.http(status: 500, code: "import_failed", message: "The engine could not import.")
            }
            guard let id = HandoffExport.info(export)?.id else { throw SeyaliError.http(status: 400, code: "bad", message: "bad export") }
            if exports[id] != nil { throw SeyaliError.http(status: 409, code: "conflict", message: "exists") }
            exports[id] = export
            imported.append((export, directory))
        }
    }

    func isRunning(sessionID: String) async throws -> Bool {
        locked { running.contains(sessionID) }
    }

    func interrupt(sessionID: String) async throws -> Bool {
        record("interrupt \(sessionID)")
        return locked { running.remove(sessionID) != nil }
    }

    func prompt(sessionID: String, messageID: String, text: String) async throws {
        record("prompt \(sessionID)")
        locked { prompts.append((sessionID, messageID, text)) }
    }
}

/// A folder in the temporary directory, deleted by `remove()`.
struct TemporaryFolder {
    let url: URL

    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("seyali-handoff-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }

    var path: String { url.path }

    func write(_ path: String, _ text: String, mode: Int = 0o644) throws {
        let file = url.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: file)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: file.path)
    }

    func link(_ path: String, to target: String) throws {
        let file = url.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: file.path, withDestinationPath: target)
    }

    func read(_ path: String) -> String? {
        (try? Data(contentsOf: url.appendingPathComponent(path))).map { String(decoding: $0, as: UTF8.self) }
    }

    func exists(_ path: String) -> Bool {
        var info = stat()
        return lstat(url.appendingPathComponent(path).path, &info) == 0
    }

    func mode(_ path: String) -> Int {
        var info = stat()
        _ = lstat(url.appendingPathComponent(path).path, &info)
        return Int(info.st_mode & 0o777)
    }

    func remove() {
        try? FileManager.default.removeItem(at: url)
    }
}

enum HandoffFixtures {
    static let console = URL(string: "https://console.example.org")!
    static let workspaceId = "ws_8f2c0a9d1e3b4c5d6e7f8091"
    static let sessionId = "ses_handofffixture1"

    /// The files the recorder checkpointed, so hashes in the fixtures match.
    static func checkpointFolder() throws -> TemporaryFolder {
        let folder = try TemporaryFolder()
        try folder.write("src/app.ts", "export const version = 1\n")
        try folder.write("notes.md", "Launch notes\n")
        try folder.write("scripts/run.sh", "#!/bin/sh\necho hi\n", mode: 0o755)
        try folder.link("current", to: "src/app.ts")
        return folder
    }

    static func settings() throws -> HandoffSettings {
        try JSONDecoder().decode(HandoffSettings.self, from: try Fixture.data("handoff-settings.json"))
    }

    static func client(_ transport: FakeTransport, token: String = "runner-token") throws -> HandoffConsole {
        try HandoffConsole(console: console, tokens: HandoffFixedToken(token), transport: transport)
    }

    /// The recorded begin answer with another `missing` list.
    static func begin(missing: [String]) throws -> Data {
        guard case .object(var object) = try JSONValue.parse(try Fixture.data("handoff-begin.json")) else { return Data() }
        object["missing"] = .array(missing.map(JSONValue.string))
        return try jsonBody(JSONValue.object(object))
    }

    static func blobs() throws -> [String: Data] {
        let value = try JSONValue.parse(try Fixture.data("handoff-return-blobs.json"))
        var out: [String: Data] = [:]
        for (hash, encoded) in value.objectValue ?? [:] {
            if let text = encoded.stringValue, let data = Data(base64Encoded: text) { out[hash] = data }
        }
        return out
    }
}

extension URLRequest {
    var path: String { url?.path ?? "" }
}
