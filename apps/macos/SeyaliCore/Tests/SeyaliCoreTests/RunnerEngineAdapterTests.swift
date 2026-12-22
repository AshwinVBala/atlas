import XCTest
@testable import SeyaliCore

/// Console commands as engine actions: folders, idempotent creation and sends, the session states the phone sees,
/// transcript pages, pending requests and answers.
final class RunnerEngineAdapterTests: XCTestCase {
    private var root: URL!
    private var docs: String!
    private var engine: FakeRunnerEngine!
    private var adapter: RunnerEngineAdapter!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("runner-adapter-\(UUID().uuidString)")
        docs = WorkspacePath.normalize(root.appendingPathComponent("Launch docs").path)
        try FileManager.default.createDirectory(atPath: docs, withIntermediateDirectories: true)
        engine = FakeRunnerEngine(folders: [RunnerFolder(path: docs, active: true)])
        adapter = RunnerEngineAdapter(engine: engine, folderBook: RunnerFolderBook(url: nil), owner: "owner-1", clock: { 1_766_400_000_000 })
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private var docsId: String { RunnerWorkspaceID.make(docs) }

    private func command(_ id: String = "rsc_1", workspace: String?, model: RunnerModel? = nil) -> RunnerCommand {
        RunnerCommand(commandId: id, kind: .create, title: "Draft the launch email", prompt: "Draft the launch email", model: model,
                      expiresAt: .max, workspaceId: workspace)
    }

    func testCreateStartsASessionWithTheCommandsIdInTheFolderAndShowsItInTheSidebar() async throws {
        let receipt = try await adapter.create(command(workspace: docsId, model: RunnerModel(providerId: "lpr_seyali", modelId: "qwen-coder")))
        XCTAssertEqual(receipt, RunnerReceipt(sessionId: "ses_rsc1", workspaceId: docsId))
        let created = try XCTUnwrap(engine.created.first)
        XCTAssertEqual(created.directory, docs)
        XCTAssertEqual(created.model, EngineModelRef(providerID: "paraframes", id: "qwen-coder"))
        XCTAssertEqual(created.metadata?["seyaliRemoteCommand"]?.stringValue, "rsc_1")
        XCTAssertEqual(engine.started, ["ses_rsc1"])

        // A replay gets the same session back; a session with that id from someone else is never taken over.
        let value1 = try await adapter.create(command(workspace: docsId))
        XCTAssertEqual(value1, receipt)
        let stranger = RunnerEngineAdapter(engine: engine, folderBook: RunnerFolderBook(url: nil), owner: "owner-2")
        await XCTAssertRunnerFailure("session_conflict") { _ = try await stranger.create(self.command(workspace: self.docsId)) }
    }

    func testCreateWithoutAFolderUsesTheActiveOne() async throws {
        let value2 = try await adapter.create(command(workspace: nil)).workspaceId
        XCTAssertEqual(value2, docsId)
        engine.folderList = [RunnerFolder(path: docs, active: false)]
        await XCTAssertRunnerFailure("workspace_unavailable") { _ = try await self.adapter.create(self.command("rsc_2", workspace: nil)) }
    }

    func testAFolderThatLeftTheSidebarIsAddedBackOnlyWhenItIsStillOnDisk() async throws {
        let other = WorkspacePath.normalize(root.appendingPathComponent("Payments").path)
        try FileManager.default.createDirectory(atPath: other, withIntermediateDirectories: true)
        engine.folderList = [RunnerFolder(path: docs, active: true), RunnerFolder(path: other, active: false)]
        _ = await adapter.inventory(label: "Mac", appVersion: "1.0")
        engine.folderList = [RunnerFolder(path: docs, active: true)]
        let receipt = try await adapter.create(command(workspace: RunnerWorkspaceID.make(other)))
        XCTAssertEqual(receipt.workspaceId, RunnerWorkspaceID.make(other))
        XCTAssertEqual(engine.included, [other])

        try FileManager.default.removeItem(atPath: other)
        engine.folderList = [RunnerFolder(path: docs, active: true)]
        do {
            _ = try await adapter.create(command("rsc_3", workspace: RunnerWorkspaceID.make(other)))
            XCTFail("a folder that is gone fails the command")
        } catch let failure as RunnerFailure {
            XCTAssertEqual(failure.code, "workspace_unavailable")
            XCTAssertEqual(failure.message, "The folder Payments is no longer on this Mac.")
        }
        XCTAssertEqual(engine.included, [other])
        await XCTAssertRunnerFailure("workspace_unavailable") { _ = try await self.adapter.create(self.command("rsc_4", workspace: "ws_unknown")) }
    }

    func testAttachOnlyConfirmsASessionInThatFolder() async throws {
        engine.add(RunnerEngineSession(id: "ses_local", title: "Quarterly numbers", directory: docs + "/notes", updated: 1))
        engine.add(RunnerEngineSession(id: "ses_elsewhere", title: "Other", directory: "/tmp", updated: 1))
        let attach = { (session: String) in
            RunnerCommand(commandId: "rsc_a", kind: .attach, title: "x", prompt: nil, model: nil, expiresAt: .max, workspaceId: self.docsId, sessionId: session)
        }
        let value3 = try await adapter.attach(attach("ses_local"))
        XCTAssertEqual(value3, RunnerReceipt(sessionId: "ses_local", workspaceId: docsId))
        await XCTAssertRunnerFailure("session_unavailable") { _ = try await self.adapter.attach(attach("ses_elsewhere")) }
        await XCTAssertRunnerFailure("session_unavailable") { _ = try await self.adapter.attach(attach("ses_missing")) }
        XCTAssertTrue(engine.prompts.isEmpty, "an attach sends nothing")
    }

    /// On a Mac `/var` links to `/private/var`: the sidebar keeps the resolved path, the engine reports the one it was given.
    func testAttachFindsASessionWhoseFolderTheEngineNamesThroughALink() async throws {
        let link = root.appendingPathComponent("link").path
        try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: root.path)
        engine.add(RunnerEngineSession(id: "ses_linked", title: "Typed on the Mac", directory: link + "/Launch docs/", updated: 1))
        let attach = RunnerCommand(commandId: "rsc_l", kind: .attach, title: "x", prompt: nil, model: nil, expiresAt: .max, workspaceId: docsId, sessionId: "ses_linked")
        let receipt = try await adapter.attach(attach)
        XCTAssertEqual(receipt, RunnerReceipt(sessionId: "ses_linked", workspaceId: docsId))
    }

    func testSendUsesTheStableIdAndNeverSendsItTwice() async throws {
        let receipt = try await adapter.create(command(workspace: docsId))
        let first = try await adapter.send(receipt, prompt: "Add a PS", messageId: "msg_ps", model: RunnerModel(providerId: "lpr_seyali", modelId: "gpt-5"))
        XCTAssertEqual(first, RunnerSendResult(messageId: "msg_ps", alreadyPresent: false))
        XCTAssertEqual(engine.prompts.map(\.messageID), ["msg_ps"])
        XCTAssertEqual(engine.switched, [EngineModelRef(providerID: "paraframes", id: "gpt-5")])
        let again = try await adapter.send(receipt, prompt: "Add a PS", messageId: "msg_ps", model: nil)
        XCTAssertTrue(again.alreadyPresent)
        XCTAssertEqual(engine.prompts.count, 1)
    }

    func testObservationMapsTheEngineToTheDocsStates() async throws {
        let receipt = RunnerReceipt(sessionId: "ses_1", workspaceId: docsId)
        engine.add(RunnerEngineSession(id: "ses_1", title: "Test", directory: docs, model: EngineModelRef(providerID: "paraframes", id: "mock-model"), updated: 1))
        engine.messages["ses_1"] = try EngineFixture.messages()

        var observed = try await adapter.observe(receipt)
        XCTAssertEqual(observed.progress.status, .idle)
        XCTAssertEqual(observed.progress.finalText, "Hello **world**.\n\n```swift\nlet x = 1\n```")
        XCTAssertEqual(observed.progress.model, RunnerModel(providerId: "lpr_seyali", modelId: "mock-model"))
        XCTAssertEqual(observed.progress.messageCount, 3)
        XCTAssertEqual(observed.lastUserMessageId, "msg_29ed07bf5001RXfD1mZNIDdTcU")
        XCTAssertTrue(observed.repliedAfterLastUser)
        XCTAssertNil(observed.progress.latestStep, "only while it works")

        engine.running = ["ses_1"]
        observed = try await adapter.observe(receipt)
        XCTAssertEqual(observed.progress.status, .running)
        XCTAssertEqual(observed.progress.latestStep, "Ran Print a greeting")
        XCTAssertNil(observed.progress.finalText)

        engine.permissionRows["ses_1"] = try EngineFixture.permissions().map { request in
            var owned = request
            owned.sessionID = "ses_1"
            return owned
        }
        observed = try await adapter.observe(receipt)
        XCTAssertEqual(observed.progress.status, .waiting)
        XCTAssertEqual(observed.progress.waitingFor, .permission)
        XCTAssertEqual(observed.progress.pending, .permission(requestId: "per_29ed0e808001fjd5K1AFmXVRTW", title: "Run a command", detail: "",
                                                              command: "echo hello-from-tool"))

        engine.running = []
        engine.messages["ses_1"]?.append(try EngineFixture.message(#"{"id":"msg_idle2","type":"idle","outcome":"failed","error":{"type":"ProviderAuthError","message":"401 Unauthorized"},"time":{"created":2}}"#))
        observed = try await adapter.observe(receipt)
        XCTAssertEqual(observed.progress.status, .error)
        XCTAssertEqual(observed.progress.error?.code, "provider_auth_failed")

        observed = try await adapter.observe(RunnerReceipt(sessionId: "ses_gone", workspaceId: docsId))
        XCTAssertEqual(observed.progress.error?.code, "session_not_found")
    }

    func testTranscriptPagesFollowCursorsAndStayWithinLimits() async throws {
        let receipt = RunnerReceipt(sessionId: "ses_1", workspaceId: docsId)
        engine.add(RunnerEngineSession(id: "ses_1", title: "Test", directory: docs, updated: 1))
        engine.messages["ses_1"] = try EngineFixture.messages()
        let newest = try await adapter.read(receipt, RunnerReadInput(from: "end", cursor: nil, limit: 2))
        XCTAssertEqual(newest.messages.map(\.role), [.assistant, .assistant])
        XCTAssertEqual(newest.messageCount, 3)
        XCTAssertEqual(newest.historyScope, "full")
        XCTAssertEqual(newest.title, "Test")
        let older = try await adapter.read(receipt, RunnerReadInput(from: "end", cursor: newest.nextCursor, limit: 2))
        XCTAssertEqual(older.messages.map(\.text), ["please use a tool"])
        XCTAssertNil(older.nextCursor)
        let tool = try XCTUnwrap(newest.messages.first?.toolCalls.first)
        XCTAssertEqual(tool.name, "bash")
        XCTAssertEqual(tool.status, "completed")
        XCTAssertTrue(tool.output?.contains("hello-from-tool") == true)
        XCTAssertEqual(newest.messages.first?.parts?.count, 3, "reasoning, text and the tool step, in order")
        await XCTAssertRunnerFailure("invalid_cursor") { _ = try await self.adapter.read(receipt, RunnerReadInput(from: "start", cursor: "msg_nope", limit: 5)) }

        let long = String(repeating: "a", count: 30_000)
        let page = try RunnerTranscript.page(messages: [try EngineFixture.message(#"{"id":"msg_u","type":"user","text":"\#(long)","time":{"created":1}}"#)],
                                             input: RunnerReadInput(), title: nil, running: false, pending: nil, pendingItems: nil, completeHistory: true)
        XCTAssertEqual(page.messages.first?.text.count, 20_000)
        XCTAssertEqual(page.messages.first?.truncated, true)
    }

    func testAnswersAreCheckedAgainstTheLiveRequest() async throws {
        let receipt = RunnerReceipt(sessionId: "ses_1", workspaceId: docsId)
        engine.add(RunnerEngineSession(id: "ses_1", title: "Test", directory: docs, updated: 1))
        engine.permissionRows["ses_1"] = [PermissionRequest(id: "per_1", sessionID: "ses_1", action: "edit", resources: ["src/a.ts"], save: ["src/*"])]
        let form = try JSONValue.parse(#"""
            {"id":"frm_1","sessionID":"ses_1","fields":[
              {"key":"tone","type":"string","title":"Tone","description":"Which tone?","options":[{"value":"formal","label":"Formal"},{"value":"friendly","label":"Friendly"}],"custom":false},
              {"key":"ps","type":"boolean","title":"Add a PS?"},
              {"key":"count","type":"integer","title":"How many drafts?","minimum":1,"maximum":3},
              {"key":"lang","type":"string","hidden":true,"default":"en"}]}
            """#)
        engine.formRows["ses_1"] = [form]

        let read = try await adapter.read(receipt, RunnerReadInput())
        XCTAssertEqual(read.pendingItems?.count, 2, "every open request is listed for the phone")
        await XCTAssertRunnerFailure("invalid_answer") { try await self.adapter.answer(receipt, .permission(requestId: "per_1", decision: "always")) }
        await XCTAssertRunnerFailure("invalid_answer") { try await self.adapter.answer(receipt, .dismiss(requestId: "per_1")) }
        try await adapter.answer(receipt, .permission(requestId: "per_1", decision: "once"))
        XCTAssertEqual(engine.permissionReplies.map(\.1), [.once])
        await XCTAssertRunnerFailure("stale_request") { try await self.adapter.answer(receipt, .permission(requestId: "per_gone", decision: "reject")) }
        await XCTAssertRunnerFailure("invalid_answer") { try await self.adapter.answer(receipt, .question(requestId: "frm_1", answers: [["Casual"], ["Yes"], ["2"]])) }
        await XCTAssertRunnerFailure("invalid_answer") { try await self.adapter.answer(receipt, .question(requestId: "frm_1", answers: [["Formal"], ["Yes"], ["9"]])) }

        try await adapter.answer(receipt, .question(requestId: "frm_1", answers: [["Friendly"], ["No"], ["2"]]))
        XCTAssertEqual(engine.formReplies.first?.1, ["tone": "friendly", "ps": false, "count": 2, "lang": "en"])
        try await adapter.answer(receipt, .dismiss(requestId: "frm_1"))
        XCTAssertEqual(engine.cancelled, ["frm_1"])
        let question = try XCTUnwrap(RunnerTranscript.form(form))
        guard case .question(_, let questions) = question.pending else { return XCTFail("a form is a question") }
        XCTAssertEqual(questions.map(\.header), ["Tone", "Add a PS?", "How many drafts?"], "hidden fields are not asked")
        XCTAssertEqual(questions[1].options.map(\.label), ["Yes", "No"])
        XCTAssertFalse(questions[0].custom)
    }

    func testStopOnlyStopsTheTurnItWasPinnedTo() async throws {
        let receipt = try await adapter.create(command(workspace: docsId))
        _ = try await adapter.send(receipt, prompt: "First", messageId: "msg_a", model: nil)
        let value4 = try await adapter.stop(receipt, messageId: "msg_other")
        XCTAssertEqual(value4, RunnerStopResult(stopped: false, reason: "different_turn"))
        XCTAssertEqual(engine.interrupts, 0)
        engine.running = [receipt.sessionId]
        let value5 = try await adapter.stop(receipt, messageId: "msg_a")
        XCTAssertEqual(value5, RunnerStopResult(stopped: true, reason: nil))
        XCTAssertEqual(engine.interrupts, 1)
    }

    func testInventoryAndSessionListTellTheConsoleNamesNotPaths() async throws {
        engine.options = [
            ModelOption(engineRef: EngineModelRef(providerID: "paraframes", id: "qwen-coder"),
                        automationRef: AutomationModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"), name: "Qwen Coder", isDefault: true),
        ]
        engine.folderList.append(RunnerFolder(path: root.appendingPathComponent("gone").path, active: false))
        let inventory = await adapter.inventory(label: "Dev's MacBook Pro", appVersion: "1.0.0")
        XCTAssertEqual(inventory.computer, .init(label: "Dev's MacBook Pro", platform: "darwin", appVersion: "1.0.0"))
        XCTAssertEqual(inventory.workspaces, [.init(workspaceId: docsId, name: "Launch docs", active: true, engine: "v2",
                                                    defaultModel: RunnerModel(providerId: "lpr_seyali", modelId: "qwen-coder"),
                                                    models: [.init(providerId: "lpr_seyali", modelId: "qwen-coder", name: "Qwen Coder")])])
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(inventory), as: UTF8.self).contains(root.path), "no path leaves the Mac")

        engine.add(RunnerEngineSession(id: "ses_old", title: "Old", directory: docs, updated: 1_000))
        engine.add(RunnerEngineSession(id: "ses_new", title: "New", directory: docs, updated: 2_000, busy: true))
        engine.add(RunnerEngineSession(id: "ses_child", parentID: "ses_new", title: "Helper", directory: docs, updated: 3_000))
        let sessions = try await adapter.sessionList()
        XCTAssertEqual(sessions, [
            .init(workspaceId: docsId, sessionId: "ses_new", title: "New", engine: "v2", updatedAt: 2_000, working: true),
            .init(workspaceId: docsId, sessionId: "ses_old", title: "Old", engine: "v2", updatedAt: 1_000, working: false),
        ])
    }

    func testTheEngineCallsTheRunnerAddsCarryTheIdsThatMakeThemReplayable() async throws {
        let transport = FakeTransport()
        let client = EngineClient(baseURL: URL(string: "http://127.0.0.1:4096")!, password: "pw", transport: transport)
        transport.enqueue(json: try Fixture.text("engine-session.json"))
        _ = try await client.runnerCreateSession(directory: "/Users/dev/docs", id: "ses_rsc1", title: "Draft", model: EngineModelRef(providerID: "paraframes", id: "qwen-coder"),
                                                 metadata: ["seyaliRemoteCommand": "rsc_1"], transport: transport)
        transport.enqueue(json: #"{"data":{"id":"msg_ps","type":"user"}}"#)
        try await client.runnerPrompt(sessionID: "ses_rsc1", messageID: "msg_ps", text: "Add a PS", transport: transport)
        transport.enqueue(json: #"{"data":{"ses_rsc1":{"type":"running"}}}"#)
        let active = try await client.runnerActiveSessions(transport: transport)
        transport.enqueue(json: #"{"data":[{"id":"frm_1","fields":[]}]}"#)
        let forms = try await client.runnerForms(sessionID: "ses_rsc1", transport: transport)
        transport.enqueue(json: "{}")
        try await client.runnerReplyForm(sessionID: "ses_rsc1", formID: "frm_1", values: ["tone": "friendly"], transport: transport)
        transport.enqueue(status: 204, json: "")
        try await client.runnerCancelForm(sessionID: "ses_rsc1", formID: "frm_1", transport: transport)

        let requests = transport.recorded
        XCTAssertEqual(requests.map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" }, [
            "POST /api/session", "POST /api/session/ses_rsc1/prompt", "GET /api/session/active", "GET /api/session/ses_rsc1/form",
            "POST /api/session/ses_rsc1/form/frm_1/reply", "DELETE /api/session/ses_rsc1/form/frm_1",
        ])
        let create = try JSONValue.parse(requests[0].httpBody ?? Data())
        XCTAssertEqual(create["id"], "ses_rsc1")
        XCTAssertEqual(create["location"]?["directory"], "/Users/dev/docs")
        XCTAssertEqual(create["metadata"]?["seyaliRemoteCommand"], "rsc_1")
        XCTAssertEqual(try JSONValue.parse(requests[1].httpBody ?? Data()), ["id": "msg_ps", "text": "Add a PS"])
        XCTAssertEqual(try JSONValue.parse(requests[4].httpBody ?? Data()), ["answer": ["tone": "friendly"]])
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), client.authorization)
        XCTAssertEqual(active, ["ses_rsc1"])
        XCTAssertEqual(forms.count, 1)
    }

    func testEngineSessionsDecodeWithTheirFolderAndMetadata() throws {
        struct Envelope: Decodable { var data: RunnerEngineSession }
        let session = try JSONDecoder().decode(Envelope.self, from: Fixture.data("engine-session.json")).data
        XCTAssertEqual(session.directory, "/Users/dev/Projects/demo")
        XCTAssertEqual(session.title, "Test")
        XCTAssertFalse(session.busy)
        XCTAssertEqual(session.updated, 1_797_960_793_018)
    }
}

// MARK: Helpers

func XCTAssertRunnerFailure(_ code: String, file: StaticString = #filePath, line: UInt = #line, _ body: () async throws -> Void) async {
    do {
        try await body()
        XCTFail("expected \(code)", file: file, line: line)
    } catch let failure as RunnerFailure {
        XCTAssertEqual(failure.code, code, failure.message, file: file, line: line)
    } catch {
        XCTFail("expected \(code), got \(error)", file: file, line: line)
    }
}

enum EngineFixture {
    static func messages() throws -> [EngineMessage] {
        struct Page: Decodable { var data: [EngineMessage] }
        return try JSONDecoder().decode(Page.self, from: Fixture.data("engine-messages.json")).data
    }

    static func permissions() throws -> [PermissionRequest] {
        struct Page: Decodable { var data: [PermissionRequest] }
        return try JSONDecoder().decode(Page.self, from: Fixture.data("engine-permissions.json")).data
    }

    static func message(_ json: String) throws -> EngineMessage {
        try JSONDecoder().decode(EngineMessage.self, from: Data(json.utf8))
    }
}

/// An engine in memory: sessions, messages, requests, and every call the runner made.
final class FakeRunnerEngine: RunnerEngine, @unchecked Sendable {
    private let lock = NSLock()
    private var state = State()

    struct State {
        var folders: [RunnerFolder] = []
        var options: [ModelOption] = []
        var sessions: [String: RunnerEngineSession] = [:]
        var messages: [String: [EngineMessage]] = [:]
        var running: Set<String> = []
        var permissionRows: [String: [PermissionRequest]] = [:]
        var formRows: [String: [JSONValue]] = [:]
        var created: [RunnerEngineSession] = []
        var started: [String] = []
        var included: [String] = []
        var prompts: [(sessionID: String, messageID: String, text: String)] = []
        var switched: [EngineModelRef] = []
        var permissionReplies: [(String, PermissionDecision)] = []
        var formReplies: [(String, [String: JSONValue])] = []
        var cancelled: [String] = []
        var interrupts = 0
        var unreachable = false
    }

    init(folders: [RunnerFolder] = []) {
        state.folders = folders
    }

    private func with<T>(_ body: (inout State) throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body(&state)
    }

    var folderList: [RunnerFolder] { get { with { $0.folders } } set { with { $0.folders = newValue } } }
    var options: [ModelOption] { get { with { $0.options } } set { with { $0.options = newValue } } }
    var messages: [String: [EngineMessage]] { get { with { $0.messages } } set { with { $0.messages = newValue } } }
    var running: Set<String> { get { with { $0.running } } set { with { $0.running = newValue } } }
    var permissionRows: [String: [PermissionRequest]] { get { with { $0.permissionRows } } set { with { $0.permissionRows = newValue } } }
    var formRows: [String: [JSONValue]] { get { with { $0.formRows } } set { with { $0.formRows = newValue } } }
    var unreachable: Bool { get { with { $0.unreachable } } set { with { $0.unreachable = newValue } } }
    var created: [RunnerEngineSession] { with { $0.created } }
    var started: [String] { with { $0.started } }
    var included: [String] { with { $0.included } }
    var prompts: [(sessionID: String, messageID: String, text: String)] { with { $0.prompts } }
    var switched: [EngineModelRef] { with { $0.switched } }
    var permissionReplies: [(String, PermissionDecision)] { with { $0.permissionReplies } }
    var formReplies: [(String, [String: JSONValue])] { with { $0.formReplies } }
    var cancelled: [String] { with { $0.cancelled } }
    var interrupts: Int { with { $0.interrupts } }

    func add(_ session: RunnerEngineSession) {
        with { $0.sessions[session.id] = session }
    }

    private func reachable() throws {
        if unreachable { throw SeyaliError.engineUnavailable("The engine is not running.") }
    }

    private func notFound() -> SeyaliError {
        .http(status: 404, code: "SessionNotFoundError", message: "Session not found")
    }

    func folders() async -> [RunnerFolder] { folderList }

    func includeFolder(_ path: String) async -> Bool {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue else { return false }
        with {
            $0.included.append(path)
            $0.folders.append(RunnerFolder(path: path, active: false))
        }
        return true
    }

    func modelOptions() async -> [ModelOption] { options }

    func sessionStarted(_ session: RunnerEngineSession) async {
        with { $0.started.append(session.id) }
    }

    func session(id: String) async throws -> RunnerEngineSession {
        try reachable()
        guard let session = with({ $0.sessions[id] }) else { throw notFound() }
        var current = session
        current.busy = running.contains(id)
        return current
    }

    func sessions(directory: String, limit: Int) async throws -> [RunnerEngineSession] {
        try reachable()
        return with { state in
            state.sessions.values.filter { $0.directory == directory && $0.parentID == nil }.sorted { $0.updated > $1.updated }
        }
    }

    func createSession(directory: String, id: String, title: String, model: EngineModelRef?, metadata: [String: JSONValue]) async throws -> RunnerEngineSession {
        try reachable()
        return with { state in
            if let existing = state.sessions[id] { return existing }
            let session = RunnerEngineSession(id: id, title: title, directory: directory, model: model, metadata: .object(metadata), updated: 1)
            state.sessions[id] = session
            state.created.append(session)
            return session
        }
    }

    func messages(sessionID: String, limit: Int) async throws -> [EngineMessage] {
        try reachable()
        guard with({ $0.sessions[sessionID] }) != nil else { throw notFound() }
        return Array(with { $0.messages[sessionID] ?? [] }.suffix(limit))
    }

    func isRunning(sessionID: String) async throws -> Bool {
        try reachable()
        return running.contains(sessionID)
    }

    func switchModel(sessionID: String, model: EngineModelRef) async throws {
        with {
            $0.switched.append(model)
            $0.sessions[sessionID]?.model = model
        }
    }

    func prompt(sessionID: String, messageID: String, text: String) async throws {
        try reachable()
        let message = try EngineFixture.message(#"{"id":"\#(messageID)","type":"user","text":"\#(text)","time":{"created":5}}"#)
        with { state in
            guard !(state.messages[sessionID] ?? []).contains(where: { $0.id == messageID }) else { return }
            state.prompts.append((sessionID, messageID, text))
            state.messages[sessionID, default: []].append(message)
        }
    }

    func interrupt(sessionID: String) async throws -> Bool {
        with {
            $0.interrupts += 1
            return $0.running.remove(sessionID) != nil
        }
    }

    func permissions(sessionID: String) async throws -> [PermissionRequest] { permissionRows[sessionID] ?? [] }

    func forms(sessionID: String) async throws -> [JSONValue] { formRows[sessionID] ?? [] }

    func replyPermission(sessionID: String, requestID: String, decision: PermissionDecision) async throws {
        with {
            $0.permissionReplies.append((requestID, decision))
            $0.permissionRows[sessionID]?.removeAll(where: { $0.id == requestID })
        }
    }

    func replyForm(sessionID: String, formID: String, values: [String: JSONValue]) async throws {
        with { $0.formReplies.append((formID, values)) }
    }

    func cancelForm(sessionID: String, formID: String) async throws {
        with {
            $0.cancelled.append(formID)
            $0.formRows[sessionID]?.removeAll(where: { $0["id"]?.stringValue == formID })
        }
    }
}
