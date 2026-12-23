import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import SeyaliCore

/// Applying the cloud's file changes three ways, and bringing a session back with the recorded return package.
final class HandoffReturnTests: XCTestCase {
    private func sha(_ text: String) -> String { HandoffSHA256.hex(Data(text.utf8)) }

    private func write(_ path: String, _ text: String, base: String?, mode: Int = 0o644) -> HandoffChange {
        HandoffChange(path: path, action: .write, kind: .file, sha256: sha(text), size: Int64(text.utf8.count), mode: mode,
                      base: base.map { HandoffChange.Base(kind: .file, sha256: sha($0), target: nil) })
    }

    private func delete(_ path: String, base: String) -> HandoffChange {
        HandoffChange(path: path, action: .delete, base: HandoffChange.Base(kind: .file, sha256: sha(base), target: nil))
    }

    private func blobs(_ texts: [String]) -> (String) throws -> Data {
        let table = Dictionary(texts.map { (sha($0), Data($0.utf8)) }, uniquingKeysWith: { first, _ in first })
        return { hash in
            guard let data = table[hash] else { throw HandoffFailure.corrupt("no blob \(hash)") }
            return data
        }
    }

    // MARK: Three-way apply

    func testUntouchedFilesTakeTheCloudsChangeAndBothChangedKeepsTheMacsVersion() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("src/app.ts", "v1")
        try folder.write("README.md", "mac readme")
        try folder.write("Makefile", "mac make")
        try folder.write("same.txt", "cloud and mac agree")
        let changes = [
            write("src/app.ts", "v2", base: "v1"),
            write("new/deep/out.txt", "hi", base: nil),
            write("README.md", "cloud readme", base: "original readme"),
            write("Makefile", "cloud make", base: "original make"),
            write("same.txt", "cloud and mac agree", base: "old"),
            write("scripts/run.sh", "#!/bin/sh", base: nil, mode: 0o755),
        ]
        let result = try HandoffApplier(folder: folder.url).apply(changes, blob: blobs(["v2", "hi", "cloud readme", "cloud make", "cloud and mac agree", "#!/bin/sh"]))
        XCTAssertEqual(folder.read("src/app.ts"), "v2")
        XCTAssertEqual(folder.read("new/deep/out.txt"), "hi")
        XCTAssertEqual(folder.read("README.md"), "mac readme", "the Mac's version stays")
        XCTAssertEqual(folder.read("README.cloud.md"), "cloud readme")
        XCTAssertEqual(folder.read("Makefile.cloud"), "cloud make")
        XCTAssertEqual(folder.mode("scripts/run.sh"), 0o755)
        XCTAssertEqual(Set(result.applied), ["src/app.ts", "new/deep/out.txt", "scripts/run.sh"])
        XCTAssertEqual(result.unchanged, ["same.txt"])
        XCTAssertEqual(result.conflicts, [HandoffConflict(path: "README.md", cloudCopy: "README.cloud.md"), HandoffConflict(path: "Makefile", cloudCopy: "Makefile.cloud")])
        let leftovers = try FileManager.default.subpathsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(".tmp") }
        XCTAssertEqual(leftovers, [], "no temporary files stay behind")
    }

    func testCloudCopiesAreNumberedAroundTakenNamesAndReusedOnRetry() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("app.ts", "mac")
        try folder.write("app.cloud.ts", "someone else's file")
        let change = [write("app.ts", "cloud", base: "base")]
        let applier = HandoffApplier(folder: folder.url)
        let first = try applier.apply(change, blob: blobs(["cloud"]))
        XCTAssertEqual(first.conflicts, [HandoffConflict(path: "app.ts", cloudCopy: "app.cloud-2.ts")])
        XCTAssertEqual(folder.read("app.cloud.ts"), "someone else's file", "an existing .cloud file is never clobbered")
        XCTAssertEqual(folder.read("app.cloud-2.ts"), "cloud")
        let again = try applier.apply(change, blob: blobs(["cloud"]))
        XCTAssertEqual(again.conflicts, [HandoffConflict(path: "app.ts", cloudCopy: "app.cloud-2.ts")], "a retry finds its own copy")
        XCTAssertFalse(folder.exists("app.cloud-3.ts"))
        XCTAssertEqual(HandoffApplier.cloudName("src/app.ts"), "src/app.cloud.ts")
        XCTAssertEqual(HandoffApplier.cloudName("Makefile"), "Makefile.cloud")
        XCTAssertEqual(HandoffApplier.cloudName(".env"), ".env.cloud")
        XCTAssertEqual(HandoffApplier.cloudName("a.tar.gz", number: 3), "a.tar.cloud-3.gz")
    }

    func testDeletesHappenOnlyWhenTheMacsFileStillMatchesTheCheckpoint() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("old.txt", "base")
        try folder.write("edited.txt", "the Mac edited it")
        let result = try HandoffApplier(folder: folder.url).apply([
            delete("old.txt", base: "base"), delete("edited.txt", base: "base"), delete("gone.txt", base: "base"),
        ], blob: blobs([]))
        XCTAssertFalse(folder.exists("old.txt"))
        XCTAssertEqual(folder.read("edited.txt"), "the Mac edited it")
        XCTAssertEqual(result.applied, ["old.txt"])
        XCTAssertEqual(result.unchanged, ["gone.txt"])
        XCTAssertEqual(result.conflicts, [HandoffConflict(path: "edited.txt", cloudCopy: nil)])
    }

    func testPathsAndLinksOutsideTheFolderAreRefusedBeforeAnythingChanges() throws {
        let folder = try TemporaryFolder()
        let outside = try TemporaryFolder()
        defer {
            folder.remove()
            outside.remove()
        }
        try folder.write("a.txt", "base")
        let applier = HandoffApplier(folder: folder.url)
        for path in ["../escape.txt", "/etc/passwd", "a/../../b", "a//b"] {
            XCTAssertThrowsError(try applier.apply([write("a.txt", "new", base: "base"), write(path, "x", base: nil)], blob: blobs(["new", "x"]))) { error in
                guard case HandoffFailure.unsafePath = error else { return XCTFail("\(error)") }
            }
        }
        XCTAssertEqual(folder.read("a.txt"), "base", "nothing was applied")
        let link = HandoffChange(path: "docs/link", action: .write, kind: .symlink, size: 0, mode: 0o777, target: "../../etc")
        XCTAssertThrowsError(try applier.apply([link], blob: blobs([])))
        let inside = HandoffChange(path: "docs/link", action: .write, kind: .symlink, size: 0, mode: 0o777, target: "../a.txt")
        _ = try applier.apply([inside], blob: blobs([]))
        XCTAssertEqual(try FileManager.default.destinationOfSymbolicLink(atPath: folder.url.appendingPathComponent("docs/link").path), "../a.txt")

        try folder.link("escape", to: outside.path)
        let through = try applier.apply([write("escape/planted.txt", "x", base: nil)], blob: blobs(["x"]))
        XCTAssertFalse(outside.exists("planted.txt"), "nothing is written through a link")
        XCTAssertEqual(through.conflicts, [HandoffConflict(path: "escape/planted.txt", cloudCopy: nil)])
    }

    func testAModeChangeAloneIsApplied() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        try folder.write("run.sh", "echo", mode: 0o644)
        let result = try HandoffApplier(folder: folder.url).apply([write("run.sh", "echo", base: "echo", mode: 0o755)], blob: blobs(["echo"]))
        XCTAssertEqual(folder.mode("run.sh"), 0o755)
        XCTAssertEqual(result.unchanged, ["run.sh"])
    }

    // MARK: Bringing a session back

    func testTheRecordedPackageIsAppliedTheSessionReplacedResumedAndAcknowledged() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        try folder.write("README.md", "The Mac wrote its own readme\n")
        let package = try JSONDecoder().decode(HandoffReturnPackage.self, from: try Fixture.data("handoff-return.json"))
        let blobs = try HandoffFixtures.blobs()
        let macExport = try Fixture.data("handoff-session-export.json")
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: macExport])
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("handoff-return.json"))
        let writes = Set(package.changes.compactMap { $0.action == .write ? $0.sha256 : nil }).sorted()
        for hash in writes + [package.session.sha256] {
            transport.enqueue(data: try XCTUnwrap(blobs[hash]), headers: ["Content-Type": "application/octet-stream"])
        }
        transport.enqueue(data: try Fixture.data("handoff-ack.json"))
        let store = HandoffStore(root: nil)
        store.setCommitted(HandoffStore.Committed(handoffId: package.handoffId, checkpointId: "chk", sessionSha256: "x", stepAt: 1, committedAt: 1,
                                                  bytes: 1, git: false, ignores: [], entries: []),
                           workspaceId: package.workspaceId, sessionId: package.sessionId)
        let scratch = try TemporaryFolder()
        defer { scratch.remove() }
        let returner = HandoffReturner(console: try HandoffFixtures.client(transport), engine: engine, store: store, scratch: scratch.url)
        let outcome = try await returner.bringBack(handoffId: package.handoffId, folder: folder.path)

        XCTAssertEqual(folder.read("out.txt"), "hi\n")
        XCTAssertEqual(folder.read("src/app.ts"), "export const version = 2\n")
        XCTAssertFalse(folder.exists("notes.md"))
        XCTAssertEqual(folder.read("README.md"), "The Mac wrote its own readme\n")
        XCTAssertEqual(folder.read("README.cloud.md"), "Cloud readme\n")
        XCTAssertEqual(outcome.changed, 3)
        XCTAssertEqual(outcome.conflicts, [HandoffConflict(path: "README.md", cloudCopy: "README.cloud.md")])
        XCTAssertTrue(outcome.resumed)

        XCTAssertEqual(engine.calls, ["export \(package.sessionId)", "delete \(package.sessionId)", "import", "prompt \(package.sessionId)"])
        XCTAssertEqual(engine.imported.first?.directory, folder.path)
        XCTAssertEqual(engine.session(package.sessionId), blobs[package.session.sha256], "the Mac now has the cloud's conversation")
        XCTAssertEqual(store.keptExports.values.first, macExport, "the Mac's own copy is kept")
        let prompt = try XCTUnwrap(engine.prompts.first)
        XCTAssertTrue(prompt.text.hasPrefix("Continue where you left off."))
        XCTAssertTrue(prompt.text.hasSuffix(" Files both changed: README.cloud.md."))
        let ack = try XCTUnwrap(transport.recorded.last)
        XCTAssertEqual(ack.path, "/api/den/v1/handoff/sessions/\(package.handoffId)/ack")
        XCTAssertEqual(ack.bodyJSON, .object(["applied": .bool(true), "conflicts": .number(1)]))
        XCTAssertNil(store.committed(workspaceId: package.workspaceId, sessionId: package.sessionId), "the next checkpoint starts a new handoff")
        XCTAssertEqual(store.progress(handoffId: package.handoffId), HandoffStore.ReturnProgress())
    }

    func testAFailureMidwayKeepsTheMacsWorkAcknowledgesNothingAndARetryGoesOn() async throws {
        let folder = try HandoffFixtures.checkpointFolder()
        defer { folder.remove() }
        let package = try JSONDecoder().decode(HandoffReturnPackage.self, from: try Fixture.data("handoff-return.json"))
        let blobs = try HandoffFixtures.blobs()
        let macExport = try Fixture.data("handoff-session-export.json")
        let engine = FakeHandoffEngine(sessions: [HandoffFixtures.sessionId: macExport])
        engine.failImports = 1
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("handoff-return.json"))
        let writes = Set(package.changes.compactMap { $0.action == .write ? $0.sha256 : nil }).sorted()
        for hash in writes + [package.session.sha256] {
            transport.enqueue(data: try XCTUnwrap(blobs[hash]), headers: ["Content-Type": "application/octet-stream"])
        }
        let store = HandoffStore(root: nil)
        let scratch = try TemporaryFolder()
        defer { scratch.remove() }
        let returner = HandoffReturner(console: try HandoffFixtures.client(transport), engine: engine, store: store, scratch: scratch.url)
        do {
            _ = try await returner.bringBack(handoffId: package.handoffId, folder: folder.path)
            XCTFail("the import failed")
        } catch let error as HandoffFailure {
            XCTAssertTrue(error.localizedDescription.contains("This Mac's copy was kept."))
        }
        XCTAssertEqual(engine.session(package.sessionId), macExport, "the Mac's conversation is back in the engine")
        XCTAssertFalse(transport.recorded.contains { $0.path.hasSuffix("/ack") }, "nothing is acknowledged")
        XCTAssertTrue(store.progress(handoffId: package.handoffId).filesApplied)
        XCTAssertEqual(folder.read("out.txt"), "hi\n")

        transport.enqueue(data: try Fixture.data("handoff-return.json"))
        transport.enqueue(data: try Fixture.data("handoff-ack.json"))
        let outcome = try await returner.bringBack(handoffId: package.handoffId, folder: folder.path)
        XCTAssertEqual(outcome.changed, 4, "files were applied once")
        XCTAssertEqual(engine.session(package.sessionId), blobs[package.session.sha256])
        XCTAssertEqual(engine.prompts.count, 1)
        XCTAssertEqual(transport.recorded.filter { $0.path.contains("/blobs/") }.count, writes.count + 1, "blobs already downloaded are not fetched again")
    }
}
