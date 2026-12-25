using SeyaliCore.Engine;

namespace SeyaliCore.Console;

/// <summary>One choice in the composer's model picker.</summary>
public sealed record ModelOption(EngineModelRef EngineRef, AutomationModelRef AutomationRef, string Name, bool IsDefault, bool AcceptsImages = false, ModelRetention? Retention = null)
{
    /// <summary><c>paraframes/&lt;console model id&gt;</c>.</summary>
    public string Id => EngineRef.Text;

    /// <summary>The vendor before the <c>/</c> of the model id (<c>openai</c> for <c>openai/gpt-6-luna</c>); null for the organization's own models.</summary>
    public string? Vendor
    {
        get
        {
            var slash = EngineRef.Id.IndexOf('/');
            return slash > 0 ? EngineRef.Id[..slash] : null;
        }
    }

    /// <summary>The name without its vendor prefix: <c>gpt-6-luna</c> for <c>openai/gpt-6-luna</c>.</summary>
    public string ShortName => Vendor is { } vendor && Name.StartsWith(vendor + "/", StringComparison.Ordinal) ? Name[(vendor.Length + 1)..] : Name;

    /// <summary>Two letters for the row's badge, from its group title.</summary>
    public static string Badge(string title) => new string(title.Where(char.IsLetterOrDigit).Take(2).ToArray()).ToUpperInvariant();
}

/// <summary>One heading of the model picker and its models.</summary>
public sealed record ModelGroup(string Id, string Title, IReadOnlyList<ModelOption> Options);

/// <summary>
/// Maps the console's model list to the engine's. The console offers one provider, <c>lpr_seyali</c>; the engine reaches
/// the same models through its compiled-in <c>paraframes</c> provider pointed at the console's Seyali Guard. A console
/// model <c>qwen-coder</c> is therefore <c>paraframes/qwen-coder</c> in the engine, with no engine config file.
/// </summary>
public static class ModelCatalog
{
    public const string EngineProviderID = "paraframes";
    public const string ConsoleProviderID = "lpr_seyali";

    /// <summary>
    /// Console models first, in the console's order, marked with the organization's default. When the console cannot be
    /// reached, the engine's own <c>paraframes</c> models are offered instead. Whether a model reads images comes from the
    /// console; without it, from the engine; a model nobody describes is text only.
    /// </summary>
    public static List<ModelOption> Options(IReadOnlyList<ConsoleProvider> providers, IReadOnlyList<EngineModel> models, string? defaultModelID)
    {
        var provider = providers.FirstOrDefault(item => item.Id == ConsoleProviderID) ?? providers.FirstOrDefault();
        var pinned = defaultModelID is not null ? NormalizedModelID(defaultModelID) : provider?.PinnedModelIds?.FirstOrDefault();
        var options = new List<ModelOption>();
        if (provider is { Models.Count: > 0 })
        {
            foreach (var model in provider.Models)
                options.Add(Option(model.Id, model.Name, provider.Id, model.Id == pinned, model.AcceptsImages ?? false, model.Retention));
        }
        else
        {
            foreach (var model in models.Where(model => model.ProviderID == EngineProviderID && model.Enabled != false))
                options.Add(Option(model.Id, model.Name, ConsoleProviderID, model.Id == pinned, model.AcceptsImages ?? false));
        }
        var seen = new HashSet<string>();
        return options.Where(option => seen.Add(option.Id)).ToList();
    }

    /// <summary>The option to preselect: the session's model, else the organization's default, else the first.</summary>
    public static ModelOption? Preferred(IReadOnlyList<ModelOption> options, EngineModelRef? session) =>
        (session is null ? null : options.FirstOrDefault(option => option.EngineRef.SameModel(session)))
        ?? options.FirstOrDefault(option => option.IsDefault) ?? options.FirstOrDefault();

    /// <summary>The console sometimes names the default with its provider, <c>lpr_seyali/qwen-coder</c> or <c>paraframes/qwen-coder</c>.</summary>
    public static string NormalizedModelID(string id)
    {
        foreach (var prefix in new[] { ConsoleProviderID + "/", EngineProviderID + "/" })
            if (id.StartsWith(prefix, StringComparison.Ordinal)) return id[prefix.Length..];
        return id;
    }

    /// <summary>The models for the picker, grouped by who makes them: the organization's own first, then each vendor. <paramref name="query"/> filters by name or id, ignoring case.</summary>
    public static List<ModelGroup> Groups(IReadOnlyList<ModelOption> options, string? organizationName, string query = "")
    {
        var needle = query.Trim().ToLowerInvariant();
        var order = new List<string>();
        var members = new Dictionary<string, List<ModelOption>>();
        foreach (var option in options)
        {
            if (needle.Length > 0 && !option.Name.ToLowerInvariant().Contains(needle, StringComparison.Ordinal) && !option.EngineRef.Id.ToLowerInvariant().Contains(needle, StringComparison.Ordinal)) continue;
            var key = option.Vendor ?? "";
            if (!members.ContainsKey(key))
            {
                order.Add(key);
                members[key] = [];
            }
            members[key].Add(option);
        }
        if (order.IndexOf("") > 0)
        {
            order.Remove("");
            order.Insert(0, "");
        }
        var organization = organizationName?.Trim() ?? "";
        return order.Select(key => new ModelGroup(key, key.Length == 0 ? (organization.Length == 0 ? "Organization" : organization) : VendorName(key), members[key])).ToList();
    }

    private static readonly Dictionary<string, string> KnownVendors = new()
    {
        ["openai"] = "OpenAI", ["anthropic"] = "Anthropic", ["google"] = "Google", ["gemini"] = "Google", ["meta"] = "Meta",
        ["meta-llama"] = "Meta", ["mistral"] = "Mistral", ["mistralai"] = "Mistral", ["qwen"] = "Qwen", ["deepseek"] = "DeepSeek",
        ["xai"] = "xAI", ["x-ai"] = "xAI", ["cohere"] = "Cohere", ["amazon"] = "Amazon", ["azure"] = "Azure", ["bedrock"] = "Amazon Bedrock",
        ["moonshot"] = "Moonshot", ["moonshotai"] = "Moonshot", ["zai"] = "Z.ai", ["ollama"] = "Ollama",
    };

    /// <summary>A readable name for a vendor prefix.</summary>
    public static string VendorName(string key) =>
        KnownVendors.TryGetValue(key.ToLowerInvariant(), out var name) ? name : key.Length == 0 ? key : char.ToUpperInvariant(key[0]) + key[1..];

    private static ModelOption Option(string id, string name, string consoleProvider, bool isDefault, bool acceptsImages, ModelRetention? retention = null) =>
        new(new EngineModelRef(EngineProviderID, id), new AutomationModelRef(consoleProvider, id), name.Length == 0 ? id : name, isDefault, acceptsImages, retention);
}

/// <summary>
/// Which model the composer has selected, and whether the person picked it. An automatic choice follows the open
/// session's model, the person's last pick, the organization's default, and the first model only when there is no
/// default. A choice the person makes stays until they open another session.
/// </summary>
public sealed class ModelChoice
{
    public string? SelectedID { get; private set; }
    public bool IsExplicit { get; private set; }

    public ModelChoice(string? selectedID = null) => SelectedID = selectedID;

    public void Resolve(IReadOnlyList<ModelOption> options, string? saved, EngineModelRef? session)
    {
        if (IsExplicit && SelectedID is { } id && options.Any(option => option.Id == id)) return;
        IsExplicit = false;
        if (session is not null && options.FirstOrDefault(option => option.EngineRef.SameModel(session)) is { } match) SelectedID = match.Id;
        else if (saved is not null && options.Any(option => option.Id == saved)) SelectedID = saved;
        else SelectedID = (options.FirstOrDefault(option => option.IsDefault) ?? options.FirstOrDefault())?.Id;
    }

    /// <summary>The person picked a model in the picker.</summary>
    public void Choose(string id)
    {
        SelectedID = id;
        IsExplicit = true;
    }

    /// <summary>Another session was opened: the next <see cref="Resolve"/> follows that session again.</summary>
    public void Release() => IsExplicit = false;
}
