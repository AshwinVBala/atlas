using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

/// <summary>The engine's v2 HTTP API (<c>seyali serve</c>), with HTTP Basic auth as user <c>opencode</c> and the launch password.</summary>
public sealed partial class EngineClient
{
    public const string Username = "opencode";

    public Uri BaseUrl { get; }
    private readonly string password;
    private readonly IHttpTransport transport;

    public EngineClient(Uri baseUrl, string password, IHttpTransport? transport = null)
    {
        BaseUrl = baseUrl;
        this.password = password;
        this.transport = transport ?? HttpClientTransport.Loopback();
    }

    public string Authorization => "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"{Username}:{password}"));

    public Task<EngineInfo> InfoAsync(CancellationToken cancellationToken = default) =>
        transport.JsonAsync<EngineInfo>(Request("GET", "/api/info"), cancellationToken);

    /// <summary>Top-level sessions in <paramref name="directory"/>, newest first.</summary>
    public async Task<List<EngineSession>> SessionsAsync(string directory, int limit = 100, CancellationToken cancellationToken = default)
    {
        var query = new Dictionary<string, string>
        {
            ["directory"] = directory, ["order"] = "desc", ["limit"] = limit.ToString(), ["archived"] = "false", ["parentID"] = "null",
        };
        var page = await transport.JsonAsync<Page<EngineSession>>(Request("GET", "/api/session", query), cancellationToken).ConfigureAwait(false);
        return page.Data.Where(session => session.ParentID is null).ToList();
    }

    public async Task<EngineSession> SessionAsync(string id, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<Envelope<EngineSession>>(Request("GET", $"/api/session/{RequestBuilder.Segment(id)}"), cancellationToken).ConfigureAwait(false)).Data;

    public async Task<EngineSession> CreateSessionAsync(string directory, string? title = null, EngineModelRef? model = null, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject();
        if (title is not null) body["title"] = title;
        if (model is not null) body["model"] = ModelJson(model);
        body["location"] = new JsonObject { ["directory"] = directory };
        return (await transport.JsonAsync<Envelope<EngineSession>>(Request("POST", "/api/session", body: body), cancellationToken).ConfigureAwait(false)).Data;
    }

    public Task RenameAsync(string sessionID, string title, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("PATCH", $"/api/session/{RequestBuilder.Segment(sessionID)}", body: new JsonObject { ["title"] = title }), cancellationToken);

    public Task DeleteAsync(string sessionID, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("DELETE", $"/api/session/{RequestBuilder.Segment(sessionID)}"), cancellationToken);

    /// <summary>The newest <paramref name="limit"/> messages (at most 200), oldest first.</summary>
    public async Task<List<EngineMessage>> MessagesAsync(string sessionID, int limit = 200, CancellationToken cancellationToken = default)
    {
        var query = new Dictionary<string, string> { ["order"] = "desc", ["limit"] = Math.Clamp(limit, 1, 200).ToString() };
        var page = await transport.JsonNodeAsync(Request("GET", $"/api/session/{RequestBuilder.Segment(sessionID)}/message", query), cancellationToken).ConfigureAwait(false);
        var messages = EngineMessage.ListFromJson(page.Get("data"));
        messages.Reverse();
        return messages;
    }

    /// <summary>Queues a user message and starts the agent. Returns once it is queued; progress arrives on the event stream.</summary>
    public Task PromptAsync(string sessionID, string text, IReadOnlyList<EnginePromptFile>? files = null, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject { ["text"] = text };
        if (files is { Count: > 0 })
            body["files"] = new JsonArray(files.Select(file => (JsonNode)new JsonObject { ["uri"] = file.Uri, ["name"] = file.Name }).ToArray());
        return transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/prompt", body: body), cancellationToken);
    }

    /// <summary>Changes the model from the session's next model call on.</summary>
    public Task SwitchModelAsync(string sessionID, EngineModelRef model, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/model", body: new JsonObject { ["model"] = ModelJson(model) }), cancellationToken);

    /// <summary>Stops the running agent. Returns false when nothing was running.</summary>
    public async Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        var answer = await transport.JsonNodeAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/interrupt", body: new JsonObject()), cancellationToken).ConfigureAwait(false);
        return answer.Get("interrupted").AsBool() ?? false;
    }

    public async Task<List<PermissionRequest>> PermissionsAsync(string sessionID, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<Envelope<List<PermissionRequest>>>(Request("GET", $"/api/session/{RequestBuilder.Segment(sessionID)}/permission"), cancellationToken).ConfigureAwait(false)).Data;

    public Task ReplyAsync(string sessionID, string requestID, PermissionDecision decision, string? message = null, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject { ["decision"] = decision switch { PermissionDecision.Once => "once", PermissionDecision.Always => "always", _ => "reject" } };
        if (message is not null) body["message"] = message;
        return transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/permission/{RequestBuilder.Segment(requestID)}/reply", body: body), cancellationToken);
    }

    /// <summary>
    /// Chat models the engine can run in <paramref name="directory"/>. The engine lists them shortly after it starts, so
    /// an empty answer right after launch is normal; listen for <c>model.updated</c>.
    /// </summary>
    public async Task<List<EngineModel>> ModelsAsync(string directory, CancellationToken cancellationToken = default) =>
        (await transport.JsonAsync<Envelope<List<EngineModel>>>(Request("GET", "/api/model", new Dictionary<string, string> { ["location[directory]"] = directory }), cancellationToken).ConfigureAwait(false)).Data;

    /// <summary>Names of the commands the engine offers in <paramref name="directory"/>, including ones imported from other agents.</summary>
    public async Task<List<string>> CommandsAsync(string directory, CancellationToken cancellationToken = default)
    {
        var answer = await transport.JsonNodeAsync(Request("GET", "/api/command", new Dictionary<string, string> { ["location[directory]"] = directory }), cancellationToken).ConfigureAwait(false);
        return (answer.Get("data").AsArrayOrNull() ?? []).Select(item => item.Str("name")).OfType<string>().ToList();
    }

    /// <summary>Runs a command in the session. Like <see cref="PromptAsync"/>, it returns once the command's message is queued.</summary>
    public Task RunCommandAsync(string sessionID, string name, string arguments, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/command", body: new JsonObject { ["name"] = name, ["text"] = arguments }), cancellationToken);

    /// <summary><c>GET /api/event</c> for <see cref="SseConnection"/>.</summary>
    public HttpRequest EventsRequest() => new("GET", RequestBuilder.Url(BaseUrl, "/api/event"),
        new Dictionary<string, string> { ["Accept"] = "text/event-stream", ["Authorization"] = Authorization }, null);

    /// <summary>The engine's events until the stream ends or <paramref name="cancellationToken"/> fires.</summary>
    public async IAsyncEnumerable<EngineEvent> EventsAsync(HttpClient streamingClient, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        await foreach (var message in SseConnection.Messages(streamingClient, EventsRequest(), cancellationToken).ConfigureAwait(false))
            if (EngineEvent.Decode(message.Data) is { } e) yield return e;
    }

    internal HttpRequest Request(string method, string path, IReadOnlyDictionary<string, string>? query = null, JsonNode? body = null)
    {
        var headers = new Dictionary<string, string> { ["Authorization"] = Authorization, ["Accept"] = "application/json" };
        byte[]? bytes = null;
        if (body is not null)
        {
            bytes = Encoding.UTF8.GetBytes(body.ToJsonString(Json.Options));
            headers["Content-Type"] = "application/json";
        }
        return new HttpRequest(method, RequestBuilder.Url(BaseUrl, path, query), headers, bytes);
    }

    private static JsonObject ModelJson(EngineModelRef model)
    {
        var json = new JsonObject { ["id"] = model.Id, ["providerID"] = model.ProviderID };
        if (model.Variant is not null) json["variant"] = model.Variant;
        return json;
    }

    private sealed record Page<T>(List<T> Data);
    private sealed record Envelope<T>(T Data);
}
