import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import SeyaliCore

/// Which files a checkpoint holds, the size caps, and the manifest, delta and uploads against recorded console answers.
final class HandoffCheckpointTests: XCTestCase {
    // MARK: The file set

    func testOtherFoldersSkipTheDefaultIgnoresGitAndNeverFollowLinks() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("src/app.ts", "a")
        try folder.write("node_modules/left-pad/index.js", "b")
        try folder.write("lib/node_modules/x.js", "c")
        try folder.write("build/out.o", "d")
        try folder.write("docs/build", "a file named build stays")
        try folder.write(".DS_Store", "e")
        try folder.write("deep/.DS_Store", "e")
        try folder.write(".git/config", "f")
        try folder.write("vendor/.git/HEAD", "f")
        try folder.write("run.sh", "#!/bin/sh", mode: 0o755)
        try folder.link("outside", to: "/etc")
        let scan = try HandoffFileSet.scan(folder: folder.url, git: nil)
        XCTAssertFalse(scan.git)
        XCTAssertEqual(scan.ignores, [])
        XCTAssertEqual(scan.files.map(\.path), ["docs/build", "outside", "run.sh", "src/app.ts"])
        XCTAssertEqual(scan.files.first { $0.path == "outside" }?.kind, .symlink(target: "/etc"))
        XCTAssertEqual(scan.files.first { $0.path == "run.sh" }?.mode, 0o755)
    }

    func testGitFoldersListTrackedAndUntrackedFilesGitDoesNotIgnore() throws {
        guard let git = HandoffGit.find() else { throw XCTSkip("git is not installed") }
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        _ = try git.run(["init", "-q"], in: folder.url)
        try folder.write(".gitignore", "*.log\nsecret/\n")
        try folder.write("src/app.ts", "a")
        try folder.write("debug.log", "ignored")
        try folder.write("secret/key.pem", "ignored")
        try folder.write("node_modules/kept.js", "git does not ignore it, so it is kept")
        try folder.write(".git/info/exclude", "*.local\n# a comment\n")
        try folder.write("settings.local", "excluded")
        _ = try git.run(["add", "src/app.ts"], in: folder.url)
        try FileManager.default.removeItem(at: folder.url.appendingPathComponent("src/app.ts"))
        try folder.write("src/new.ts", "b")
        let scan = try HandoffFileSet.scan(folder: folder.url, git: git)
        XCTAssertTrue(scan.git)
        XCTAssertEqual(scan.files.map(\.path), [".gitignore", "node_modules/kept.js", "src/new.ts"], "a tracked file deleted from disk is not listed")
        XCTAssertTrue(scan.ignores.contains("*.local"))
        XCTAssertFalse(scan.ignores.contains("# a comment"))
    }

    func testSizeCapsFailWithASentenceBeforeAnythingIsSent() throws {
        let files = [
            HandoffScannedFile(path: "video.mov", kind: .file, size: 5_000_000, mode: 0o644, modified: 0, inode: 1),
            HandoffScannedFile(path: "a.txt", kind: .file, size: 10, mode: 0o644, modified: 0, inode: 2),
        ]
        let small = HandoffLimits(maxFolderBytes: 4_000_000, maxFileBytes: 1_048_576, maxFiles: 10, maxSessionBytes: 1_000)
        XCTAssertThrowsError(try HandoffFileSet.checkLimits(files, sessionBytes: 10, limits: small)) { error in
            XCTAssertEqual(error.localizedDescription, "A file is over the 1.0 MB limit for one file: video.mov. Ignore them in .gitignore or move them out of the folder.")
        }
        let folderCap = HandoffLimits(maxFolderBytes: 4_000_000, maxFileBytes: 10_000_000, maxFiles: 10, maxSessionBytes: 1_000)
        XCTAssertThrowsError(try HandoffFileSet.checkLimits(files, sessionBytes: 10, limits: folderCap)) { error in
            XCTAssertTrue(error.localizedDescription.hasPrefix("This folder has 4.8 MB to save; the limit is 3.8 MB."))
        }
        let fewFiles = HandoffLimits(maxFolderBytes: 40_000_000, maxFileBytes: 10_000_000, maxFiles: 1, maxSessionBytes: 1_000)
        XCTAssertThrowsError(try HandoffFileSet.checkLimits(files, sessionBytes: 10, limits: fewFiles))
        XCTAssertThrowsError(try HandoffFileSet.checkLimits(files, sessionBytes: 2_000, limits: HandoffLimits(maxSessionBytes: 1_000)))
        XCTAssertNoThrow(try HandoffFileSet.checkLimits(files, sessionBytes: 10, limits: HandoffLimits()))
    }

    func testNamesTheConsoleWouldRefuseStopTheScan() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("back\\slash.txt", "x")
        XCTAssertThrowsError(try HandoffFileSet.scan(folder: folder.url, git: nil)) { error in
            XCTAssertTrue(error.localizedDescription.contains("back\\slash.txt"))
        }
        XCTAssertFalse(HandoffFileSet.isSafeRelativePath("../etc/passwd"))
        XCTAssertFalse(HandoffFileSet.isSafeRelativePath("/etc/passwd"))
        XCTAssertFalse(HandoffFileSet.isSafeRelativePath("a//b"))
        XCTAssertFalse(HandoffFileSet.isSafeRelativePath("a/./b"))
        XCTAssertFalse(HandoffFileSet.isSafeRelativePath(String(repeating: "x", count: 256)))
        XCTAssertTrue(HandoffFileSet.isSafeRelativePath("src/app.ts"))
    }

    // MARK: Checkpoints

    private func checkpointer(_ transport: FakeTransport, store: HandoffStore, engine: FakeHandoffEngine) throws -> HandoffCheckpointer {
        HandoffCheckpointer(console: try HandoffFixtures.client(transport), engine: engine, store: store, git: nil, clock: { 1_797_969_600_000 })
    }

    private func input(_ folder: TemporaryFolder, status: HandoffSessionStatus = .running) -> HandoffCheckpointInput {
        HandoffCheckpointInput(workspaceId: HandoffFixtures.workspaceId, sessionId: HandoffFixtures.sessionId, folder: folder.path,
                               folderName: "launch", status: status, stepAt: 1_797_969_541_000)
    }

    func testTheFirstCheckpointIsFullAndUploadsOnlyWhatTheConsoleLacks() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let export = try Fixture.data("handoff-session-export.json")
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: export])
        let begun = try JSONDecoder().decode(HandoffBeginAnswer.self, from: try Fixture.data("handoff-begin.json"))
        let lacking = Array(begun.missing.prefix(2))
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try HandoffFixtures.begin(missing: lacking))
        transport.enqueue(status: 201, data: try Fixture.data("handoff-upload.json"))
        transport.enqueue(status: 201, data: try Fixture.data("handoff-upload.json"))
        transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        let store = HandoffStore(root: nil)
        let outcome = try await checkpointer(transport, store: store, engine: engine).checkpoint(input(folder), settings: try HandoffFixtures.settings())
        let requests = transport.recorded
        XCTAssertEqual(requests.map { "\($0.httpMethod ?? "") \($0.path)" }, [
            "POST /api/den/v1/handoff/checkpoints", "PUT /api/den/v1/handoff/blobs/\(lacking.sorted()[0])",
            "PUT /api/den/v1/handoff/blobs/\(lacking.sorted()[1])", "POST /api/den/v1/handoff/checkpoints/\(begun.checkpointId)/commit",
        ])
        let body = try XCTUnwrap(requests[0].bodyJSON)
        XCTAssertEqual(body["baseCheckpointId"], .null)
        XCTAssertEqual(body["git"], .bool(false))
        XCTAssertEqual(body["sessionStatus"]?.stringValue, "running")
        XCTAssertEqual(body["session"]?["sha256"]?.stringValue, HandoffSHA256.hex(export))
        let files = try XCTUnwrap(body["files"]?.arrayValue)
        XCTAssertEqual(files.compactMap { $0["path"]?.stringValue }, ["current", "notes.md", "scripts/run.sh", "src/app.ts"])
        XCTAssertEqual(files[0], .object(["path": .string("current"), "kind": .string("symlink"), "target": .string("src/app.ts")]))
        XCTAssertEqual(files[2]["mode"], .number(493))
        XCTAssertEqual(Set(begun.missing), Set(files.compactMap { $0["sha256"]?.stringValue } + [HandoffSHA256.hex(export)]),
                       "the Mac's hashes are the ones the console listed when the recorder sent the same files")
        for request in requests[1...2] {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
            XCTAssertEqual(HandoffSHA256.hex(request.httpBody ?? Data()), request.path.split(separator: "/").last.map(String.init))
        }
        guard case .saved(let committed, let uploaded, _) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertEqual(uploaded, 2)
        XCTAssertEqual(committed.checkpointId, begun.checkpointId)
        XCTAssertEqual(store.committed(workspaceId: HandoffFixtures.workspaceId, sessionId: HandoffFixtures.sessionId)?.entries.count, 4)
    }

    func testLaterCheckpointsSendADeltaAndNothingWhenNothingChanged() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let export = try Fixture.data("handoff-session-export.json")
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: export])
        let store = HandoffStore(root: nil)
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try HandoffFixtures.begin(missing: []))
        transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        let saver = try checkpointer(transport, store: store, engine: engine)
        _ = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())

        let unchanged = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())
        guard case .unchanged = unchanged else { return XCTFail("\(unchanged)") }
        XCTAssertEqual(transport.recorded.count, 2, "nothing changed, nothing sent")

        try folder.write("src/app.ts", "export const version = 3\n")
        try FileManager.default.removeItem(at: folder.url.appendingPathComponent("notes.md"))
        transport.enqueue(status: 201, data: try HandoffFixtures.begin(missing: []))
        transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        _ = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())
        let delta = try XCTUnwrap(transport.recorded[2].bodyJSON)
        let committed = try JSONDecoder().decode(HandoffCommitAnswer.self, from: try Fixture.data("handoff-commit.json"))
        XCTAssertEqual(delta["baseCheckpointId"]?.stringValue, committed.checkpointId)
        XCTAssertEqual(delta["files"]?.arrayValue?.compactMap { $0["path"]?.stringValue }, ["src/app.ts"])
        XCTAssertEqual(delta["deleted"], .array([.string("notes.md")]))
    }

    func testUnchangedFilesAreNotHashedAgain() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: try Fixture.data("handoff-session-export.json")])
        let store = HandoffStore(root: nil)
        let transport = FakeTransport()
        for _ in 0..<2 {
            transport.enqueue(status: 201, data: try HandoffFixtures.begin(missing: []))
            transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        }
        let saver = try checkpointer(transport, store: store, engine: engine)
        _ = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())
        var cached = store.hashes(folder: folder.path)
        XCTAssertEqual(cached.count, 3, "files are cached, links need no hash")
        cached["notes.md"]?.sha256 = String(repeating: "0", count: 64)
        store.saveHashes(cached, folder: folder.path)
        try folder.write("src/app.ts", "export const version = 4\n")
        _ = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())
        let delta = try XCTUnwrap(transport.recorded.last { $0.path.hasSuffix("/checkpoints") }?.bodyJSON)
        let paths = delta["files"]?.arrayValue?.compactMap { $0["path"]?.stringValue } ?? []
        XCTAssertTrue(paths.contains("notes.md"), "the cached hash was used without reading the file")
        XCTAssertTrue(paths.contains("src/app.ts"))
    }

    func testABaseTheConsoleNoLongerHasFallsBackToAFullManifest() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: try Fixture.data("handoff-session-export.json")])
        let store = HandoffStore(root: nil)
        store.setCommitted(HandoffStore.Committed(handoffId: "hof_old", checkpointId: "chk_old", sessionSha256: "x", stepAt: 1, committedAt: 1,
                                                  bytes: 1, git: false, ignores: [], entries: []),
                           workspaceId: HandoffFixtures.workspaceId, sessionId: HandoffFixtures.sessionId)
        let transport = FakeTransport()
        transport.enqueue(status: 409, data: try Fixture.data("handoff-error-base-mismatch.json"))
        transport.enqueue(status: 201, data: try HandoffFixtures.begin(missing: []))
        transport.enqueue(status: 409, data: try Fixture.data("handoff-error-blobs-missing.json"))
        for _ in 0..<4 { transport.enqueue(status: 201, data: try Fixture.data("handoff-upload.json")) }
        transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        let saver = try checkpointer(transport, store: store, engine: engine)
        _ = try await saver.checkpoint(input(folder), settings: try HandoffFixtures.settings())
        let requests = transport.recorded
        XCTAssertEqual(requests[0].bodyJSON?["baseCheckpointId"]?.stringValue, "chk_old")
        XCTAssertEqual(requests[1].bodyJSON?["baseCheckpointId"], .null)
        XCTAssertEqual(requests[1].bodyJSON?["files"]?.arrayValue?.count, 4)
        XCTAssertEqual(requests.filter { $0.httpMethod == "PUT" }.count, 4, "the blobs the commit said were missing are uploaded, then it commits again")
        XCTAssertEqual(requests.last?.path.hasSuffix("/commit"), true)
    }

    // MARK: Quitting

    func testQuittingSavesALastCheckpointThenAsksTheConsoleToMoveNow() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: try Fixture.data("handoff-session-export.json")])
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try Fixture.data("handoff-begin.json"))
        for _ in 0..<4 { transport.enqueue(status: 201, data: try Fixture.data("handoff-upload.json")) }
        transport.enqueue(data: try Fixture.data("handoff-commit.json"))
        transport.enqueue(data: try Fixture.data("handoff-leave.json"))
        let console = try HandoffFixtures.client(transport)
        let saver = HandoffCheckpointer(console: console, engine: engine, store: HandoffStore(root: nil), git: nil)
        let result = await HandoffQuit.leave([input(folder)], checkpointer: saver, console: console, settings: try HandoffFixtures.settings(), timeout: 8)
        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(result.saved, [HandoffFixtures.sessionId])
        XCTAssertEqual(result.moving, [HandoffFixtures.sessionId])
        let leave = try XCTUnwrap(transport.recorded.last)
        XCTAssertEqual(leave.path, "/api/den/v1/handoff/leave")
        XCTAssertEqual(leave.bodyJSON, .object(["sessions": .array([.object([
            "workspaceId": .string(HandoffFixtures.workspaceId), "sessionId": .string(HandoffFixtures.sessionId), "lastStepAt": .number(1_797_969_541_000),
        ])])]))
    }

    func testQuittingNeverWaitsPastItsDeadline() async throws {
        struct Hanging: HTTPTransport {
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                try await Task.sleep(nanoseconds: 30_000_000_000)
                throw SeyaliError.invalidResponse("late")
            }
        }
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let console = try HandoffConsole(console: HandoffFixtures.console, tokens: HandoffFixedToken("t"), transport: Hanging())
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: try Fixture.data("handoff-session-export.json")])
        let saver = HandoffCheckpointer(console: console, engine: engine, store: HandoffStore(root: nil), git: nil)
        let started = Date()
        let result = await HandoffQuit.leave([input(folder)], checkpointer: saver, console: console, settings: try HandoffFixtures.settings(), timeout: 1.5)
        XCTAssertLessThan(Date().timeIntervalSince(started), 3)
        XCTAssertTrue(result.timedOut)
        XCTAssertNil(result.answer)
    }
}
