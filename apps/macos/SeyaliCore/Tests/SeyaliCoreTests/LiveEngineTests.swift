import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// Runs against a real `seyali serve` when `SEYALI_TEST_ENGINE_URL`, `SEYALI_TEST_ENGINE_PASSWORD` and
/// `SEYALI_TEST_DIRECTORY` are set, with a model provider whose model answers a prompt mentioning "tool" with a shell
/// call and organization rules that make shell commands ask first. Skipped otherwise.
final class LiveEngineTests: XCTestCase {
    func testChatsStreamsAndAnswersAPermissionWithARealEngine() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_ENGINE_URL"], let url = URL(string: address),
              let password = environment["SEYALI_TEST_ENGINE_PASSWORD"], let directory = environment["SEYALI_TEST_DIRECTORY"] else {
            throw XCTSkip("Set SEYALI_TEST_ENGINE_URL, SEYALI_TEST_ENGINE_PASSWORD and SEYALI_TEST_DIRECTORY to run")
        }
        let client = EngineClient(baseURL: url, password: password)
        _ = try await client.info()
        var model: EngineModel?
        for _ in 0..<40 where model == nil {
            model = try await client.models(directory: directory).first(where: { $0.providerID == ModelCatalog.engineProviderID })
            if model == nil { try await Task.sleep(nanoseconds: 500_000_000) }
        }
        let chosen = try XCTUnwrap(model, "the engine lists the paraframes models shortly after it starts")
        let session = try await client.createSession(directory: directory, title: "Live", model: chosen.ref)

        let connection = SSEConnection()
        var transcript = Transcript(sessionID: session.id)
        var answered = false
        let stream = connection.messages(for: client.eventsRequest(), configuration: .ephemeral)
        var connected = false
        var prompted = false
        let deadline = Date().addingTimeInterval(60)
        for try await message in stream {
            guard let event = EngineEvent.decode(message.data) else { continue }
            if event.type == "server.connected" { connected = true }
            if connected && !prompted {
                prompted = true
                try await client.prompt(sessionID: session.id, text: "please use a tool")
            }
            transcript.apply(event)
            if let request = event.permission, request.sessionID == session.id {
                try await client.reply(sessionID: session.id, requestID: request.id, decision: .once)
                answered = true
            }
            if event.sessionID == session.id, ["session.execution.succeeded", "session.execution.failed"].contains(event.type) { break }
            if Date() > deadline { break }
        }
        connection.cancel()

        XCTAssertTrue(answered, "the engine asked before running the command")
        XCTAssertNil(transcript.failure)
        let stored = Transcript(sessionID: session.id, messages: try await client.messages(sessionID: session.id))
        XCTAssertEqual(transcript.messages.map(\.id), stored.messages.map(\.id))
        XCTAssertEqual(transcript.messages.map(\.text), stored.messages.map(\.text))
        XCTAssertEqual(transcript.messages.map { $0.parts.map(\.id) }, stored.messages.map { $0.parts.map(\.id) })

        try await client.rename(sessionID: session.id, title: "Renamed")
        let renamed = try await client.sessions(directory: directory).first(where: { $0.id == session.id })
        XCTAssertEqual(renamed?.title, "Renamed")
        try await client.delete(sessionID: session.id)
        let remaining = try await client.sessions(directory: directory)
        XCTAssertFalse(remaining.contains(where: { $0.id == session.id }))
    }
}
