using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Artifacts;
using SeyaliCore.Http;

namespace SeyaliCore.Console;

/// <summary>The Seyali Admin Console's Den-compatible API (<c>&lt;console&gt;/api/den/v1/*</c>), authenticated with the member's personal key.</summary>
public sealed class ConsoleClient
{
    public Uri Console { get; }
    public string? Token { get; }
    private readonly IHttpTransport transport;
    private readonly string userAgent;

    public ConsoleClient(Uri console, string? token, IHttpTransport? transport = null, string userAgent = "SeyaliAgent-windows")
    {
        Console = console;
        Token = token;
        this.transport = transport ?? new ConsoleRetryingTransport(HttpClientTransport.Console());
        this.userAgent = userAgent;
    }

    public ConsoleClient WithToken(string? token) => new(Console, token, transport, userAgent);

    public IHttpTransport Transport => transport;

    /// <summary><c>&lt;console&gt;/v1</c>: Seyali Guard's OpenAI-compatible endpoint, which the engine uses as its model provider.</summary>
    public Uri GuardBaseUrl => new(ConsoleAddress.Origin(Console) + "/v1");

    public Task<DesktopHandoffExchange> ExchangeAsync(string grant, CancellationToken cancellationToken = default) =>
        transport.JsonAsync<DesktopHandoffExchange>(Request("POST", "/api/den/v1/auth/desktop-handoff/exchange", body: new JsonObject { ["grant"] = grant }, authenticated: false), cancellationToken);

    /// <summary>Revokes this app's key. The console answers <c>{success: true}</c>.</summary>
    public Task SignOutAsync(CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("POST", "/api/den/api/auth/sign-out", body: new JsonObject()), cancellationToken);

    public Task<ConsoleMe> MeAsync(CancellationToken cancellationToken = default) => transport.JsonAsync<ConsoleMe>(Request("GET", "/api/den/v1/me"), cancellationToken);

    public Task<ConsoleOrgs> OrgsAsync(CancellationToken cancellationToken = default) => transport.JsonAsync<ConsoleOrgs>(Request("GET", "/api/den/v1/me/orgs"), cancellationToken);

    public Task<ConsoleDesktopConfig> DesktopConfigAsync(CancellationToken cancellationToken = default) =>
        transport.JsonAsync<ConsoleDesktopConfig>(Request("GET", "/api/den/v1/me/desktop-config"), cancellationToken);

    public async Task<IReadOnlyList<ConsoleProvider>> ProvidersAsync(CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<ConsoleProviderList>(Request("GET", "/api/den/v1/llm-providers"), cancellationToken).ConfigureAwait(false)).LlmProviders;

    public Task<ConsoleUsage> UsageAsync(int days = 30, CancellationToken cancellationToken = default) =>
        transport.JsonAsync<ConsoleUsage>(Request("GET", "/api/den/v1/gateway/usage/me", new() { ["days"] = days.ToString() }), cancellationToken);

    public Task<ConsoleUsageLimits> UsageLimitsAsync(CancellationToken cancellationToken = default) =>
        transport.JsonAsync<ConsoleUsageLimits>(Request("GET", "/api/den/v1/gateway/usage-limits/me"), cancellationToken);

    public async Task<IReadOnlyList<ConsoleArtifact>> ArtifactsAsync(CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<ConsoleArtifactList>(Request("GET", "/api/den/v1/mcp-apps"), cancellationToken).ConfigureAwait(false)).Apps;

    /// <summary>The MCP server of one artifact, <c>&lt;console&gt;/mcp/agent/connections/&lt;id&gt;</c>.</summary>
    public McpClient ArtifactServer(string connectionId) =>
        new(new Uri($"{ConsoleAddress.Origin(Console)}/mcp/agent/connections/{RequestBuilder.Segment(connectionId)}"), Token ?? "", transport);

    public async Task<List<AutomationDetail>> AutomationsAsync(CancellationToken cancellationToken = default)
    {
        var items = new List<AutomationDetail>();
        string? cursor = null;
        do
        {
            var query = new Dictionary<string, string> { ["limit"] = "100" };
            if (cursor is not null) query["cursor"] = cursor;
            var page = await transport.JsonAsync<AutomationList>(Request("GET", "/api/den/v1/automations", query), cancellationToken).ConfigureAwait(false);
            items.AddRange(page.Items);
            cursor = page.NextCursor;
        } while (cursor is not null && items.Count < 1_000);
        return items;
    }

    public Task<AutomationDetail> CreateCloudAutomationAsync(NewCloudAutomation automation, CancellationToken cancellationToken = default) =>
        transport.JsonAsync<AutomationDetail>(Request("POST", "/api/den/v1/cloud-automations", body: automation.ToJson()), cancellationToken);

    public Task<AutomationDetail> SetActiveAsync(string automationId, bool active, CancellationToken cancellationToken = default) =>
        transport.JsonAsync<AutomationDetail>(Request("POST", $"/api/den/v1/automations/{RequestBuilder.Segment(automationId)}/{(active ? "activate" : "deactivate")}", body: new JsonObject()), cancellationToken);

    /// <summary>Archives the Automation. It stops running and leaves the list.</summary>
    public Task ArchiveAsync(string automationId, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("DELETE", $"/api/den/v1/automations/{RequestBuilder.Segment(automationId)}"), cancellationToken);

    public async Task<AutomationRun> RunNowAsync(string automationId, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<AutomationRunEnvelope>(Request("POST", $"/api/den/v1/automations/{RequestBuilder.Segment(automationId)}/run", body: new JsonObject { ["executionTarget"] = "cloud" }), cancellationToken).ConfigureAwait(false)).Run;

    public async Task<IReadOnlyList<AutomationRun>> RunsAsync(string automationId, int limit = 50, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<AutomationRunList>(Request("GET", $"/api/den/v1/automations/{RequestBuilder.Segment(automationId)}/runs", new() { ["limit"] = limit.ToString() }), cancellationToken).ConfigureAwait(false)).Items;

    public Task<AutomationRunReceipt> ReceiptAsync(string runId, CancellationToken cancellationToken = default) =>
        transport.JsonAsync<AutomationRunReceipt>(Request("GET", $"/api/den/v1/automation-runs/{RequestBuilder.Segment(runId)}"), cancellationToken);

    public async Task<AutomationRun> CancelAsync(string runId, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<AutomationRunEnvelope>(Request("POST", $"/api/den/v1/automation-runs/{RequestBuilder.Segment(runId)}/cancel", body: new JsonObject()), cancellationToken).ConfigureAwait(false)).Run;

    internal HttpRequest Request(string method, string path, Dictionary<string, string>? query = null, JsonNode? body = null, bool authenticated = true)
    {
        var headers = new Dictionary<string, string> { ["Accept"] = "application/json", ["User-Agent"] = userAgent };
        byte[]? bytes = null;
        if (body is not null)
        {
            bytes = Encoding.UTF8.GetBytes(body.ToJsonString(Json.Options));
            headers["Content-Type"] = "application/json";
        }
        if (authenticated)
        {
            if (string.IsNullOrEmpty(Token)) throw SeyaliException.SignedOut();
            headers["Authorization"] = $"Bearer {Token}";
        }
        return new HttpRequest(method, RequestBuilder.Url(Console, path, query), headers, bytes);
    }
}
