import XCTest
@testable import SeyaliCore

final class SSEParserTests: XCTestCase {
    func testParsesEventsAcrossChunksAndLineEndings() {
        var parser = SSEParser()
        var messages: [SSEMessage] = []
        messages += parser.feed("data: {\"a\":")
        XCTAssertTrue(messages.isEmpty)
        messages += parser.feed("1}\r\n\r\n: heartbeat\n\nevent: ping\nid: 7\ndata: one\ndata: two\n\n")
        messages += parser.feed("data:no-space\r")
        messages += parser.feed("\n\r\n")
        XCTAssertEqual(messages, [
            SSEMessage(data: "{\"a\":1}"),
            SSEMessage(event: "ping", id: "7", data: "one\ntwo"),
            SSEMessage(event: nil, id: "7", data: "no-space"),
        ])
    }

    func testKeepsMultiByteCharactersSplitAcrossChunks() {
        var parser = SSEParser()
        let bytes = Array("data: héllo ✓\n\n".utf8)
        var messages: [SSEMessage] = []
        for byte in bytes { messages += parser.feed(Data([byte])) }
        XCTAssertEqual(messages.map(\.data), ["héllo ✓"])
    }

    func testDropsAnUnfinishedEventAndCommentsAndEmptyData() {
        var parser = SSEParser()
        XCTAssertTrue(parser.feed(": only a comment\n\nevent: x\n\n").isEmpty)
        XCTAssertTrue(parser.feed("data: partial").isEmpty)
        parser.finish()
        XCTAssertEqual(parser.feed("data: next\n\n").map(\.data), ["next"])
    }

    func testDecodesTheRecordedEngineStream() throws {
        var parser = SSEParser()
        let messages = parser.feed(try Fixture.data("engine-events.sse"))
        let events = messages.compactMap { EngineEvent.decode($0.data) }
        XCTAssertEqual(events.count, messages.count, "every data line of the engine's stream is an event")
        XCTAssertEqual(events.first?.type, "server.connected")
        XCTAssertTrue(events.contains(where: { $0.type == "session.text.delta" }))
        let asked = try XCTUnwrap(events.first(where: { $0.type == "permission.asked" })?.permission)
        XCTAssertEqual(asked.action, "shell")
        XCTAssertEqual(asked.resources, ["echo hello-from-tool"])
        XCTAssertEqual(asked.source?.id, "call_1")
        XCTAssertFalse(asked.canAlwaysAllow)
        XCTAssertEqual(events.first(where: { $0.type == "session.created" })?.directory, "/Users/dev/Projects/demo")
    }

    func testDecodesDoubleEncodedEvents() {
        let inner = "{\"id\":\"evt_1\",\"type\":\"session.renamed\",\"data\":{\"sessionID\":\"ses_1\",\"title\":\"T\"}}"
        let outer = JSONValue.string(inner).jsonString()
        XCTAssertEqual(EngineEvent.decode(outer)?.type, "session.renamed")
        XCTAssertNil(EngineEvent.decode("not json"))
        XCTAssertNil(EngineEvent.decode("{\"id\":\"x\"}"))
    }
}
