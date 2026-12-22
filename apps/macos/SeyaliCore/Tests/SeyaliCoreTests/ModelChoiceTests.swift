import XCTest
@testable import SeyaliCore

final class ModelChoiceTests: XCTestCase {
    private func consoleProviders(pinned: [String]? = nil) throws -> [ConsoleProvider] {
        let pinnedJSON = pinned.map { "\"pinnedModelIds\": [" + $0.map { "\"\($0)\"" }.joined(separator: ",") + "]," } ?? ""
        let json = """
        {"llmProviders": [{"id": "lpr_seyali", "providerId": "seyali", "name": "ParaFrames", \(pinnedJSON)
          "models": [{"id": "openai/gpt-6-luna", "name": "openai/gpt-6-luna"},
                     {"id": "anthropic/claude-opus", "name": "anthropic/claude-opus"},
                     {"id": "qwen3-coder", "name": "qwen3-coder"},
                     {"id": "openai/gpt-6-mini", "name": "openai/gpt-6-mini"}]}]}
        """
        return try JSONDecoder().decode(ConsoleProviderList.self, from: Data(json.utf8)).llmProviders
    }

    private let engineModels = [
        EngineModel(id: "openai/gpt-6-luna", providerID: "paraframes", name: "openai/gpt-6-luna", enabled: true, status: "active"),
        EngineModel(id: "qwen3-coder", providerID: "paraframes", name: "qwen3-coder", enabled: true, status: "active"),
    ]

    func testTheOrganizationDefaultIsSelectedNotTheFirstModel() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: engineModels, defaultModelID: "qwen3-coder")
        var choice = ModelChoice()
        choice.resolve(options, saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/qwen3-coder")
        XCTAssertFalse(choice.isExplicit)
    }

    func testTheDefaultMayNameItsProvider() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: "lpr_seyali/qwen3-coder")
        XCTAssertEqual(options.filter(\.isDefault).map(\.id), ["paraframes/qwen3-coder"])
    }

    func testPinnedModelIsTheDefaultWhenTheConsoleNamesNone() throws {
        let options = ModelCatalog.options(console: try consoleProviders(pinned: ["anthropic/claude-opus"]), engine: [], defaultModelID: nil)
        var choice = ModelChoice()
        choice.resolve(options, saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/anthropic/claude-opus")
    }

    func testFirstModelOnlyWithoutAnyDefault() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: nil)
        var choice = ModelChoice()
        choice.resolve(options, saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/openai/gpt-6-luna")
    }

    /// The engine's list can arrive before the console's: the first engine model must not stick.
    func testAnAutomaticChoiceMovesToTheDefaultWhenTheConsoleAnswers() throws {
        var choice = ModelChoice()
        choice.resolve(ModelCatalog.options(console: [], engine: engineModels, defaultModelID: nil), saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/openai/gpt-6-luna")
        choice.resolve(ModelCatalog.options(console: try consoleProviders(), engine: engineModels, defaultModelID: "qwen3-coder"),
                       saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/qwen3-coder")
    }

    func testThePersonsChoiceWinsAndIsKeptUntilAnotherSessionOpens() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: "qwen3-coder")
        var choice = ModelChoice()
        choice.resolve(options, saved: nil, session: nil)
        choice.choose("paraframes/openai/gpt-6-mini")
        choice.resolve(options, saved: nil, session: EngineModelRef(providerID: "paraframes", id: "qwen3-coder"))
        XCTAssertEqual(choice.selectedID, "paraframes/openai/gpt-6-mini")
        XCTAssertTrue(choice.isExplicit)

        choice.release()
        choice.resolve(options, saved: nil, session: EngineModelRef(providerID: "paraframes", id: "anthropic/claude-opus", variant: "default"))
        XCTAssertEqual(choice.selectedID, "paraframes/anthropic/claude-opus")
    }

    func testASavedChoiceIsUsedWhileTheConsoleStillOffersIt() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: "qwen3-coder")
        var choice = ModelChoice()
        choice.resolve(options, saved: "paraframes/openai/gpt-6-mini", session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/openai/gpt-6-mini")
        choice.resolve(options, saved: "paraframes/retired-model", session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/qwen3-coder")
    }

    func testAnExplicitChoiceTheConsoleWithdrawsFallsBackToTheDefault() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: "qwen3-coder")
        var choice = ModelChoice()
        choice.choose("paraframes/retired-model")
        choice.resolve(options, saved: nil, session: nil)
        XCTAssertEqual(choice.selectedID, "paraframes/qwen3-coder")
        XCTAssertFalse(choice.isExplicit)
    }

    func testGroupsPutTheOrganizationFirstThenVendors() throws {
        let options = ModelCatalog.options(console: try consoleProviders(), engine: [], defaultModelID: "qwen3-coder")
        let groups = ModelCatalog.groups(options, organizationName: "ParaFrames")
        XCTAssertEqual(groups.map(\.title), ["ParaFrames", "OpenAI", "Anthropic"])
        XCTAssertEqual(groups[0].options.map(\.shortName), ["qwen3-coder"])
        XCTAssertEqual(groups[1].options.map(\.shortName), ["gpt-6-luna", "gpt-6-mini"])
        XCTAssertEqual(ModelCatalog.groups(options, organizationName: nil).first?.title, "Organization")

        let searched = ModelCatalog.groups(options, organizationName: "ParaFrames", query: " MINI ")
        XCTAssertEqual(searched.map(\.title), ["OpenAI"])
        XCTAssertEqual(searched.first?.options.map(\.id), ["paraframes/openai/gpt-6-mini"])
        XCTAssertTrue(ModelCatalog.groups(options, organizationName: nil, query: "nothing-like-this").isEmpty)
    }
}
