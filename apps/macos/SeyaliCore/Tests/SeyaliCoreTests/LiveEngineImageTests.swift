import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

/// Sends an image to a real `seyali serve` when `SEYALI_TEST_ENGINE_URL`, `SEYALI_TEST_ENGINE_PASSWORD`,
/// `SEYALI_TEST_DIRECTORY` and `SEYALI_TEST_MODEL_REQUESTS` are set. The engine's `PARAFRAMES_MODEL_BASE_URL` points at an
/// OpenAI-compatible stand-in that lists `gpt-5` (text and image) and `qwen3-coder` (text) with `input_modalities`,
/// answers every chat completion, and appends each request body as one line to the `SEYALI_TEST_MODEL_REQUESTS` file.
/// Skipped otherwise.
final class LiveEngineImageTests: XCTestCase {
    /// A 1 by 1 PNG.
    private let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!

    func testAnImageReachesAVisionModelAndNeverATextOnlyOne() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["SEYALI_TEST_ENGINE_URL"], let url = URL(string: address),
              let password = environment["SEYALI_TEST_ENGINE_PASSWORD"], let directory = environment["SEYALI_TEST_DIRECTORY"],
              let requestsFile = environment["SEYALI_TEST_MODEL_REQUESTS"] else {
            throw XCTSkip("Set SEYALI_TEST_ENGINE_URL, SEYALI_TEST_ENGINE_PASSWORD, SEYALI_TEST_DIRECTORY and SEYALI_TEST_MODEL_REQUESTS to run")
        }
        let client = EngineClient(baseURL: url, password: password)
        var models: [EngineModel] = []
        for _ in 0..<40 where models.count < 2 {
            models = try await client.models(directory: directory).filter { $0.providerID == ModelCatalog.engineProviderID }
            if models.count < 2 { try await Task.sleep(nanoseconds: 500_000_000) }
        }
        let vision = try XCTUnwrap(models.first(where: { $0.id == "gpt-5" }), "the engine lists the stand-in's models")
        XCTAssertEqual(vision.acceptsImages, true)

        let image = ComposerImage(name: "dot.png", mime: "image/png", data: png, width: 1, height: 1)
        let seen = try await send(client, directory: directory, model: vision, image: image, requestsFile: requestsFile)
        XCTAssertTrue(seen.contains("\"image_url\""), "the image reaches the model as an image part")
        XCTAssertTrue(seen.contains("data:image/png;base64,"), "inline, as a data URL")

        let text = try XCTUnwrap(models.first(where: { $0.id == "qwen3-coder" }))
        guard text.acceptsImages == false else {
            throw XCTSkip("This engine build treats every model as reading images; rebuild it with the input capabilities from the console")
        }
        let refused = try await send(client, directory: directory, model: text, image: image, requestsFile: requestsFile)
        XCTAssertFalse(refused.contains("data:image/png;base64,"), "a text-only model never receives the image")
        XCTAssertTrue(refused.contains("does not support image input"), "it gets a note to tell the person instead")
    }

    /// Sends text and `image` in a new session on `model`, waits for the turn to end and returns the requests the model
    /// received meanwhile, one per line.
    private func send(_ client: EngineClient, directory: String, model: EngineModel, image: ComposerImage, requestsFile: String) async throws -> String {
        let before = (try? String(contentsOfFile: requestsFile, encoding: .utf8))?.split(separator: "\n").count ?? 0
        let session = try await client.createSession(directory: directory, title: "Image", model: model.ref)
        try await client.prompt(sessionID: session.id, text: "What is in this picture?", files: [image.promptFile])
        var messages: [EngineMessage] = []
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            messages = try await client.messages(sessionID: session.id)
            let replied = messages.contains { if case .assistant(let reply) = $0 { return reply.completed }; return false }
            if replied, try await client.session(id: session.id).isBusy == false { break }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        let stored = Transcript(sessionID: session.id, messages: messages)
        let attachment = try XCTUnwrap(stored.messages.first(where: { $0.role == .user })?.attachments.first, "the engine keeps the image on the message")
        XCTAssertEqual(attachment.mime, "image/png")
        XCTAssertEqual(attachment.data, png)
        let lines = (try String(contentsOfFile: requestsFile, encoding: .utf8)).split(separator: "\n")
        XCTAssertGreaterThan(lines.count, before, "the model was called")
        try await client.delete(sessionID: session.id)
        return lines.dropFirst(before).joined(separator: "\n")
    }
}
