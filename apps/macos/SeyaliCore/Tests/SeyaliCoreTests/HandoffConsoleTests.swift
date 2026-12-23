import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import SeyaliCore

/// The console's cloud handoff answers, recorded from the real console by `apps/macos/Scripts/record-handoff-fixtures.mts`.
final class HandoffConsoleTests: XCTestCase {
    func testSettingsDecodeAndSayWhenCheckpointsAreSaved() throws {
        let off = try JSONDecoder().decode(HandoffSettings.self, from: try Fixture.data("handoff-settings-off.json"))
        XCTAssertTrue(off.organization.enabled)
        XCTAssertFalse(off.computer.enabled)
        XCTAssertFalse(off.savesCheckpoints)
        let on = try HandoffFixtures.settings()
        XCTAssertTrue(on.savesCheckpoints)
        XCTAssertEqual(on.limits.maxFileBytes, 104_857_600)
        XCTAssertEqual(on.limits.maxFiles, 100_000)
        XCTAssertEqual(on.offlineMoveMs, 120_000)
        XCTAssertEqual(on.defaultIgnores, HandoffFileSet.defaultIgnores)
    }

    func testRecordedAnswersDecode() throws {
        let status = try JSONValue.parse(try Fixture.data("handoff-status.json"))
        XCTAssertEqual(status["handoff"]?["state"]?.stringValue, "local")
        let begun = try JSONDecoder().decode(HandoffBeginAnswer.self, from: try Fixture.data("handoff-begin.json"))
        XCTAssertEqual(begun.missing.count, 4, "three files and the session export")
        let committed = try JSONDecoder().decode(HandoffCommitAnswer.self, from: try Fixture.data("handoff-commit.json"))
        XCTAssertEqual(committed.handoff.state, .checkpointed)
        XCTAssertEqual(committed.handoff.checkpoint?.files, 4)
        let leave = try JSONDecoder().decode(HandoffLeaveAnswer.self, from: try Fixture.data("handoff-leave.json"))
        XCTAssertEqual(leave.items.map(\.moving), [true, false])
        XCTAssertEqual(leave.items[1].reason?.code, "no_checkpoint")
        XCTAssertNil(leave.items[1].handoff)
        struct Page: Decodable { var items: [Handoff] }
        let returns = try JSONDecoder().decode(Page.self, from: try Fixture.data("handoff-returns.json")).items
        XCTAssertEqual(returns.first?.state, .returning)
        XCTAssertTrue(returns.first?.state.inCloud ?? false)
        XCTAssertTrue(returns.first?.returnReady ?? false)
        XCTAssertNotNil(returns.first?.packagePath)
        let package = try JSONDecoder().decode(HandoffReturnPackage.self, from: try Fixture.data("handoff-return.json"))
        XCTAssertTrue(package.resume)
        XCTAssertEqual(package.changes.map(\.path), ["README.md", "notes.md", "out.txt", "src/app.ts"])
        XCTAssertEqual(package.changes[1].action, .delete)
        XCTAssertNil(package.changes[0].base)
        XCTAssertEqual(package.changes[3].base?.kind, .file)
        struct Ack: Decodable { var handoff: Handoff }
        XCTAssertEqual(try JSONDecoder().decode(Ack.self, from: try Fixture.data("handoff-ack.json")).handoff.state, .returned)
    }

    func testRequestsCarryTheRunnerTokenAndExactPaths() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("handoff-settings.json"))
        transport.enqueue(data: try Fixture.data("handoff-status.json"))
        transport.enqueue(data: try Fixture.data("handoff-returns.json"))
        transport.enqueue(data: try Fixture.data("handoff-ack.json"))
        transport.enqueue(data: try Fixture.data("handoff-discard.json"))
        let console = try HandoffFixtures.client(transport)
        _ = try await console.setEnabled(true)
        let tracked = try await console.report(HandoffStatusReport(workspaceId: "ws_1", sessionId: "ses_1", folderName: "launch", status: .running, lastStepAt: nil))
        XCTAssertEqual(tracked?.state, .local)
        _ = try await console.returns(waitMs: 50_000)
        try await console.acknowledge(handoffId: "hof_1", conflicts: 2)
        let discarded = try await console.discard(workspaceId: "ws_1", sessionId: "ses_1")
        XCTAssertFalse(discarded, "the recorded discard came after the return, when nothing was active")
        let requests = transport.recorded
        XCTAssertEqual(requests.map { "\($0.httpMethod ?? "") \($0.path)" }, [
            "PUT /api/den/v1/handoff/settings", "PUT /api/den/v1/handoff/status", "GET /api/den/v1/handoff/returns",
            "POST /api/den/v1/handoff/sessions/hof_1/ack", "POST /api/den/v1/handoff/discard",
        ])
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Authorization") }, Array(repeating: "Bearer runner-token", count: 5))
        XCTAssertEqual(requests[1].bodyJSON?["lastStepAt"], .null, "a session without a finished step sends null")
        XCTAssertEqual(requests[2].url?.query, "waitMs=20000", "the wait is capped at 20 seconds")
        XCTAssertEqual(requests[3].bodyJSON, .object(["applied": .bool(true), "conflicts": .number(2)]))
    }

    func testErrorsKeepTheConsoleCodeMessageAndDetails() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 413, data: try Fixture.data("handoff-error-file-too-large.json"))
        let console = try HandoffFixtures.client(transport)
        let request = HandoffBeginRequest(workspaceId: "ws", sessionId: "ses", folderName: "f", sessionStatus: .running, stepAt: 1,
                                          baseCheckpointId: nil, git: false, ignores: [], session: HandoffBlobRef(sha256: String(repeating: "a", count: 64), size: 2),
                                          files: [], deleted: [])
        do {
            _ = try await console.begin(request)
            XCTFail("expected an error")
        } catch let error as RunnerHTTPError {
            XCTAssertEqual(error.code, "file_too_large")
            XCTAssertTrue(error.message.contains("video.mov"))
            XCTAssertEqual(error.details?["files"]?[0]?["path"]?.stringValue, "video.mov")
        }
    }

    func testA401MintsANewTokenOnceAndPlainHttpIsRefusedOffThisMac() async throws {
        final class Tokens: HandoffTokenSource, @unchecked Sendable {
            var issued = ["old", "new"]
            var rejected: [String] = []
            func runnerToken() async throws -> String { issued.first ?? "none" }
            func tokenRejected(_ token: String) async {
                rejected.append(token)
                issued.removeFirst()
            }
        }
        let tokens = Tokens()
        let transport = FakeTransport()
        transport.enqueue(status: 401, json: #"{"error":"invalid_token","message":"expired"}"#)
        transport.enqueue(data: try Fixture.data("handoff-settings.json"))
        let console = try HandoffConsole(console: HandoffFixtures.console, tokens: tokens, transport: transport)
        _ = try await console.settings()
        XCTAssertEqual(tokens.rejected, ["old"])
        XCTAssertEqual(transport.recorded.last?.value(forHTTPHeaderField: "Authorization"), "Bearer new")
        XCTAssertThrowsError(try HandoffConsole(console: URL(string: "http://console.example.org")!, tokens: HandoffFixedToken("t")))
        XCTAssertNoThrow(try HandoffConsole(console: URL(string: "http://127.0.0.1:8799")!, tokens: HandoffFixedToken("t")))
    }

    func testDownloadsAreCheckedAgainstTheirHash() async throws {
        let blobs = try HandoffFixtures.blobs()
        let transport = FakeTransport()
        let (hash, data) = try XCTUnwrap(blobs.first)
        transport.enqueue(data: data, headers: ["Content-Type": "application/octet-stream"])
        transport.enqueue(data: Data("tampered".utf8), headers: ["Content-Type": "application/octet-stream"])
        let console = try HandoffFixtures.client(transport)
        let downloaded = try await console.download(sha256: hash)
        XCTAssertEqual(downloaded, data)
        XCTAssertEqual(transport.recorded[0].value(forHTTPHeaderField: "Accept"), "application/octet-stream")
        do {
            _ = try await console.download(sha256: hash)
            XCTFail("a blob that does not match its hash is refused")
        } catch let error as HandoffFailure {
            guard case .corrupt = error else { return XCTFail("\(error)") }
        }
    }

    func testThePhoneSeesTheCloudButCannotStartTasksThere() throws {
        let list = try JSONDecoder().decode(ControllerSessionList.self, from: try Fixture.data("handoff-phone-sessions.json"))
        let cloud = try XCTUnwrap(list.computers.first { $0.label == "Cloud" })
        XCTAssertTrue(cloud.isCloud)
        XCTAssertNil(cloud.platform)
        XCTAssertEqual(cloud.platformKind, .cloud)
        XCTAssertTrue(cloud.online)
        XCTAssertFalse(cloud.takesTasks, "the console refuses new tasks on the Cloud")
        let mac = try XCTUnwrap(list.computers.first { !$0.isCloud })
        XCTAssertEqual(mac.kind, "computer")
        XCTAssertEqual(mac.platformKind, .mac)
        XCTAssertEqual(list.sessions.first?.computerId, cloud.computerId)
    }

    func testStreamingHashMatchesTheOneShotHash() {
        var data = Data()
        for index in 0..<300_000 { data.append(UInt8(index % 251)) }
        var hasher = HandoffSHA256()
        hasher.update(data.prefix(70_001))
        hasher.update(data.dropFirst(70_001))
        XCTAssertEqual(hasher.finish(), RunnerSHA256.hex(data))
        XCTAssertEqual(HandoffSHA256.hex(Data("abc".utf8)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(HandoffSHA256.hex(Data()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    }
}
