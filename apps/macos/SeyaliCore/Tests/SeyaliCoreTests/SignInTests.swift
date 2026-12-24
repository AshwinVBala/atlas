import XCTest
@testable import SeyaliCore

final class SignInTests: XCTestCase {
    let console = URL(string: "https://seyali-admin.internal.paraframes.org")!

    func testNormalizesConsoleAddresses() throws {
        XCTAssertEqual(try ConsoleAddress.normalize("seyali-admin.internal.paraframes.org").absoluteString, "https://seyali-admin.internal.paraframes.org")
        XCTAssertEqual(try ConsoleAddress.normalize(" https://Seyali-Admin.internal.paraframes.org/desktop/sign-in?x=1 ").absoluteString,
                       "https://seyali-admin.internal.paraframes.org")
        XCTAssertEqual(try ConsoleAddress.normalize("https://console.example.org:8443/").absoluteString, "https://console.example.org:8443")
        XCTAssertEqual(try ConsoleAddress.normalize("http://localhost:8787").absoluteString, "http://localhost:8787")
        XCTAssertThrowsError(try ConsoleAddress.normalize("http://console.example.org"))
        XCTAssertThrowsError(try ConsoleAddress.normalize("https://user:pw@console.example.org"))
        XCTAssertThrowsError(try ConsoleAddress.normalize("   "))
    }

    func testBuildsTheSignInURLWithTheAppsScheme() {
        XCTAssertEqual(DesktopSignIn.signInURL(console: console).absoluteString,
                       "https://seyali-admin.internal.paraframes.org/desktop/sign-in?desktopScheme=seyali-agent")
    }

    func testReadsTheConsolesCallback() throws {
        let link = try Fixture.text("sign-in-callback.txt").trimmingCharacters(in: .whitespacesAndNewlines)
        let url = try XCTUnwrap(URL(string: link))
        XCTAssertEqual(url.scheme, DesktopSignIn.callbackScheme)
        XCTAssertEqual(try DesktopSignIn.read(callback: url, startedAt: console, pinned: false),
                       SignInCallback(grant: "sgr_EXAMPLEgrantEXAMPLEgrantEXAMPLEgr", console: console))
        let legacy = try XCTUnwrap(URL(string: link.replacingOccurrences(of: "seyali-agent://", with: "openwork://")))
        XCTAssertNoThrow(try DesktopSignIn.read(callback: legacy, startedAt: console, pinned: false))
    }

    func testRefusesCallbacksForAnotherConsoleOrWithoutACode() throws {
        let other = try XCTUnwrap(URL(string: "seyali-agent://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fevil.example.org"))
        XCTAssertThrowsError(try DesktopSignIn.read(callback: other, startedAt: console, pinned: false))
        let wrongHost = try XCTUnwrap(URL(string: "seyali-agent://elsewhere?grant=sgr_abcdefghijklmnop"))
        XCTAssertThrowsError(try DesktopSignIn.read(callback: wrongHost, startedAt: console, pinned: false))
        let wrongScheme = try XCTUnwrap(URL(string: "https://den-auth?grant=sgr_abcdefghijklmnop"))
        XCTAssertThrowsError(try DesktopSignIn.read(callback: wrongScheme, startedAt: console, pinned: false))
        let noGrant = try XCTUnwrap(URL(string: "seyali-agent://den-auth?denBaseUrl=https%3A%2F%2Fseyali-admin.internal.paraframes.org"))
        XCTAssertThrowsError(try DesktopSignIn.read(callback: noGrant, startedAt: console, pinned: false))
        let badGrant = try XCTUnwrap(URL(string: "seyali-agent://den-auth?grant=sgr_%3Cscript%3E12345"))
        XCTAssertThrowsError(try DesktopSignIn.read(callback: badGrant, startedAt: console, pinned: false))
    }

    func testAcceptsAPastedCode() throws {
        XCTAssertEqual(try DesktopSignIn.grant(fromPasted: "  sgr_abcdefghijklmnop\n"), "sgr_abcdefghijklmnop")
        XCTAssertThrowsError(try DesktopSignIn.grant(fromPasted: "sey_abcdefghijklmnop"))
    }

    func testExchangesTheCodeWithoutAKey() async throws {
        let transport = FakeTransport()
        transport.enqueue(data: try Fixture.data("console-exchange.json"))
        let exchange = try await ConsoleClient(console: console, token: nil, transport: transport).exchange(grant: "sgr_abcdefghijklmnop")
        XCTAssertEqual(exchange.token, "sey_EXAMPLEpersonalkey")
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/api/den/v1/auth/desktop-handoff/exchange")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(request.bodyJSON, ["grant": "sgr_abcdefghijklmnop"])
    }
}
