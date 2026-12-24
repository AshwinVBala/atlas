import Foundation
import XCTest
@testable import SeyaliCore

/// The agent journal: the engine's API, the "While you were away" card, the Journal view's days, and keeping the
/// journal across a cloud handoff. `engine-journal.json` and `engine-journal.md` were recorded from the real engine
/// (`vendor/opencode/packages/core/test/journal/binary-e2e.test.ts` with `SEYALI_JOURNAL_FIXTURE`).
final class AgentJournalTests: XCTestCase {
    let base = URL(string: "http://127.0.0.1:41000")!

    private func entry(_ id: String, _ type: AgentJournalType, _ title: String, at time: String, session: String = "ses_a",
                       body: String = "", proof: AgentJournalProof? = nil, resolved: Bool? = nil) -> AgentJournalEntry {
        AgentJournalEntry(id: id, time: time, type: type, title: title, body: body, session: session, proof: proof, resolved: resolved)
    }

    // MARK: API

    func testDecodesTheEnginesJournal() throws {
        let list = try JSONDecoder().decode(AgentJournalList.self, from: try Fixture.data("engine-journal.json"))
        XCTAssertEqual(list.settings, AgentJournalSettings(enabled: true, git: false, blocked: false))
        XCTAssertEqual(list.entries.map(\.type), [.deadEnd, .question, .verification, .decision])
        let check = try XCTUnwrap(list.entries.first { $0.type == .verification }?.proof)
        XCTAssertEqual(check.exit, 0)
        XCTAssertTrue(check.passed)
        XCTAssertEqual(check.excerpt, "42 passed, 0 failed")
        XCTAssertNotNil(list.entries[0].date)
        XCTAssertTrue(list.entries[1].isOpenQuestion)
    }

    func testListsSearchesEditsAndChangesSettingsForTheFolder() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("engine-journal.json"))
        transport.enqueue(data: try Fixture.data("engine-journal.json"))
        transport.enqueue(json: #"{"id":"j1","time":"2026-12-24T20:00:00.000Z","type":"question","title":"Expire rows?","body":"Yes.","refs":[],"resolved":true,"file":".seyali/journal/2026-12.md"}"#)
        transport.enqueue(json: #"{"enabled":true,"git":true,"blocked":false}"#)
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let since = Date(timeIntervalSince1970: 1_798_142_400)
        _ = try await client.journal(directory: "/Users/dev/A & B", since: since, session: "ses_1")
        _ = try await client.searchJournal(directory: "/Users/dev/A & B", query: "socket events")
        let edited = try await client.updateJournalEntry(directory: "/Users/dev/A & B", id: "j1", AgentJournalUpdate(body: "Yes.", resolved: true))
        XCTAssertEqual(edited.resolved, true)
        let settings = try await client.setJournalSettings(directory: "/Users/dev/A & B", git: true)
        XCTAssertTrue(settings.git)

        let where_ = "location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B"
        XCTAssertEqual(transport.recorded[0].url?.absoluteString,
                       "http://127.0.0.1:41000/api/experimental/journal?\(where_)&since=2026-12-24T20%3A00%3A00.000Z&session=ses_1")
        XCTAssertEqual(transport.recorded[1].url?.absoluteString, "http://127.0.0.1:41000/api/experimental/journal/search?\(where_)&query=socket%20events")
        XCTAssertEqual(transport.recorded[2].httpMethod, "PATCH")
        XCTAssertEqual(transport.recorded[2].url?.absoluteString, "http://127.0.0.1:41000/api/experimental/journal/entry/j1?\(where_)")
        XCTAssertEqual(transport.recorded[2].bodyJSON, ["body": "Yes.", "resolved": true])
        XCTAssertEqual(transport.recorded[3].httpMethod, "PUT")
        XCTAssertEqual(transport.recorded[3].bodyJSON, ["git": true])
    }

    // MARK: While you were away

    func testTheCatchUpSaysWhatTheAgentDidDecidedAndNeedsSinceThePersonLooked() {
        let seen = AgentJournalEntry.parseTime("2026-12-24T12:00:00.000Z")!
        let entries = [
            entry("old", .decision, "Before you looked", at: "2026-12-24T11:00:00.000Z"),
            entry("d1", .decision, "Store the cache in SQLite", at: "2026-12-24T12:10:00.000Z", body: "Redis was more than we need. It also costs more."),
            entry("x1", .deadEnd, "Polling the socket", at: "2026-12-24T12:20:00.000Z", body: "Events between polls were lost."),
            entry("v1", .verification, "Unit tests pass", at: "2026-12-24T12:30:00.000Z",
                  proof: AgentJournalProof(command: "bun test", exit: 0, excerpt: "42 pass\n0 fail")),
            entry("v2", .verification, "Lint", at: "2026-12-24T12:31:00.000Z", proof: AgentJournalProof(command: "npm run lint", exit: 1, excerpt: "3 errors")),
            entry("q1", .question, "Should rows expire after a day?", at: "2026-12-24T12:40:00.000Z"),
            entry("q2", .question, "Keep v1?", at: "2026-12-24T12:41:00.000Z", resolved: true),
            entry("other", .assumption, "Another session's guess", at: "2026-12-24T12:50:00.000Z", session: "ses_b"),
        ]
        let card = AgentJournalCatchUp.build(entries: entries, since: seen, session: "ses_a")
        XCTAssertEqual(card.did.map(\.text), ["Tried and dropped: Polling the socket", "Unit tests pass: `bun test` passed", "Lint: `npm run lint` failed (exit 1)"])
        XCTAssertEqual(card.did.map(\.passed), [nil, true, false])
        XCTAssertEqual(card.did[1].detail, "42 pass")
        XCTAssertEqual(card.decided.map(\.text), ["Store the cache in SQLite"])
        XCTAssertEqual(card.decided[0].detail, "Redis was more than we need.")
        XCTAssertEqual(card.needs.map(\.text), ["Should rows expire after a day?"])
        XCTAssertEqual(card.headline, "3 checks and attempts, 1 decision, 1 question for you")
        XCTAssertFalse(card.isEmpty)

        let everyone = AgentJournalCatchUp.build(entries: entries, since: seen)
        XCTAssertEqual(everyone.decided.map(\.text), ["Store the cache in SQLite", "Assumed: Another session's guess"])
        XCTAssertTrue(AgentJournalCatchUp.build(entries: entries, since: Date()).isEmpty)
    }

    func testTheCatchUpKeepsTheNewestLinesOfASectionButEveryOpenQuestion() {
        let seen = AgentJournalEntry.parseTime("2026-12-24T00:00:00Z")!
        let entries = (1...6).map { entry("d\($0)", .decision, "Decision \($0)", at: "2026-12-24T0\($0):00:00Z") }
            + (1...6).map { entry("q\($0)", .question, "Question \($0)", at: "2026-12-24T0\($0):30:00Z") }
        let card = AgentJournalCatchUp.build(entries: entries, since: seen, limit: 2)
        XCTAssertEqual(card.decided.map(\.text), ["Decision 5", "Decision 6"])
        XCTAssertEqual(card.needs.count, 6)
        XCTAssertEqual(card.count, 12)
    }

    // MARK: The Journal view

    func testTheTimelineGroupsByDayNewestFirstAndFilters() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let entries = [
            entry("a", .decision, "Use SQLite", at: "2026-12-24T03:00:00.000Z"),
            entry("b", .deadEnd, "Polling the socket", at: "2026-12-24T15:00:00.000Z"),
            entry("c", .verification, "Tests pass", at: "2026-12-24T16:00:00.000Z", proof: AgentJournalProof(command: "pytest -q", exit: 0, excerpt: "42 passed")),
        ]
        let days = AgentJournalTimeline.days(entries, calendar: calendar)
        XCTAssertEqual(days.map(\.key), ["2026-12-24", "2026-12-23"], "03:00 UTC is still the 23rd in New York")
        XCTAssertEqual(days[0].entries.map(\.id), ["c", "b"])
        XCTAssertEqual(AgentJournalTimeline.days(entries, types: [.deadEnd], calendar: calendar).flatMap(\.entries).map(\.id), ["b"])
        XCTAssertEqual(AgentJournalTimeline.days(entries, search: "PYTEST", calendar: calendar).flatMap(\.entries).map(\.id), ["c"])
        XCTAssertEqual(AgentJournalTimeline.days(entries, search: "sqlite decision", calendar: calendar).flatMap(\.entries).map(\.id), ["a"])
    }

    // MARK: Cloud handoff

    func testACheckpointHoldsTheJournalThoughGitIgnoresItAndDoesNotSendItsIgnoreLine() throws {
        guard let git = HandoffGit.find() else { throw XCTSkip("git is not installed") }
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        _ = try git.run(["init", "-q"], in: folder.url)
        try folder.write("src/app.ts", "app")
        try folder.write(".seyali/journal/2026-12.md", try Fixture.text("engine-journal.md"))
        try folder.write(".seyali/other.json", "{}")
        try folder.write(".git/info/exclude", "*.log\n# Seyali Agent journal, kept out of git (Settings, Journal, Include in git)\n/.seyali/journal/\n/.seyali/other.json\n")
        try folder.write("debug.log", "noise")
        let scan = try HandoffFileSet.scan(folder: folder.url, git: git)
        XCTAssertEqual(scan.files.map(\.path), [".seyali/journal/2026-12.md", "src/app.ts"])
        XCTAssertTrue(scan.ignores.contains("*.log"))
        XCTAssertTrue(scan.ignores.contains("/.seyali/other.json"))
        XCTAssertFalse(scan.ignores.contains("/.seyali/journal/"), "the cloud's walk on return must find new journal files")
        XCTAssertTrue(AgentJournalFile.coversJournal(".seyali/journal/*"))
        XCTAssertFalse(AgentJournalFile.coversJournal(".seyali/"))
    }

    func testAJournalTheMacAndTheCloudBothWroteIsMergedNotCopied() throws {
        let folder = try TemporaryFolder()
        defer { folder.remove() }
        let path = ".seyali/journal/2026-12.md"
        let base = try Fixture.text("engine-journal.md")
        let mac = base + "\n<!-- journal {\"id\":\"jmac\",\"time\":\"2026-12-24T21:00:00.000Z\",\"type\":\"decision\"} -->\n### Decision, 2026-12-24 21:00 UTC: Written on the Mac\n\nWhile the cloud worked.\n"
        let cloud = base.replacingOccurrences(of: "Events between polls were lost.", with: "Edited in the cloud.")
            + "\n<!-- journal {\"id\":\"jcloud\",\"time\":\"2026-12-24T20:30:00.000Z\",\"type\":\"question\"} -->\n### Open question, 2026-12-24 20:30 UTC: Asked in the cloud\n"
        try folder.write(path, mac)
        func sha(_ text: String) -> String { HandoffSHA256.hex(Data(text.utf8)) }
        let change = HandoffChange(path: path, action: .write, kind: .file, sha256: sha(cloud), size: Int64(cloud.utf8.count), mode: 0o644,
                                   base: HandoffChange.Base(kind: .file, sha256: sha(base), target: nil))
        let result = try HandoffApplier(folder: folder.url).apply([change]) { _ in Data(cloud.utf8) }
        XCTAssertEqual(result.merged, [path])
        XCTAssertEqual(result.conflicts, [])
        XCTAssertFalse(folder.exists(".seyali/journal/2026-12.cloud.md"))
        let merged = try XCTUnwrap(folder.read(path))
        XCTAssertTrue(merged.hasPrefix("# Agent journal, December 2026\n\nWritten by Seyali Agent"))
        XCTAssertTrue(merged.contains("Asked in the cloud"))
        XCTAssertTrue(merged.contains("Written on the Mac"))
        XCTAssertTrue(merged.contains("Events between polls were lost."), "an entry both sides hold keeps the Mac's text")
        XCTAssertFalse(merged.contains("Edited in the cloud."))
        let order = ["Store the cache in SQLite", "Polling the socket dropped events", "Asked in the cloud", "Written on the Mac"].map { merged.range(of: $0)!.lowerBound }
        XCTAssertEqual(order, order.sorted(), "entries stay in time order")
        XCTAssertEqual(merged.components(separatedBy: "<!-- journal ").count - 1, 6)

        // Another file both changed still gets a cloud copy.
        try folder.write("notes.md", "mac")
        let other = HandoffChange(path: "notes.md", action: .write, kind: .file, sha256: sha("cloud"), size: 5, mode: 0o644,
                                  base: HandoffChange.Base(kind: .file, sha256: sha("base"), target: nil))
        let copied = try HandoffApplier(folder: folder.url).apply([other]) { _ in Data("cloud".utf8) }
        XCTAssertEqual(copied.conflicts, [HandoffConflict(path: "notes.md", cloudCopy: "notes.cloud.md")])
    }

    func testOnlyMonthFilesCountAsJournal() {
        XCTAssertTrue(AgentJournalFile.isJournal(".seyali/journal/2026-12.md"))
        XCTAssertFalse(AgentJournalFile.isJournal(".seyali/journal/notes.md"))
        XCTAssertFalse(AgentJournalFile.isJournal("docs/.seyali/journal/2026-12.md"))
    }

    func testRemembersWhenThePersonLastLookedAtASession() throws {
        let suite = "AgentJournalTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let seen = AgentJournalSeen(defaults: defaults)
        XCTAssertNil(seen.lastSeen("ses_a"))
        seen.markSeen("ses_a", at: Date(timeIntervalSince1970: 100))
        XCTAssertEqual(seen.lastSeen("ses_a"), Date(timeIntervalSince1970: 100))
        for index in 0...AgentJournalSeen.limit { seen.markSeen("ses_\(index)", at: Date(timeIntervalSince1970: Double(200 + index))) }
        XCTAssertNil(seen.lastSeen("ses_a"), "the oldest session is forgotten past the limit")
        XCTAssertNotNil(seen.lastSeen("ses_\(AgentJournalSeen.limit)"))
    }

    func testTheIPhoneBuildsTheCatchUpFromTheJournalCallsInTheConversation() throws {
        func call(_ id: String, _ input: String, _ output: String, at endedAt: Double, status: String = "completed") -> String {
            let encoded = String(data: try! JSONSerialization.data(withJSONObject: ["id": id, "name": "journal", "status": status, "input": input, "output": output, "truncated": false, "endedAt": endedAt]), encoding: .utf8)!
            return encoded
        }
        let calls = [
            call("c0", #"{"type":"decision","title":"Before you looked"}"#, "Journal entry j0 written to .seyali/journal/2026-12.md.", at: 1_798_140_000_000),
            call("c1", #"{"type":"decision","title":"Store the cache in SQLite","body":"Redis was more than we need."}"#, "Journal entry j1 written to .seyali/journal/2026-12.md.", at: 1_798_142_500_000),
            call("c2", #"{"type":"verification","title":"Unit tests pass","command":"bun test"}"#, "Journal entry j2 written to .seyali/journal/2026-12.md with `bun test` (exit 0).", at: 1_798_142_600_000),
            call("c3", #"{"type":"verification","title":"Lint passes","command":"npm run lint"}"#, "Not written: that command has not run with the shell tool in this session.", at: 1_798_142_700_000),
            call("c4", #"{"type":"question","title":"Should rows expire after a day?"}"#, "Journal entry j4 written to .seyali/journal/2026-12.md.", at: 1_798_142_800_000),
            call("c5", #"{"type":"decision","title":"Store the cache in SQLite db"}"#, "Merged into the recent entry j1 that says nearly the same.", at: 1_798_142_900_000),
        ]
        let json = #"{"id":"m1","role":"assistant","text":"","truncated":false,"createdAt":1798142400000,"toolCalls":["# + calls.joined(separator: ",") + "]}"
        let message = try JSONDecoder().decode(ControllerMessage.self, from: Data(json.utf8))
        let card = AgentJournalCatchUp.build(messages: [message], since: Date(timeIntervalSince1970: 1_798_142_400))
        XCTAssertEqual(card.decided.map(\.text), ["Store the cache in SQLite"])
        XCTAssertEqual(card.did.map(\.text), ["Unit tests pass: `bun test` passed"])
        XCTAssertEqual(card.did.map(\.passed), [true])
        XCTAssertEqual(card.needs.map(\.text), ["Should rows expire after a day?"])
        XCTAssertEqual(card.count, 3)
    }
}
