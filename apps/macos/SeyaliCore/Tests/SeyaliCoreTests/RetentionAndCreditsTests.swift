import XCTest
@testable import SeyaliCore

final class RetentionAndCreditsTests: XCTestCase {
    func testReadsEachModelsRetentionAndShowsItUnderTheModel() throws {
        let json = """
        {"llmProviders":[{"id":"lpr_seyali","name":"Acme","pinnedModelIds":[],"models":[
          {"id":"openai/gpt-5-mini","name":"openai/gpt-5-mini","retention":{"kind":"provider","days":30,"label":"Kept by the model provider for up to 30 days"},"config":{"id":"openai/gpt-5-mini","name":"openai/gpt-5-mini"}},
          {"id":"qwen3-coder-30b","name":"qwen3-coder-30b","retention":{"kind":"none","days":0,"label":"Not kept"}},
          {"id":"mystery","name":"mystery","retention":{"kind":"provider","days":null}},
          {"id":"older","name":"older"},
          {"id":"odd","name":"odd","retention":"forever"}
        ]}]}
        """
        let providers = try JSONDecoder().decode(ConsoleProviderList.self, from: Data(json.utf8)).llmProviders
        let options = ModelCatalog.options(console: providers, engine: [], defaultModelID: nil)
        XCTAssertEqual(options.map(\.id), ["paraframes/openai/gpt-5-mini", "paraframes/qwen3-coder-30b", "paraframes/mystery", "paraframes/older", "paraframes/odd"])
        XCTAssertEqual(options.map { $0.retention?.label }, ["Kept by the provider for up to 30 days", "Not kept", "Kept by the provider for an unknown time", nil, nil])
        XCTAssertEqual(options[1].retention?.keepsNothing, true)
        XCTAssertEqual(ModelCatalog.retention(console: providers, providerID: "paraframes", modelID: "openai/gpt-5-mini")?.days, 30)
        XCTAssertNil(ModelCatalog.retention(console: providers, providerID: "ollama", modelID: "openai/gpt-5-mini"), "only the console's own models are known")
    }

    func testReadsTheOrganizationsCreditsAndWarnsFromEightyPercent() throws {
        let json = """
        {"state":"unlimited","coverage":{"complete":true,"unpricedRequests":0},"buckets":[],
         "credits":{"month":"2026-12","resetAt":"2027-01-01T00:00:00.000Z","usedByYou":12.5,"organizationUsed":850,"allowance":1000,"left":150,"percent":85}}
        """
        let limits = try JSONDecoder().decode(ConsoleUsageLimits.self, from: Data(json.utf8))
        XCTAssertEqual(limits.credits?.usedByYou, 12.5)
        XCTAssertEqual(limits.credits?.warning, "Your organization has used 85% of this month's credits.")
        var used = try XCTUnwrap(limits.credits)
        used.percent = 100
        XCTAssertEqual(used.warning, "Your organization has used this month's credits. They reset on January 1, 2027.")
        used.percent = 40
        XCTAssertNil(used.warning)

        let older = try JSONDecoder().decode(ConsoleUsageLimits.self, from: Data(#"{"state":"unlimited","coverage":{"unpricedRequests":0},"buckets":[],"credits":{"month":3}}"#.utf8))
        XCTAssertNil(older.credits, "credits this app cannot read are left out")
    }

    func testShowsGuardsPlainRefusalInsteadOfTheHTTPBody() {
        let zdr = #"Forbidden: {"error":{"message":"gpt-5 isn't available with zero data retention, because the model provider keeps requests. Ask your administrator.","type":"seyali_guard","code":"zero_retention_required"}}"#
        XCTAssertEqual(GuardRefusal.plainMessage(zdr), "gpt-5 isn't available with zero data retention, because the model provider keeps requests. Ask your administrator.")
        let credits = #"{"error":{"message":"Your organization has used this month's credits. They reset on January 1, 2027.","type":"seyali_guard","code":"credits_exhausted"}}"#
        XCTAssertEqual(GuardRefusal.plainMessage(credits), "Your organization has used this month's credits. They reset on January 1, 2027.")
        XCTAssertEqual(GuardRefusal.plainMessage("The model timed out"), "The model timed out")
        let other = #"{"error":{"message":"raw","code":"something_else"}}"#
        XCTAssertEqual(GuardRefusal.plainMessage(other), other)
    }
}
