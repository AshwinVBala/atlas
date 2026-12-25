import Foundation

/// One choice in the composer's model picker.
public struct ModelOption: Hashable, Sendable, Identifiable {
    /// What the engine runs: `paraframes/<console model id>`.
    public var engineRef: EngineModelRef
    /// What an Automation stores: the console provider (`lpr_seyali`) and the same model id.
    public var automationRef: AutomationModelRef
    public var name: String
    public var isDefault: Bool
    /// True when the console marks the model as reading images, so the composer may send it attachments.
    public var acceptsImages: Bool = false
    /// Whether the model's provider keeps requests, shown under the model; nil when the console does not say.
    public var retention: ModelRetention? = nil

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
    ///
    /// Whether a model reads images comes from the console (its "Accepts images" setting, sent as the model's
    /// `modalities`). When the console's list is not available, the engine's own capabilities decide. A model nobody
    /// describes is treated as text only, so an image is never sent where it would fail.
    public static func options(console providers: [ConsoleProvider], engine models: [EngineModel], defaultModelID: String?) -> [ModelOption] {
        let provider = providers.first(where: { $0.id == consoleProviderID }) ?? providers.first
        let pinned = (defaultModelID.map(normalizedModelID) ?? provider?.pinnedModelIds?.first)
        var options: [ModelOption] = []
        if let provider = provider, !provider.models.isEmpty {
            for model in provider.models {
                options.append(option(id: model.id, name: model.name, consoleProvider: provider.id, isDefault: model.id == pinned,
                                      acceptsImages: model.acceptsImages ?? false, retention: model.retention))
            }
        } else {
            for model in models where model.providerID == engineProviderID && model.enabled != false {
                options.append(option(id: model.id, name: model.name, consoleProvider: consoleProviderID, isDefault: model.id == pinned,
                                      acceptsImages: model.acceptsImages ?? false))
            }
        }
        var seen = Set<String>()
        return options.filter { seen.insert($0.id).inserted }
    }

    /// Each console model's retention, to label models other screens list by engine provider and model id, such as
    /// a computer's folder models on the iPhone. Only the console's own models are known.
    public static func retention(console providers: [ConsoleProvider], providerID: String, modelID: String) -> ModelRetention? {
        guard providerID == engineProviderID || providerID == consoleProviderID else { return nil }
        let provider = providers.first(where: { $0.id == consoleProviderID }) ?? providers.first
        return provider?.models.first(where: { $0.id == modelID })?.retention
    }

    /// The option to preselect: the session's model, else the organization's default, else the first.
    public static func preferred(_ options: [ModelOption], session: EngineModelRef?) -> ModelOption? {
        if let session = session, let match = options.first(where: { $0.engineRef.sameModel(as: session) }) { return match }
        return options.first(where: { $0.isDefault }) ?? options.first
    }

    /// The console sometimes names the default with its provider, `lpr_seyali/qwen-coder` or `paraframes/qwen-coder`.
    static func normalizedModelID(_ id: String) -> String {
        for prefix in [consoleProviderID + "/", engineProviderID + "/"] where id.hasPrefix(prefix) {
            return String(id.dropFirst(prefix.count))
        }
        return id
    }

    /// The models for the picker, grouped by who makes them: the organization's own models first (under its name),
    /// then each vendor named before the `/` of a model id (`openai/gpt-6-luna` is under OpenAI). `query` filters by
    /// name or id, ignoring case.
    public static func groups(_ options: [ModelOption], organizationName: String?, query: String = "") -> [ModelGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var order: [String] = []
        var members: [String: [ModelOption]] = [:]
        for option in options {
            if !needle.isEmpty && !option.name.lowercased().contains(needle) && !option.engineRef.id.lowercased().contains(needle) { continue }
            let key = option.vendor ?? ""
            if members[key] == nil { order.append(key) }
            members[key, default: []].append(option)
        }
        if let index = order.firstIndex(of: ""), index != 0 {
            order.remove(at: index)
            order.insert("", at: 0)
        }
        let organization = organizationName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return order.map { key in
            ModelGroup(id: key, title: key.isEmpty ? (organization.isEmpty ? "Organization" : organization) : vendorName(key),
                       options: members[key] ?? [])
        }
    }

    /// A readable name for a vendor prefix.
    public static func vendorName(_ key: String) -> String {
        let known: [String: String] = [
            "openai": "OpenAI", "anthropic": "Anthropic", "google": "Google", "gemini": "Google", "meta": "Meta",
            "meta-llama": "Meta", "mistral": "Mistral", "mistralai": "Mistral", "qwen": "Qwen", "deepseek": "DeepSeek",
            "xai": "xAI", "x-ai": "xAI", "cohere": "Cohere", "amazon": "Amazon", "azure": "Azure", "bedrock": "Amazon Bedrock",
            "moonshot": "Moonshot", "moonshotai": "Moonshot", "zai": "Z.ai", "ollama": "Ollama",
        ]
        if let name = known[key.lowercased()] { return name }
        guard let first = key.first else { return key }
        return first.uppercased() + key.dropFirst()
    }

    static func option(id: String, name: String, consoleProvider: String, isDefault: Bool, acceptsImages: Bool, retention: ModelRetention? = nil) -> ModelOption {
        ModelOption(engineRef: EngineModelRef(providerID: engineProviderID, id: id),
                    automationRef: AutomationModelRef(providerId: consoleProvider, modelId: id),
                    name: name.isEmpty ? id : name, isDefault: isDefault, acceptsImages: acceptsImages, retention: retention)
    }
}

/// One heading of the model picker and its models.
public struct ModelGroup: Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var options: [ModelOption]
}

extension ModelOption {
    /// The vendor before the `/` of the model id (`openai` for `openai/gpt-6-luna`); nil for the organization's own models.
    public var vendor: String? {
        let id = engineRef.id
        guard let slash = id.firstIndex(of: "/"), slash != id.startIndex else { return nil }
        return String(id[..<slash])
    }

    /// The name without its vendor prefix: `gpt-6-luna` for `openai/gpt-6-luna`.
    public var shortName: String {
        if let vendor = vendor, name.hasPrefix(vendor + "/") { return String(name.dropFirst(vendor.count + 1)) }
        return name
    }
}

/// Which model the composer has selected, and whether the person picked it.
///
/// An automatic choice follows what the app learns: the open session's model, the person's last pick, the
/// organization's default (`GET /api/den/v1/me/desktop-config`), and the first model only when there is no default.
/// It is worked out again whenever the model list changes, so a list that arrives before the console's default does
/// not leave the first model selected. A choice the person makes stays until they open another session.
public struct ModelChoice: Equatable, Sendable {
    public private(set) var selectedID: String?
    public private(set) var isExplicit = false

    public init(selectedID: String? = nil) {
        self.selectedID = selectedID
    }

    public mutating func resolve(_ options: [ModelOption], saved: String?, session: EngineModelRef?) {
        if isExplicit, let id = selectedID, options.contains(where: { $0.id == id }) { return }
        isExplicit = false
        if let session = session, let match = options.first(where: { $0.engineRef.sameModel(as: session) }) {
            selectedID = match.id
        } else if let saved = saved, options.contains(where: { $0.id == saved }) {
            selectedID = saved
        } else {
            selectedID = (options.first(where: { $0.isDefault }) ?? options.first)?.id
        }
    }

    /// The person picked a model in the picker.
    public mutating func choose(_ id: String) {
        selectedID = id
        isExplicit = true
    }

    /// Another session was opened: the next `resolve` follows that session again.
    public mutating func release() {
        isExplicit = false
    }
}
