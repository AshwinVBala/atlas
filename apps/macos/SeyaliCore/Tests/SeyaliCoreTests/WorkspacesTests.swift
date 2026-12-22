import XCTest
@testable import SeyaliCore

final class WorkspacesTests: XCTestCase {
    private let home = "/Users/dev"

    // MARK: Paths

    func testNormalizeExpandsTildeAndDropsTrailingSlashes() {
        XCTAssertEqual(WorkspacePath.normalize("~/Projects/demo/", home: home), "/Users/dev/Projects/demo")
        XCTAssertEqual(WorkspacePath.normalize("~", home: home), "/Users/dev")
        XCTAssertEqual(WorkspacePath.normalize("/Users/dev/Projects//demo///", home: home), "/Users/dev/Projects/demo")
        XCTAssertEqual(WorkspacePath.normalize("/Users/dev/Projects/./x/../demo", home: home), "/Users/dev/Projects/demo")
        XCTAssertEqual(WorkspacePath.normalize("Projects/demo", home: home), "/Users/dev/Projects/demo")
        XCTAssertEqual(WorkspacePath.normalize("  ", home: home), "")
        XCTAssertEqual(WorkspacePath.normalize("/", home: home), "/")
    }

    func testNormalizeResolvesSymbolicLinks() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("workspaces-\(UUID().uuidString)")
        let real = base.appendingPathComponent("real")
        let link = base.appendingPathComponent("link")
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        defer { try? FileManager.default.removeItem(at: base) }

        let viaLink = WorkspacePath.normalize(link.path + "/", home: home)
        let direct = WorkspacePath.normalize(real.path, home: home)
        XCTAssertEqual(viaLink, direct)
        XCTAssertTrue(viaLink.hasSuffix("/real"))

        var list = WorkspaceList(home: home)
        list.add(real.path, home: home)
        list.add(link.path, home: home)
        XCTAssertEqual(list.paths, [direct])
    }

    func testColorMatchesTheWindowsApp() {
        // Values from the React `workspaceAvatarColor` (FNV-1a over UTF-16 code units).
        XCTAssertEqual(WorkspacePath.colorIndex(for: "/Users/dev/Projects/demo"), 9)
        XCTAssertEqual(WorkspacePath.colorIndex(for: "/Users/dev/café"), 2)
        XCTAssertEqual(WorkspacePath.color(for: "/Users/dev/café"), 0xD9921A)
        XCTAssertEqual(WorkspacePath.colorIndex(for: "/a"), WorkspacePath.colorIndex(for: "/a"))
    }

    func testDisplayName() {
        XCTAssertEqual(WorkspacePath.displayName("/Users/dev/agent-world"), "agent-world")
        XCTAssertEqual(WorkspacePath.displayName("/"), "/")
    }

    // MARK: Migration

    func testMigrationKeepsEveryRecentFolderWithTheCurrentOneFirst() {
        let list = WorkspaceList.migrated(
            recentFolders: ["/Users/dev/b", "/Users/dev/a/", "/Users/dev/c", "/Users/dev/b"],
            currentFolder: "/Users/dev/a",
            home: home
        )
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"])
        XCTAssertEqual(list.active, "/Users/dev/a")
        XCTAssertEqual(list.expanded, ["/Users/dev/a"])
    }

    func testMigrationWithoutACurrentFolder() {
        let list = WorkspaceList.migrated(recentFolders: ["/Users/dev/b"], currentFolder: nil, home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/b"])
        XCTAssertNil(list.active)
        XCTAssertEqual(list.expanded, [])
        XCTAssertTrue(WorkspaceList.migrated(recentFolders: [], currentFolder: nil, home: home).isEmpty)
    }

    func testAnActiveFolderMissingFromTheSavedListIsAddedBack() {
        let list = WorkspaceList(paths: ["/Users/dev/a"], expanded: ["/Users/dev/zzz"], active: "/Users/dev/b", home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/b"])
        XCTAssertEqual(list.active, "/Users/dev/b")
        XCTAssertEqual(list.expanded, [])
    }

    func testRoundTripsThroughJSON() throws {
        var list = WorkspaceList(home: home)
        list.add("/Users/dev/a", home: home)
        list.add("/Users/dev/b", home: home)
        let decoded = try JSONDecoder().decode(WorkspaceList.self, from: JSONEncoder().encode(list))
        XCTAssertEqual(decoded, list)
    }

    // MARK: Add, activate, expand

    func testAddAppendsActivatesAndExpands() {
        var list = WorkspaceList(home: home)
        XCTAssertEqual(list.add("/Users/dev/a", home: home), "/Users/dev/a")
        list.add("~/b/", home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/b"])
        XCTAssertEqual(list.active, "/Users/dev/b")
        XCTAssertEqual(list.expanded, ["/Users/dev/a", "/Users/dev/b"])
    }

    func testAddingAListedFolderOnlyActivatesIt() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b"], active: "/Users/dev/b", home: home)
        list.add("/Users/dev/a/", home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/b"])
        XCTAssertEqual(list.active, "/Users/dev/a")
        XCTAssertEqual(list.expanded, ["/Users/dev/a"])
    }

    func testActivateIgnoresFoldersNotListed() {
        var list = WorkspaceList(paths: ["/Users/dev/a"], active: "/Users/dev/a", home: home)
        list.activate("/Users/dev/other")
        XCTAssertEqual(list.active, "/Users/dev/a")
        list.activate(nil)
        XCTAssertNil(list.active)
    }

    func testToggleExpandedKeepsSidebarOrder() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"], home: home)
        list.toggleExpanded("/Users/dev/c")
        list.toggleExpanded("/Users/dev/a")
        XCTAssertEqual(list.expanded, ["/Users/dev/a", "/Users/dev/c"])
        list.toggleExpanded("/Users/dev/a")
        XCTAssertEqual(list.expanded, ["/Users/dev/c"])
        list.toggleExpanded("/Users/dev/missing")
        XCTAssertEqual(list.expanded, ["/Users/dev/c"])
    }

    // MARK: Remove and relocate

    func testRemovingTheActiveFolderActivatesTheNextOne() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"], active: "/Users/dev/b", home: home)
        list.remove("/Users/dev/b")
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/c"])
        XCTAssertEqual(list.active, "/Users/dev/c")
        XCTAssertTrue(list.isExpanded("/Users/dev/c"))
    }

    func testRemovingTheLastActiveFolderFallsBackToThePreviousOne() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b"], active: "/Users/dev/b", home: home)
        list.remove("/Users/dev/b")
        XCTAssertEqual(list.active, "/Users/dev/a")
        list.remove("/Users/dev/a")
        XCTAssertNil(list.active)
        XCTAssertTrue(list.isEmpty)
    }

    func testRemovingSkipsFoldersThatAreGone() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b", "/Users/dev/gone"], active: "/Users/dev/b", home: home)
        list.remove("/Users/dev/b", isAvailable: { $0 != "/Users/dev/gone" })
        XCTAssertEqual(list.active, "/Users/dev/a")
        list.remove("/Users/dev/a", isAvailable: { $0 != "/Users/dev/gone" })
        XCTAssertNil(list.active)
        XCTAssertEqual(list.paths, ["/Users/dev/gone"])
    }

    func testRemovingAnInactiveFolderKeepsTheActiveOne() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/b"], expanded: ["/Users/dev/a"], active: "/Users/dev/b", home: home)
        list.remove("/Users/dev/a")
        XCTAssertEqual(list.active, "/Users/dev/b")
        XCTAssertEqual(list.expanded, [])
    }

    func testRelocateKeepsPositionAndRole() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/old", "/Users/dev/c"], expanded: ["/Users/dev/old"],
                                 active: "/Users/dev/old", home: home)
        list.relocate("/Users/dev/old", to: "/Users/dev/new/", home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/a", "/Users/dev/new", "/Users/dev/c"])
        XCTAssertEqual(list.active, "/Users/dev/new")
        XCTAssertEqual(list.expanded, ["/Users/dev/new"])
    }

    func testRelocateOntoAListedFolderMergesThem() {
        var list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/old"], active: "/Users/dev/old", home: home)
        list.relocate("/Users/dev/old", to: "/Users/dev/a", home: home)
        XCTAssertEqual(list.paths, ["/Users/dev/a"])
        XCTAssertEqual(list.active, "/Users/dev/a")
    }

    // MARK: Routing

    func testRoutesSessionsToTheirWorkspaceByDirectory() {
        let list = WorkspaceList(paths: ["/Users/dev/a", "/Users/dev/a/nested", "/Users/dev/b"], home: home)
        XCTAssertEqual(list.workspace(containing: "/Users/dev/a", home: home), "/Users/dev/a")
        XCTAssertEqual(list.workspace(containing: "/Users/dev/a/", home: home), "/Users/dev/a")
        XCTAssertEqual(list.workspace(containing: "/Users/dev/a/src", home: home), "/Users/dev/a")
        XCTAssertEqual(list.workspace(containing: "/Users/dev/a/nested/deeper", home: home), "/Users/dev/a/nested")
        XCTAssertEqual(list.workspace(containing: "~/b", home: home), "/Users/dev/b")
        XCTAssertNil(list.workspace(containing: "/Users/dev/ab", home: home))
        XCTAssertNil(list.workspace(containing: "/Users/dev/other", home: home))
        XCTAssertNil(list.workspace(containing: nil, home: home))
    }

    func testRoutesTheEngineSessionFixture() throws {
        struct Envelope: Decodable { var data: EngineSession }
        let session = try JSONDecoder().decode(Envelope.self, from: Fixture.data("engine-session.json")).data
        let list = WorkspaceList(paths: ["/Users/dev/Projects/demo", "/Users/dev/Projects"], home: home)
        XCTAssertEqual(list.workspace(containing: session.location?.directory, home: home), "/Users/dev/Projects/demo")
    }
}
