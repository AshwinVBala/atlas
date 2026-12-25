using System.Text.Json;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

public sealed class RetentionAndCreditsTests
{
    [Fact]
    public void ReadsEachModelsRetentionAndShowsItUnderTheModel()
    {
        const string json = """
        {"llmProviders":[{"id":"lpr_seyali","name":"Acme","pinnedModelIds":[],"models":[
          {"id":"openai/gpt-5-mini","name":"openai/gpt-5-mini","retention":{"kind":"provider","days":30,"label":"Kept by the model provider for up to 30 days"}},
          {"id":"qwen3-coder-30b","name":"qwen3-coder-30b","retention":{"kind":"none","days":0}},
          {"id":"mystery","name":"mystery","retention":{"kind":"provider","days":null}},
          {"id":"older","name":"older"},
          {"id":"odd","name":"odd","retention":"forever"}
        ]}]}
        """;
        var providers = JsonSerializer.Deserialize<ConsoleProviderList>(json, Json.Options)!.LlmProviders;
        var options = ModelCatalog.Options(providers, [], null);
        Assert.Equal(["paraframes/openai/gpt-5-mini", "paraframes/qwen3-coder-30b", "paraframes/mystery", "paraframes/older", "paraframes/odd"], options.Select(option => option.Id));
        Assert.Equal(["Kept by the provider for up to 30 days", "Not kept", "Kept by the provider for an unknown time", null, null], options.Select(option => option.Retention?.Label));
        Assert.True(options[1].Retention?.KeepsNothing);
    }

    [Fact]
    public void ReadsTheOrganizationsCreditsAndWarnsFromEightyPercent()
    {
        const string json = """
        {"state":"unlimited","coverage":{"complete":true,"unpricedRequests":0},"buckets":[],
         "credits":{"month":"2026-12","resetAt":"2027-01-01T00:00:00.000Z","usedByYou":12.5,"organizationUsed":850,"allowance":1000,"left":150,"percent":85}}
        """;
        var limits = JsonSerializer.Deserialize<ConsoleUsageLimits>(json, Json.Options)!;
        Assert.Equal(12.5, limits.Credits?.UsedByYou);
        Assert.Equal("Your organization has used 85% of this month's credits.", limits.Credits?.Warning);
        Assert.Equal("Your organization has used this month's credits. They reset on January 1, 2027.", (limits.Credits! with { Percent = 100 }).Warning);
        Assert.Null((limits.Credits! with { Percent = 40 }).Warning);

        var older = JsonSerializer.Deserialize<ConsoleUsageLimits>("""{"state":"unlimited","coverage":{"unpricedRequests":0},"buckets":[],"credits":{"month":3}}""", Json.Options)!;
        Assert.Null(older.Credits);
        var none = JsonSerializer.Deserialize<ConsoleUsageLimits>("""{"state":"unlimited","coverage":{"unpricedRequests":0},"buckets":[]}""", Json.Options)!;
        Assert.Null(none.Credits);
    }

    [Fact]
    public void ShowsGuardsPlainRefusalInsteadOfTheHttpBody()
    {
        const string zdr = """Forbidden: {"error":{"message":"gpt-5 isn't available with zero data retention, because the model provider keeps requests. Ask your administrator.","type":"seyali_guard","code":"zero_retention_required"}}""";
        Assert.Equal("gpt-5 isn't available with zero data retention, because the model provider keeps requests. Ask your administrator.", GuardRefusal.PlainMessage(zdr));
        const string credits = """{"error":{"message":"Your organization has used this month's credits. They reset on January 1, 2027.","type":"seyali_guard","code":"credits_exhausted"}}""";
        Assert.Equal("Your organization has used this month's credits. They reset on January 1, 2027.", GuardRefusal.PlainMessage(credits));
        Assert.Equal("The model timed out", GuardRefusal.PlainMessage("The model timed out"));
        const string other = """{"error":{"message":"raw","code":"something_else"}}""";
        Assert.Equal(other, GuardRefusal.PlainMessage(other));
        Assert.Equal("{not json}", GuardRefusal.PlainMessage("{not json}"));
    }
}
