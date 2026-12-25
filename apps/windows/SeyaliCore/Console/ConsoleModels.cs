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
public sealed record ConsoleProviderModel(string Id, string Name, ConsoleProviderModel.ModelConfig? Config = null, ModelRetention? Retention = null)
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
        return new ConsoleProviderModel(id, name, config, root.TryGetProperty("retention", out var retention) ? ModelRetention.From(retention) : null);
    }

    public override void Write(Utf8JsonWriter writer, ConsoleProviderModel value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteString("id", value.Id);
        writer.WriteString("name", value.Name);
        writer.WriteEndObject();
    }
}

/// <summary>
/// Whether a model's provider keeps the requests sent to it, as the console publishes it on each model. Customers see
/// only the kind and the days, never which company runs the model.
/// </summary>
public sealed record ModelRetention(string Kind, int? Days)
{
    public bool KeepsNothing => Kind == "none";

    /// <summary>The line under the model in the picker.</summary>
    public string Label
    {
        get
        {
            if (KeepsNothing) return "Not kept";
            if (Days is not { } days || days <= 0) return "Kept by the provider for an unknown time";
            return $"Kept by the provider for up to {days} {(days == 1 ? "day" : "days")}";
        }
    }

    /// <summary>A retention this app cannot read is left out.</summary>
    public static ModelRetention? From(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String) return null;
        int? days = element.TryGetProperty("days", out var d) && d.ValueKind == JsonValueKind.Number && d.TryGetInt32(out var value) ? value : null;
        return new ModelRetention(kind.GetString() ?? "", days);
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
public sealed record ConsoleUsageLimits(
    string State,
    ConsoleUsageLimits.CoverageInfo Coverage,
    IReadOnlyList<ConsoleUsageLimits.Bucket> Buckets,
    [property: JsonConverter(typeof(TolerantCreditsConverter))] ConsoleUsageLimits.CreditsInfo? Credits = null)
{
    /// <summary>The organization's credits this month, on plans that have them.</summary>
    public sealed record CreditsInfo(string Month, string ResetAt, double UsedByYou, double OrganizationUsed, double Allowance, double Left, int Percent)
    {
        /// <summary>From 80% of the month's credits the apps warn, as Guard does.</summary>
        public string? Warning => Percent >= 100
            ? $"Your organization has used this month's credits. They reset on {ResetDay(ResetAt)}."
            : Percent >= 80 ? $"Your organization has used {Percent}% of this month's credits." : null;

        public static string ResetDay(string iso) =>
            DateTimeOffset.TryParse(iso, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal, out var at)
                ? at.ToUniversalTime().ToString("MMMM d, yyyy", System.Globalization.CultureInfo.GetCultureInfo("en-US"))
                : iso.Length >= 10 ? iso[..10] : iso;
    }

    public sealed record Bucket(string Id, string Timeframe, string PolicyName, long AllowanceMicroUsd, long UsedMicroUsd, long RemainingMicroUsd, string ResetAt, bool HardLimit)
    {
        public double FractionUsed => AllowanceMicroUsd > 0 ? Math.Min(1, (double)UsedMicroUsd / AllowanceMicroUsd) : 0;
    }

    public sealed record CoverageInfo(bool? Complete, int UnpricedRequests);
}

/// <summary>Credits this app cannot read are left out rather than failing the whole usage view.</summary>
public sealed class TolerantCreditsConverter : JsonConverter<ConsoleUsageLimits.CreditsInfo?>
{
    public override ConsoleUsageLimits.CreditsInfo? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return null;
        string? Text(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
        double? Number(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number ? value.GetDouble() : null;
        if (Text("month") is not { } month || Text("resetAt") is not { } resetAt) return null;
        if (Number("usedByYou") is not { } mine || Number("organizationUsed") is not { } used || Number("allowance") is not { } allowance || Number("left") is not { } left || Number("percent") is not { } percent) return null;
        return new ConsoleUsageLimits.CreditsInfo(month, resetAt, mine, used, allowance, left, (int)Math.Round(percent));
    }

    public override void Write(Utf8JsonWriter writer, ConsoleUsageLimits.CreditsInfo? value, JsonSerializerOptions options) =>
        JsonSerializer.Serialize(writer, value, options);
}

/// <summary>
/// Seyali Guard's refusals for zero data retention, credits and rate limits carry a plain sentence for the member.
/// The engine sometimes reports them with the HTTP body around that sentence; this finds the sentence again.
/// </summary>
public static class GuardRefusal
{
    public static readonly IReadOnlySet<string> Codes = new HashSet<string>(StringComparer.Ordinal) { "zero_retention_required", "credits_exhausted", "rate_limited", "model_unavailable", "budget_exceeded", "model_not_allowed" };

    /// <summary>The plain sentence Guard sent, or the text unchanged when it is not a Guard refusal.</summary>
    public static string PlainMessage(string text)
    {
        var start = text.IndexOf('{');
        var end = text.LastIndexOf('}');
        if (start < 0 || end <= start) return text;
        try
        {
            using var document = JsonDocument.Parse(text[start..(end + 1)]);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return text;
            var error = root.TryGetProperty("error", out var inner) && inner.ValueKind == JsonValueKind.Object ? inner : root;
            if (!error.TryGetProperty("code", out var code) || code.ValueKind != JsonValueKind.String || !Codes.Contains(code.GetString() ?? "")) return text;
            return error.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.String && message.GetString() is { Length: > 0 } plain ? plain : text;
        }
        catch (JsonException)
        {
            return text;
        }
    }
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
