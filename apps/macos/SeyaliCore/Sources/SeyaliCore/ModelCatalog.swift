import Foundation

/// One choice in the composer's model picker.
public struct ModelOption: Hashable, Sendable, Identifiable {
    /// What the engine runs: `paraframes/<console model id>`.
    public var engineRef: EngineModelRef
    /// What an Automation stores: the console provider (`lpr_seyali`) and the same model id.
    public var automationRef: AutomationModelRef
    public var name: String
    public var isDefault: Bool

    public var id: String { engineRef.string }
}

/// Maps the console's model list to the engine's.
///
/// The console offers one provider, `lpr_seyali`, whose models are the ones this member may use. The engine reaches
/// the same models through its compiled-in `paraframes` provider, which points at the console's Seyali Guard
/// (`PARAFRAMES_MODEL_BASE_URL=<console>/v1`) and lists Guard's `/v1/models` with the member's key. A console model
/// `qwen-coder` is therefore `paraframes/qwen-coder` in the engine, with no engine config file.
public enum ModelCatalog {
    public static let engineProviderID = "paraframes"
    public static let consoleProviderID = "lpr_seyali"

    /// Console models first, in the console's order, marked with the organization's default. Models the engine
    /// already lists but the console no longer offers are left out; when the console cannot be reached, the
    /// engine's own `paraframes` models are offered instead.
    public static func options(console providers: [ConsoleProvider], engine models: [EngineModel], defaultModelID: String?) -> [ModelOption] {
        let provider = providers.first(where: { $0.id == consoleProviderID }) ?? providers.first
        let pinned = defaultModelID ?? provider?.pinnedModelIds?.first
        var options: [ModelOption] = []
        if let provider = provider, !provider.models.isEmpty {
            for model in provider.models {
                options.append(option(id: model.id, name: model.name, consoleProvider: provider.id, isDefault: model.id == pinned))
            }
        } else {
            for model in models where model.providerID == engineProviderID && model.enabled != false {
                options.append(option(id: model.id, name: model.name, consoleProvider: consoleProviderID, isDefault: model.id == pinned))
            }
        }
        var seen = Set<String>()
        return options.filter { seen.insert($0.id).inserted }
    }

    /// The option to preselect: the session's model, else the organization's default, else the first.
    public static func preferred(_ options: [ModelOption], session: EngineModelRef?) -> ModelOption? {
        if let session = session, let match = options.first(where: { $0.engineRef.sameModel(as: session) }) { return match }
        return options.first(where: { $0.isDefault }) ?? options.first
    }

    static func option(id: String, name: String, consoleProvider: String, isDefault: Bool) -> ModelOption {
        ModelOption(engineRef: EngineModelRef(providerID: engineProviderID, id: id),
                    automationRef: AutomationModelRef(providerId: consoleProvider, modelId: id),
                    name: name.isEmpty ? id : name, isDefault: isDefault)
    }
}
