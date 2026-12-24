import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SeyaliCore

final class ConsoleHostsTests: XCTestCase {
    let publicConsole = URL(string: "https://seyali.canoe-ai.com")!
    let internalConsole = URL(string: "https://seyali-admin.internal.paraframes.org")!

    func testNewInstallsStartOnThePublicConsole() {
        XCTAssertEqual(ConsoleHosts.publicConsole, publicConsole)
        XCTAssertEqual(ConsoleHosts.internalConsole, internalConsole)
        let settings = ConsoleSettings(store: MemoryConsoleSettingsStore(), override: { nil })
        settings.migrate(legacyKey: "ConsoleURL", legacyIsManaged: false, signedIn: nil)
        XCTAssertEqual(try settings.preference.console(), publicConsole)
        XCTAssertEqual(settings.preference.displayHost, "seyali.canoe-ai.com")
        XCTAssertFalse(settings.preference.isOverridden)
    }

    func testAnInstallSignedInToTheInternalConsoleKeepsIt() {
        let store = MemoryConsoleSettingsStore(["ConsoleURL": "https://seyali-admin.internal.paraframes.org", "SignedInConsole": "https://seyali-admin.internal.paraframes.org"])
        let settings = ConsoleSettings(store: store, override: { store.consoleValue(forKey: "ConsoleURL") })
        settings.migrate(legacyKey: "ConsoleURL", legacyIsManaged: false, signedIn: internalConsole)
        XCTAssertEqual(try settings.preference.console(), internalConsole)
        XCTAssertNil(store.values["ConsoleURL"], "the address older versions saved is moved, so it no longer reads as an override")
        XCTAssertFalse(settings.preference.isOverridden)
        XCTAssertEqual(store.values["ConsoleSettingsVersion"], "1")

        settings.remember(publicConsole)
        settings.migrate(legacyKey: "ConsoleURL", legacyIsManaged: false, signedIn: internalConsole)
        XCTAssertEqual(try settings.preference.console(), publicConsole, "the move happens once")
    }

    func testASignedOutInstallKeepsTheAddressItSaved() {
        let store = MemoryConsoleSettingsStore(["ConsoleAddress": "console.example.org:8443"])
        let settings = ConsoleSettings(store: store, override: { nil })
        settings.migrate(legacyKey: "ConsoleAddress", legacyIsManaged: false, signedIn: nil)
        XCTAssertEqual(try settings.preference.console().absoluteString, "https://console.example.org:8443")
        XCTAssertEqual(settings.preference.displayHost, "console.example.org:8443")
        XCTAssertNil(store.values["ConsoleAddress"])
    }

    func testAManagedOrTesterAddressWinsAndStays() {
        let store = MemoryConsoleSettingsStore(["ConsoleURL": "https://pinned.example.org"])
        let settings = ConsoleSettings(store: store, override: { store.consoleValue(forKey: "ConsoleURL") })
        settings.migrate(legacyKey: "ConsoleURL", legacyIsManaged: true, signedIn: nil)
        XCTAssertEqual(store.values["ConsoleURL"], "https://pinned.example.org")
        settings.remember(internalConsole)
        XCTAssertTrue(settings.preference.isOverridden)
        XCTAssertEqual(try settings.preference.console().absoluteString, "https://pinned.example.org")
        let broken = ConsolePreference(override: "http://plain.example.org", remembered: publicConsole)
        XCTAssertThrowsError(try broken.console(), "a broken override is an error to show, not a reason to sign in elsewhere")
        XCTAssertFalse(ConsolePreference(override: "  ", remembered: nil).isOverridden)
    }

    func testASignInAdoptsTheConsoleThatIssuedIt() throws {
        XCTAssertEqual(try ConsoleIssuer.of(base: nil, startedAt: publicConsole, pinned: false), publicConsole)
        XCTAssertEqual(try ConsoleIssuer.of(base: "https://seyali.canoe-ai.com", startedAt: publicConsole, pinned: false), publicConsole)
        XCTAssertEqual(try ConsoleIssuer.of(base: "https://seyali-admin.internal.paraframes.org", startedAt: publicConsole, pinned: false), internalConsole,
                       "the public console sent staff on to the internal one")
        XCTAssertEqual(try ConsoleIssuer.of(base: "https://seyali.canoe-ai.com", startedAt: internalConsole, pinned: false), publicConsole)
        XCTAssertThrowsError(try ConsoleIssuer.of(base: "https://evil.example.org", startedAt: publicConsole, pinned: false), "an unknown console")
        XCTAssertThrowsError(try ConsoleIssuer.of(base: "seyali-admin.internal.paraframes.org", startedAt: publicConsole, pinned: false))
        XCTAssertThrowsError(try ConsoleIssuer.of(base: "http://seyali-admin.internal.paraframes.org", startedAt: publicConsole, pinned: false))
        XCTAssertThrowsError(try ConsoleIssuer.of(base: "https://seyali-admin.internal.paraframes.org", startedAt: publicConsole, pinned: true),
                             "an override pins the app")
        let custom = URL(string: "https://console.example.org")!
        XCTAssertEqual(try ConsoleIssuer.of(base: "https://console.example.org/", startedAt: custom, pinned: false), custom)

        let staff = URL(string: "seyali-agent://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fseyali-admin.internal.paraframes.org")!
        XCTAssertEqual(try DesktopSignIn.read(callback: staff, startedAt: publicConsole, pinned: false), SignInCallback(grant: "sgr_abcdefghijklmnop", console: internalConsole))
    }

    func testAPastedCodeIsTriedAtTheOtherKnownConsoleWhenTheFirstDoesNotKnowIt() async throws {
        XCTAssertEqual(ConsoleIssuer.candidates(startedAt: publicConsole, pinned: false), [publicConsole, internalConsole])
        XCTAssertEqual(ConsoleIssuer.candidates(startedAt: publicConsole, pinned: true), [publicConsole])
        let custom = URL(string: "https://console.example.org")!
        XCTAssertEqual(ConsoleIssuer.candidates(startedAt: custom, pinned: false), [custom, publicConsole, internalConsole])

        let unknown = SeyaliError.http(status: 400, code: "invalid_grant", message: "This sign-in code has expired or was already used. Sign in again.")
        let publicConsole = self.publicConsole
        let tried = Recorder()
        let (console, token) = try await ConsoleIssuer.exchange(candidates: [publicConsole, internalConsole]) { console -> String in
            tried.add(console)
            if console == publicConsole { throw unknown }
            return "sey_staff"
        }
        XCTAssertEqual(console, internalConsole)
        XCTAssertEqual(token, "sey_staff")
        XCTAssertEqual(tried.all, [publicConsole, internalConsole])

        do {
            _ = try await ConsoleIssuer.exchange(candidates: [publicConsole, internalConsole]) { console -> String in
                if console == publicConsole { throw unknown }
                throw URLError(.cannotFindHost)
            }
            XCTFail("no console took the code")
        } catch {
            XCTAssertEqual(error as? SeyaliError, unknown, "the person sees the first console's answer")
        }

        let suspended = Recorder()
        do {
            _ = try await ConsoleIssuer.exchange(candidates: [publicConsole, internalConsole]) { console -> String in
                suspended.add(console)
                throw SeyaliError.http(status: 403, code: OrganizationUnavailable.code, message: OrganizationUnavailable.message)
            }
            XCTFail("a suspended organization stops the sign-in")
        } catch {
            XCTAssertTrue(OrganizationUnavailable.matches(error))
            XCTAssertEqual(suspended.all, [publicConsole], "only an unknown code moves on to the next console")
        }
    }

    func testTheExchangeAndMeCarryTheOrganization() async throws {
        let transport = FakeTransport()
        transport.enqueue(json: #"{"token":"sey_k","user":{"id":"mem_1","email":"a@b.example","name":"A"},"organization":{"id":"org_cust1","slug":"team","name":"Team"},"connectEnabled":true}"#)
        transport.enqueue(json: #"{"user":{"id":"mem_1","email":"a@b.example","name":"A"},"session":{"activeOrganizationId":"org_cust1"}}"#)
        let exchange = try await ConsoleClient(console: publicConsole, token: nil, transport: transport).exchange(grant: "sgr_abcdefghijklmnop")
        XCTAssertEqual(exchange.organization.id, "org_cust1")
        let me = try await ConsoleClient(console: publicConsole, token: "sey_k", transport: transport).me()
        XCTAssertEqual(me.organizationId, "org_cust1")
    }

    func testASuspendedOrganizationSaysSoInPlainWords() async throws {
        let transport = FakeTransport()
        let body = #"{"error":"This organization is suspended: unpaid. Contact ParaFrames support to restore it.","code":"organization_unavailable","message":"This organization is suspended: unpaid. Contact ParaFrames support to restore it."}"#
        transport.enqueue(status: 403, json: body)
        transport.enqueue(status: 403, json: body)
        do {
            _ = try await ConsoleClient(console: publicConsole, token: "sey_k", transport: transport).me()
            XCTFail("suspended")
        } catch {
            XCTAssertTrue(OrganizationUnavailable.matches(error))
            XCTAssertEqual(error.localizedDescription, "Your organization is suspended. Contact your administrator.")
        }
        do {
            _ = try await ControllerClient(console: publicConsole, token: "sey_k", transport: transport).sessions()
            XCTFail("suspended")
        } catch {
            XCTAssertTrue(OrganizationUnavailable.matches(error))
            XCTAssertEqual(error.localizedDescription, "Your organization is suspended. Contact your administrator.")
        }
        XCTAssertFalse(OrganizationUnavailable.matches(SeyaliError.http(status: 403, code: "forbidden", message: "No")))
    }

    func testACustomAddressMustAnswerLikeAConsole() async throws {
        let console = URL(string: "https://console.example.org")!
        let good = FakeTransport()
        good.enqueue(json: #"{"ok":true}"#)
        try await ConsoleReachability.check(console, transport: good)
        XCTAssertEqual(good.recorded.first?.url?.absoluteString, "https://console.example.org/healthz")
        XCTAssertEqual(good.recorded.first?.timeoutInterval, ConsoleReachability.timeout)

        let other = FakeTransport()
        other.enqueue(status: 200, json: "<html></html>", headers: ["Content-Type": "text/html"])
        do {
            try await ConsoleReachability.check(console, transport: other)
            XCTFail("not a console")
        } catch {
            XCTAssertEqual(error.localizedDescription, "console.example.org is not a Seyali console.")
        }

        let down = FailingTransport()
        do {
            try await ConsoleReachability.check(console, transport: down)
            XCTFail("unreachable")
        } catch {
            XCTAssertEqual(error.localizedDescription, "console.example.org can't be reached. Check the address and your network.")
        }
    }
}

private final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var consoles: [URL] = []

    func add(_ console: URL) {
        lock.lock()
        consoles.append(console)
        lock.unlock()
    }

    var all: [URL] {
        lock.lock()
        defer { lock.unlock() }
        return consoles
    }
}

private struct FailingTransport: HTTPTransport {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        throw URLError(.cannotFindHost)
    }
}

final class ConsoleChoiceTests: XCTestCase {
    func testTheInternalChoiceIsOfferedOnlyToAnAppThatWasThere() {
        XCTAssertEqual(ConsoleChoice.offered(remembered: nil), [.publicConsole, .custom])
        XCTAssertEqual(ConsoleChoice.offered(remembered: ConsoleHosts.publicConsole), [.publicConsole, .custom])
        XCTAssertEqual(ConsoleChoice.offered(remembered: ConsoleHosts.internalConsole), [.publicConsole, .internalConsole, .custom])
        XCTAssertEqual(ConsoleChoice.current(nil), .publicConsole)
        XCTAssertEqual(ConsoleChoice.current(ConsoleHosts.internalConsole), .internalConsole)
        XCTAssertEqual(ConsoleChoice.current(URL(string: "https://console.example.org")!), .custom)
        XCTAssertEqual(ConsoleChoice.publicConsole.detail, "seyali.canoe-ai.com")
    }

    func testAnotherServerMustUseHTTPSAndAnswer() async throws {
        let transport = FakeTransport()
        transport.enqueue(json: #"{"ok":true}"#)
        let chosen = try await ConsoleChoice.custom.console(customAddress: " console.example.org/sign-in ", transport: transport)
        XCTAssertEqual(chosen.absoluteString, "https://console.example.org")
        do {
            _ = try await ConsoleChoice.custom.console(customAddress: "http://console.example.org", transport: transport)
            XCTFail("plain HTTP")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The console address must start with https://.")
        }
        let untouched = FakeTransport()
        let publicConsole = try await ConsoleChoice.publicConsole.console(customAddress: "ignored", transport: untouched)
        XCTAssertEqual(publicConsole, ConsoleHosts.publicConsole)
        XCTAssertTrue(untouched.recorded.isEmpty, "the built-in consoles need no check")
    }
}
