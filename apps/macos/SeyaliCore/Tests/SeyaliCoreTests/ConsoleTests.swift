import XCTest
@testable import SeyaliCore

final class ConsoleTests: XCTestCase {
    let console = URL(string: "https://seyali-admin.internal.paraframes.org")!

    func testDecodesTheConsolesRealAnswers() throws {
        let decoder = JSONDecoder()
        let exchange = try decoder.decode(DesktopHandoffExchange.self, from: try Fixture.data("console-exchange.json"))
        XCTAssertEqual(exchange.organization, ConsoleOrganization(id: "org_seyali", slug: "paraframes", name: "ParaFrames"))
        XCTAssertEqual(exchange.user.email, "dev@paraframes.org")
        XCTAssertEqual(try decoder.decode(ConsoleMe.self, from: try Fixture.data("console-me.json")).user.email, "dev@paraframes.org")
        XCTAssertEqual(try decoder.decode(ConsoleOrgs.self, from: try Fixture.data("console-orgs.json")).orgs.first?.role, "member")

        let providers = try decoder.decode(ConsoleProviderList.self, from: try Fixture.data("console-llm-providers.json")).llmProviders
        XCTAssertEqual(providers.map(\.id), ["lpr_seyali"])
        XCTAssertEqual(providers[0].models.map(\.id), ["qwen-coder", "gpt-5", "claude-opus"])
        XCTAssertEqual(providers[0].pinnedModelIds, ["qwen-coder"])

        let config = try decoder.decode(ConsoleDesktopConfig.self, from: try Fixture.data("console-desktop-config.json"))
        XCTAssertEqual(config.defaultModel?.modelID, "qwen-coder")

        let usage = try decoder.decode(ConsoleUsage.self, from: try Fixture.data("console-usage.json"))
        XCTAssertEqual(usage.usage.requestCount, 1)
        XCTAssertEqual(usage.totalsByModel, [ConsoleUsage.ModelTotal(model: "qwen-coder", tokens: 1500, costMicroUsd: nil)])

        let limits = try decoder.decode(ConsoleUsageLimits.self, from: try Fixture.data("console-usage-limits.json"))
        XCTAssertEqual(limits.state, "unlimited")
        XCTAssertEqual(limits.coverage.unpricedRequests, 1)

        let artifacts = try decoder.decode(ConsoleArtifactList.self, from: try Fixture.data("console-mcp-apps.json")).apps
        XCTAssertEqual(artifacts.first?.toolName, "open_app")
        XCTAssertTrue(artifacts.first?.resourceUri.hasPrefix("ui://openwork/apps/") == true)
    }

    func testDecodesAUsageLimitBucket() throws {
        let json = """
        {"serverTime":"2026-12-22T17:00:00.000Z","organizationId":"org_seyali","memberId":"mem_1","state":"limited",
         "coverage":{"complete":true,"unpricedRequests":0,"historicalCoverage":"tracked_since_epoch","trackingStartedAt":null},
         "buckets":[{"id":"bud_1","timeframe":"month","policyId":"bud_1","policyName":"Monthly personal budget",
           "baseAllowanceMicroUsd":50000000,"extensionMicroUsd":0,"allowanceMicroUsd":50000000,"usedMicroUsd":12500000,
           "remainingMicroUsd":37500000,"resetAt":"2027-01-01T00:00:00.000Z","hardLimit":true,"allowRequestReset":false,
           "canRequestReset":false,"resetRequestStatus":null}]}
        """
        let limits = try JSONDecoder().decode(ConsoleUsageLimits.self, from: Data(json.utf8))
        XCTAssertEqual(limits.buckets.first?.fractionUsed, 0.25)
        XCTAssertEqual(formatMicroUsd(12_500_000), "$12.50")
    }

    func testDecodesAutomations() throws {
        let decoder = JSONDecoder()
        let created = try decoder.decode(AutomationDetail.self, from: try Fixture.data("console-automation-created.json"))
        XCTAssertEqual(created.revision.schedule, .daily(timezone: "America/New_York", hour: 8, minute: 30))
        XCTAssertEqual(created.revision.schedule.summary, "Daily at 08:30 (America/New_York)")
        XCTAssertEqual(created.revision.model, AutomationModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"))
        XCTAssertEqual(created.revision.executionTarget, "cloud")
        let list = try decoder.decode(AutomationList.self, from: try Fixture.data("console-automation-list.json"))
        XCTAssertEqual(list.items.map(\.automation.name), ["Morning build check"])
        let run = try decoder.decode(AutomationRunEnvelope.self, from: try Fixture.data("console-automation-run.json")).run
        XCTAssertEqual(run.trigger, "manual")
        XCTAssertFalse(run.isFinished)
        XCTAssertEqual(try decoder.decode(AutomationRunList.self, from: try Fixture.data("console-automation-runs.json")).items.first?.id, run.id)
        let receipt = try decoder.decode(AutomationRunReceipt.self, from: try Fixture.data("console-automation-receipt.json"))
        XCTAssertEqual(receipt.run.id, run.id)
        XCTAssertEqual(try decoder.decode(AutomationDetail.self, from: try Fixture.data("console-automation-deactivated.json")).automation.state, "inactive")
    }


    func testAReceiptSaysWhenItsResultIsNotStored() throws {
        let json = """
        {"kept": false, "availableUntil": "2026-12-22T21:12:00.000Z"}
        """
        let retention = try JSONDecoder().decode(AutomationRunRetention.self, from: Data(json.utf8))
        XCTAssertFalse(retention.kept)
        XCTAssertEqual(retention.availableUntilDate?.timeIntervalSince1970, 1_797_973_920)
        let receipt = try JSONDecoder().decode(AutomationRunReceipt.self, from: try Fixture.data("console-automation-receipt.json"))
        XCTAssertNil(receipt.retention, "a console from before this change still decodes")
    }

    func testSchedulesRoundTripInTheConsolesShape() throws {
        let weekly = AutomationSchedule.weekly(timezone: "Europe/Berlin", daysOfWeek: [1, 3], hour: 9, minute: 5)
        let encoded = try JSONValue.parse(try jsonBody(weekly))
        XCTAssertEqual(encoded, ["kind": "weekly", "timezone": "Europe/Berlin", "daysOfWeek": [1, 3], "hour": 9, "minute": 5])
        XCTAssertEqual(try JSONDecoder().decode(AutomationSchedule.self, from: try jsonBody(weekly)), weekly)
        XCTAssertEqual(weekly.summary, "Weekly on Mon, Wed at 09:05 (Europe/Berlin)")
        let interval = try JSONDecoder().decode(AutomationSchedule.self, from: Data("{\"kind\":\"interval\",\"timezone\":\"UTC\",\"everyHours\":3}".utf8))
        XCTAssertEqual(interval.kind, "interval")
        XCTAssertEqual(interval.summary, "Every 3 hours")
        XCTAssertEqual(try JSONValue.parse(try jsonBody(interval))["everyHours"], 3)
    }

    func testCreatesCloudAutomationsWithTheMembersKey() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try Fixture.data("console-automation-created.json"))
        let client = ConsoleClient(console: console, token: "sey_key", transport: transport)
        let draft = NewCloudAutomation(name: "Morning build check", instructions: "Check the build.",
                                       schedule: .daily(timezone: "America/New_York", hour: 8, minute: 30),
                                       model: AutomationModelRef(providerId: "lpr_seyali", modelId: "qwen-coder"))
        XCTAssertEqual(draft.problems, [])
        let detail = try await client.createCloudAutomation(draft)
        XCTAssertEqual(detail.automation.state, "active")
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://seyali-admin.internal.paraframes.org/api/den/v1/cloud-automations")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer sey_key")
        XCTAssertEqual(request.bodyJSON, [
            "name": "Morning build check",
            "schedule": ["kind": "daily", "timezone": "America/New_York", "hour": 8, "minute": 30],
            "action": ["kind": "agent", "instructions": "Check the build.", "model": ["providerId": "lpr_seyali", "modelId": "qwen-coder"]],
        ])
    }

    func testDraftProblems() {
        let draft = NewCloudAutomation(name: " ", instructions: "", schedule: .weekly(timezone: "UTC", daysOfWeek: [], hour: 1, minute: 0),
                                       model: AutomationModelRef(providerId: "lpr_seyali", modelId: "m"))
        XCTAssertEqual(draft.problems, ["Give the Automation a name.", "Write the instructions.", "Pick at least one day."])
    }

    func testRunsSignsOutAndReportsExpiredKeys() async throws {
        let transport = FakeTransport()
        transport.enqueue(status: 201, data: try Fixture.data("console-automation-run.json"))
        transport.enqueue(json: "{\"success\":true}")
        transport.enqueue(status: 401, json: "{\"error\":\"invalid_token\",\"message\":\"Sign in to Seyali again\"}")
        transport.enqueue(status: 400, json: "{\"error\":\"cloud_unavailable\",\"message\":\"The cloud worker is not running\"}")
        let client = ConsoleClient(console: console, token: "sey_key", transport: transport)
        let run = try await client.runNow(automationId: "aut_1")
        XCTAssertEqual(run.status, "queued")
        try await client.signOut()
        do {
            _ = try await client.me()
            XCTFail("expected an error")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .signedOut)
        }
        do {
            _ = try await client.automations()
            XCTFail("expected an error")
        } catch let error as SeyaliError {
            XCTAssertEqual(error, .http(status: 400, code: "cloud_unavailable", message: "The cloud worker is not running"))
        }
        let paths = transport.recorded.map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" }
        XCTAssertEqual(paths, ["POST /api/den/v1/automations/aut_1/run", "POST /api/den/api/auth/sign-out", "GET /api/den/v1/me", "GET /api/den/v1/automations"])
        XCTAssertEqual(transport.recorded[0].bodyJSON, ["executionTarget": "cloud"])
    }

    func testRefusesToSendWithoutAKey() async {
        let client = ConsoleClient(console: console, token: nil, transport: FakeTransport())
        do {
            _ = try await client.me()
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? SeyaliError, .signedOut)
        }
    }
}
