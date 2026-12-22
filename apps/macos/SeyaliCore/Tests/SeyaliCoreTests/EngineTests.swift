import XCTest
@testable import SeyaliCore

final class EngineTests: XCTestCase {
    let base = URL(string: "http://127.0.0.1:41000")!

    func testBuildsTheMinimalEngineEnvironment() {
        let support = URL(fileURLWithPath: "/Users/dev/Library/Application Support/Seyali Agent/engine")
        let configuration = EngineProcessConfiguration(
            executable: URL(fileURLWithPath: "/Applications/Seyali Agent.app/Contents/MacOS/seyali"),
            console: URL(string: "https://seyali-admin.internal.paraframes.org")!,
            apiKey: "sey_key", password: "pw", supportDirectory: support,
            homeDirectory: URL(fileURLWithPath: "/Users/dev"), temporaryDirectory: URL(fileURLWithPath: "/var/folders/xy/T"),
            workingDirectory: URL(fileURLWithPath: "/Users/dev/Projects/demo"), userName: "dev", shell: "/bin/zsh")
        XCTAssertEqual(configuration.arguments, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"])
        XCTAssertEqual(configuration.environment, [
            "PATH": "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": "/Users/dev",
            "TMPDIR": "/var/folders/xy/T",
            "LANG": "en_US.UTF-8",
            "USER": "dev",
            "LOGNAME": "dev",
            "SHELL": "/bin/zsh",
            "XDG_CONFIG_HOME": "/Users/dev/Library/Application Support/Seyali Agent/engine/config",
            "XDG_DATA_HOME": "/Users/dev/Library/Application Support/Seyali Agent/engine/data",
            "XDG_CACHE_HOME": "/Users/dev/Library/Application Support/Seyali Agent/engine/cache",
            "XDG_STATE_HOME": "/Users/dev/Library/Application Support/Seyali Agent/engine/state",
            "PARAFRAMES_MODEL_BASE_URL": "https://seyali-admin.internal.paraframes.org/v1",
            "PARAFRAMES_MODEL_API_KEY": "sey_key",
            "OPENCODE_SERVER_PASSWORD": "pw",
        ])
        XCTAssertEqual(configuration.directories.count, 5)
    }

    func testReadsTheListeningAddress() {
        XCTAssertEqual(EngineProcessConfiguration.listeningURL(fromLine: "{\"url\":\"http://127.0.0.1:37929\"}\n")?.absoluteString, "http://127.0.0.1:37929")
        XCTAssertEqual(EngineProcessConfiguration.listeningURL(fromLine: "server listening on http://127.0.0.1:42529")?.absoluteString, "http://127.0.0.1:42529")
        XCTAssertNil(EngineProcessConfiguration.listeningURL(fromLine: "{\"url\":\"http://10.0.0.5:80\"}"))
        XCTAssertNil(EngineProcessConfiguration.listeningURL(fromLine: "warming up"))
        let password = EngineProcessConfiguration.randomPassword()
        XCTAssertEqual(password.count, 40)
        XCTAssertNotEqual(password, EngineProcessConfiguration.randomPassword())
    }

    func testModelReferences() throws {
        let ref = try XCTUnwrap(EngineModelRef(string: "paraframes/openai/gpt-5"))
        XCTAssertEqual(ref.providerID, "paraframes")
        XCTAssertEqual(ref.id, "openai/gpt-5")
        XCTAssertNil(EngineModelRef(string: "/x"))
        XCTAssertNil(EngineModelRef(string: "paraframes/"))
        XCTAssertEqual(try JSONValue.parse(try jsonBody(ref)), ["id": "openai/gpt-5", "providerID": "paraframes"])
    }

    func testCreatesSessionsInTheChosenFolder() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("engine-session.json"))
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let session = try await client.createSession(directory: "/Users/dev/Projects/demo", model: EngineModelRef(providerID: "paraframes", id: "mock-model"))
        XCTAssertEqual(session.displayTitle, "Test")
        XCTAssertEqual(session.location?.directory, "/Users/dev/Projects/demo")
        XCTAssertFalse(session.isBusy)
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.url?.absoluteString, "http://127.0.0.1:41000/api/session")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Basic b3BlbmNvZGU6cHc=")
        XCTAssertEqual(request.bodyJSON, ["model": ["id": "mock-model", "providerID": "paraframes"], "location": ["directory": "/Users/dev/Projects/demo"]])
    }

    func testListsSessionsAndModelsForAFolderWithAwkwardCharacters() async throws {
        let transport = FakeTransport()
        transport.enqueue(json: "{\"data\":[],\"cursor\":{}}")
        transport.enqueue(json: "{\"location\":{\"directory\":\"/x\"},\"data\":[{\"id\":\"mock-model\",\"modelID\":\"mock-model\",\"providerID\":\"paraframes\",\"name\":\"mock-model\",\"enabled\":true,\"status\":\"active\",\"capabilities\":{\"tools\":true,\"input\":[],\"output\":[]},\"variants\":[],\"time\":{\"released\":0},\"cost\":[],\"limit\":{\"context\":1,\"output\":1}}]}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        _ = try await client.sessions(directory: "/Users/dev/A & B+C")
        let models = try await client.models(directory: "/Users/dev/A & B+C")
        XCTAssertEqual(models.map(\.ref.string), ["paraframes/mock-model"])
        XCTAssertEqual(transport.recorded[0].url?.absoluteString,
                       "http://127.0.0.1:41000/api/session?directory=%2FUsers%2Fdev%2FA%20%26%20B%2BC&order=desc&limit=100&archived=false&parentID=null")
        XCTAssertEqual(transport.recorded[1].url?.absoluteString,
                       "http://127.0.0.1:41000/api/model?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B%2BC")
    }

    func testPromptsInterruptsAndAnswersPermissions() async throws {
        let transport = FakeTransport()
        transport.enqueue(json: "{\"data\":{\"id\":\"msg_1\",\"type\":\"user\"}}")
        transport.enqueue(status: 204, json: "")
        transport.enqueue(data: try Fixture.data("engine-permissions.json"))
        transport.enqueue(status: 204, json: "")
        transport.enqueue(json: "{\"interrupted\":true}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        try await client.prompt(sessionID: "ses_1", text: "Hello")
        try await client.switchModel(sessionID: "ses_1", model: EngineModelRef(providerID: "paraframes", id: "qwen-coder"))
        let pending = try await client.permissions(sessionID: "ses_1")
        XCTAssertEqual(pending.first?.title, "Run a command")
        try await client.reply(sessionID: "ses_1", requestID: pending[0].id, decision: .once)
        let stopped = try await client.interrupt(sessionID: "ses_1")
        XCTAssertTrue(stopped)
        let calls = transport.recorded.map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" }
        XCTAssertEqual(calls, [
            "POST /api/session/ses_1/prompt",
            "POST /api/session/ses_1/model",
            "GET /api/session/ses_1/permission",
            "POST /api/session/ses_1/permission/\(pending[0].id)/reply",
            "POST /api/session/ses_1/interrupt",
        ])
        XCTAssertEqual(transport.recorded[0].bodyJSON, ["text": "Hello"])
        XCTAssertEqual(transport.recorded[1].bodyJSON, ["model": ["id": "qwen-coder", "providerID": "paraframes"]])
        XCTAssertEqual(transport.recorded[3].bodyJSON, ["decision": "once"])
    }

    func testReadsMessagesOldestFirstAndEngineErrors() async throws {
        let transport = FakeTransport()
        let page = try JSONValue.parse(try Fixture.data("engine-messages.json"))
        let reversed: JSONValue = ["data": .array((page["data"]?.arrayValue ?? []).reversed()), "cursor": .object([:])]
        transport.enqueue(data: try jsonBody(reversed))
        transport.enqueue(status: 404, json: "{\"_tag\":\"SessionNotFoundError\",\"message\":\"Session not found\"}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let messages = try await client.messages(sessionID: "ses_1")
        XCTAssertEqual(messages.first?.id, "msg_29ed07bf5001RXfD1mZNIDdTcU")
        XCTAssertEqual(transport.recorded[0].url?.query, "order=desc&limit=200")
        do {
            try await client.delete(sessionID: "ses_gone")
            XCTFail("expected an error")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .http(status: 404, code: "SessionNotFoundError", message: "Session not found"))
        }
    }

    func testModelCatalogMapsConsoleModelsToTheEngineProvider() throws {
        let providers = try JSONDecoder().decode(ConsoleProviderList.self, from: try Fixture.data("console-llm-providers.json")).llmProviders
        let options = ModelCatalog.options(console: providers, engine: [], defaultModelID: nil)
        XCTAssertEqual(options.map(\.id), ["paraframes/qwen-coder", "paraframes/gpt-5", "paraframes/claude-opus"])
        XCTAssertEqual(options.filter(\.isDefault).map(\.id), ["paraframes/qwen-coder"])
        XCTAssertEqual(options[1].automationRef, AutomationModelRef(providerId: "lpr_seyali", modelId: "gpt-5"))
        XCTAssertEqual(ModelCatalog.preferred(options, session: EngineModelRef(providerID: "paraframes", id: "gpt-5", variant: "default"))?.id, "paraframes/gpt-5")
        XCTAssertEqual(ModelCatalog.preferred(options, session: nil)?.id, "paraframes/qwen-coder")

        let engineOnly = [EngineModel(id: "mock-model", providerID: "paraframes", name: "Mock", enabled: true, status: "active"),
                          EngineModel(id: "other", providerID: "elsewhere", name: "Other", enabled: true, status: "active")]
        XCTAssertEqual(ModelCatalog.options(console: [], engine: engineOnly, defaultModelID: "mock-model").map(\.id), ["paraframes/mock-model"])
    }
}
