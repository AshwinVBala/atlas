using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using SeyaliCore.Http;

namespace SeyaliCore.Console;

public sealed record ConsoleUser(string Id, string Email, string Name);

public sealed record ConsoleOrganization(string Id, string Slug, string Name);

/// <summary><c>POST /api/den/v1/auth/desktop-handoff/exchange</c>. <see cref="Token"/> is the member's personal key.</summary>
public sealed record DesktopHandoffExchange(string Token, ConsoleUser User, ConsoleOrganization Organization);

/// <summary><c>GET /api/den/v1/me</c>. <c>session.activeOrganizationId</c> is the organization the key belongs to.</summary>
public sealed record ConsoleMe(ConsoleUser User, ConsoleMe.SessionInfo? Session = null)
{
    public sealed record SessionInfo(string? ActiveOrganizationId);

    public string? OrganizationId => Session?.ActiveOrganizationId;
}

/// <summary><c>GET /api/den/v1/me/orgs</c>.</summary>
public sealed record ConsoleOrgs(IReadOnlyList<ConsoleOrgs.Entry> Orgs, string? ActiveOrgId)
{
    public sealed record Entry(string Id, string Slug, string Name, string? Role);
}

/// <summary>One model the console offers this member, from <c>GET /api/den/v1/llm-providers</c>.</summary>
[JsonConverter(typeof(ConsoleProviderModelConverter))]
public sealed record ConsoleProviderModel(string Id, string Name, ConsoleProviderModel.ModelConfig? Config = null)
{
    /// <summary>The model's settings in the desktop's provider config: whether it takes attachments and what it reads.</summary>
    public sealed record ModelConfig(bool? Attachment = null, ModelModalities? Modalities = null);

    public sealed record ModelModalities(IReadOnlyList<string>? Input);

    /// <summary>True when the console says this model reads images; null when an older console does not say.</summary>
    public bool? AcceptsImages
    {
        get
        {
            if (Config?.Modalities?.Input is { } input) return input.Any(item => item.StartsWith("image", StringComparison.Ordinal));
            return Config?.Attachment;
        }
    }
}

/// <summary>A config this app cannot read leaves the model listed, as text only.</summary>
public sealed class ConsoleProviderModelConverter : JsonConverter<ConsoleProviderModel>
{
    public override ConsoleProviderModel Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        var root = document.RootElement;
        var id = root.GetProperty("id").GetString() ?? throw new JsonException("model without id");
        var name = root.GetProperty("name").GetString() ?? id;
        ConsoleProviderModel.ModelConfig? config = null;
        if (root.TryGetProperty("config", out var element) && element.ValueKind == JsonValueKind.Object)
        {
            bool? attachment = element.TryGetProperty("attachment", out var a) && a.ValueKind is JsonValueKind.True or JsonValueKind.False ? a.GetBoolean() : null;
            ConsoleProviderModel.ModelModalities? modalities = null;
            if (element.TryGetProperty("modalities", out var m) && m.ValueKind == JsonValueKind.Object && m.TryGetProperty("input", out var input))
            {
                if (input.ValueKind == JsonValueKind.Array)
                    modalities = new ConsoleProviderModel.ModelModalities(input.EnumerateArray().Where(item => item.ValueKind == JsonValueKind.String).Select(item => item.GetString() ?? "").ToList());
                else
                    attachment = null;
            }
            config = new ConsoleProviderModel.ModelConfig(attachment, modalities);
        }
        return new ConsoleProviderModel(id, name, config);
    }

    public override void Write(Utf8JsonWriter writer, ConsoleProviderModel value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteString("id", value.Id);
        writer.WriteString("name", value.Name);
        writer.WriteEndObject();
    }
}

public sealed record ConsoleProvider(string Id, string? ProviderId, string Name, IReadOnlyList<ConsoleProviderModel> Models, IReadOnlyList<string>? PinnedModelIds);

public sealed record ConsoleProviderList(IReadOnlyList<ConsoleProvider> LlmProviders);

/// <summary><c>GET /api/den/v1/me/desktop-config</c>. Only the fields this app reads.</summary>
public sealed record ConsoleDesktopConfig(ConsoleDesktopConfig.DefaultModelRef? DefaultModel, bool? AutomationsEnabled, bool? CloudAutomationsEnabled)
{
    public sealed record DefaultModelRef([property: JsonPropertyName("providerID")] string ProviderID, [property: JsonPropertyName("modelID")] string ModelID);
}

/// <summary><c>GET /api/den/v1/gateway/usage/me?days=30</c>.</summary>
public sealed record ConsoleUsage(ConsoleUsage.Summary Usage, IReadOnlyList<ConsoleUsage.Model> Models)
{
    public sealed record Series(string Id, string Label);
    public sealed record Day(string Date, long TotalTokens, IReadOnlyDictionary<string, long> Values, long TotalCostMicroUsd, IReadOnlyDictionary<string, long?> CostValues);
    public sealed record Summary(int Days, string From, string To, int RequestCount, long TotalTokens, long TotalCostMicroUsd, int? UnpricedRequests, IReadOnlyList<Series> Series, IReadOnlyList<Day> Daily);
    public sealed record Price(double Input, double Output);
    public sealed record Model(string Id, string Name, Price? Price);

    /// <summary>Tokens and cost per model over the whole period. Cost is null when some use has no price, so the true cost is unknown.</summary>
    public sealed record ModelTotal(string ModelId, long Tokens, long? CostMicroUsd);

    public IReadOnlyList<ModelTotal> TotalsByModel
    {
        get
        {
            var tokens = new Dictionary<string, long>();
            var cost = new Dictionary<string, long>();
            var unpriced = new HashSet<string>();
            foreach (var day in Usage.Daily)
            {
                foreach (var (model, value) in day.Values) tokens[model] = tokens.GetValueOrDefault(model) + value;
                foreach (var (model, value) in day.CostValues)
                {
                    if (value is { } priced) cost[model] = cost.GetValueOrDefault(model) + priced;
                    else unpriced.Add(model);
                }
            }
            return tokens.Select(entry => new ModelTotal(entry.Key, entry.Value, unpriced.Contains(entry.Key) ? null : cost.GetValueOrDefault(entry.Key)))
                .OrderByDescending(total => total.Tokens).ThenBy(total => total.ModelId, StringComparer.Ordinal).ToList();
        }
    }
}

/// <summary><c>GET /api/den/v1/gateway/usage-limits/me</c>.</summary>
public sealed record ConsoleUsageLimits(string State, ConsoleUsageLimits.CoverageInfo Coverage, IReadOnlyList<ConsoleUsageLimits.Bucket> Buckets)
{
    public sealed record Bucket(string Id, string Timeframe, string PolicyName, long AllowanceMicroUsd, long UsedMicroUsd, long RemainingMicroUsd, string ResetAt, bool HardLimit)
    {
        public double FractionUsed => AllowanceMicroUsd > 0 ? Math.Min(1, (double)UsedMicroUsd / AllowanceMicroUsd) : 0;
    }

    public sealed record CoverageInfo(bool? Complete, int UnpricedRequests);
}

/// <summary>One artifact from <c>GET /api/den/v1/mcp-apps</c>.</summary>
public sealed record ConsoleArtifact(string ConnectionId, string ToolName, string ResourceUri, string Title, string? Description = null, string? PluginName = null, bool? IsOwner = null, bool? CanDelete = null)
{
    public string Id => ConnectionId;
}

public sealed record ConsoleArtifactList(IReadOnlyList<ConsoleArtifact> Apps);

public static class Money
{
    /// <summary>Formats micro-dollars as dollars, e.g. <c>$1.25</c>.</summary>
    public static string FormatMicroUsd(long micro)
    {
        var dollars = micro / 1_000_000.0;
        return "$" + dollars.ToString(dollars is > 0 and < 0.01 ? "0.0000" : "0.00", CultureInfo.InvariantCulture);
    }
}
