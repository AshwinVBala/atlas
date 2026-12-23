using System.Net;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

/// <summary>An error answer from the console's runner routes, with its stable code.</summary>
public sealed class RunnerHttpException : Exception, ITransientAware
{
    public int Status { get; }
    public string? Code { get; }
    public string ConsoleMessage { get; }
    /// <summary>Sent with <c>command_session_stale</c>.</summary>
    public long? LastObservedAt { get; }
    /// <summary>The whole error body, for routes that send more fields (cloud handoff's <c>missing</c>, <c>checkpointId</c>, <c>files</c>).</summary>
    public JsonNode? Details { get; }

    public RunnerHttpException(int status, string? code, string message, long? lastObservedAt = null, JsonNode? details = null)
        : base(Describe(status, message))
    {
        Status = status;
        Code = code;
        ConsoleMessage = message;
        LastObservedAt = lastObservedAt;
        Details = details;
    }

    private static string Describe(int status, string message)
    {
        if (message.Length == 0 && ConsoleTransient.IsTransient(status)) return ConsoleTransient.Reconnecting;
        return message.Length == 0 ? $"The console answered with status {status}." : message;
    }

    /// <summary>The console is restarting or its proxy cannot reach it: try again shortly.</summary>
    public bool IsTransient => ConsoleTransient.IsTransient(Status);

    public static RunnerHttpException From(int status, byte[] body)
    {
        var value = Json.Parse(body);
        return new RunnerHttpException(status, value.Str("error"), value.Str("message") ?? "", value.Get("lastObservedAt").AsDouble() is { } observed ? (long)observed : null, value);
    }
}

/// <summary>
/// The console's runner routes under <c>&lt;console&gt;/api/den</c>. Plain HTTP only to this PC itself, and redirects are
/// never followed, so the runner token only ever goes to the console the person signed in to.
/// </summary>
public sealed class RunnerConsole
{
    public Uri Console { get; }
    private readonly IHttpTransport transport;
    private readonly string userAgent;

    public RunnerConsole(Uri console, IHttpTransport? transport = null, string userAgent = "SeyaliAgent-windows")
    {
        Console = Checked(console);
        this.transport = transport ?? DefaultTransport();
        this.userAgent = userAgent;
    }

    /// <summary>HTTPS, or plain HTTP to this computer, and no user name or password in the address.</summary>
    public static Uri Checked(Uri console)
    {
        if (!console.IsAbsoluteUri || string.IsNullOrEmpty(console.Host) || !string.IsNullOrEmpty(console.UserInfo))
            throw SeyaliException.InvalidConsoleAddress(console.ToString());
        var scheme = console.Scheme.ToLowerInvariant();
        var host = console.Host.ToLowerInvariant();
        var loopback = host is "127.0.0.1" or "localhost" or "::1" or "[::1]";
        if (scheme != "https" && !(scheme == "http" && loopback))
            throw SeyaliException.InvalidConsoleAddress($"The console must use https: {console}");
        return console;
    }

    /// <summary>A client that sends no cookies and refuses redirects.</summary>
    public static IHttpTransport DefaultTransport() => new HttpClientTransport(new HttpClient(NoRedirects()) { Timeout = TimeSpan.FromSeconds(30) });

    public static SocketsHttpHandler NoRedirects() => new()
    {
        UseCookies = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.All,
    };

    // Routes

    public async Task<RunnerTokenGrant> MintAsync(string personalKey, RunnerRegistration registration, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("POST", "/v1/session-runners/token", personalKey, registration.ToJson(), cancellationToken).ConfigureAwait(false), RunnerTokenGrant.FromJson);

    public async Task<RunnerWork> WorkAsync(string token, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("GET", "/v1/automation-runner/work", token, null, cancellationToken).ConfigureAwait(false), RunnerWork.FromJson);

    public async Task<RunnerCommand> ClaimCommandAsync(string token, string commandId, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("POST", $"/v1/remote-session-commands/{Escape(commandId)}/claim", token, new JsonObject(), cancellationToken).ConfigureAwait(false),
            node => RunnerCommand.FromJson(WireJson.Required(node, "assignment", "RunnerCommandClaim")));

    public Task CompleteCommandAsync(string token, string commandId, RunnerCompletion body, CancellationToken cancellationToken = default) =>
        SendAsync("POST", $"/v1/remote-session-commands/{Escape(commandId)}/complete", token, body.ToJson(), cancellationToken);

    public Task ReportAsync(string token, string commandId, RunnerProgressReport body, CancellationToken cancellationToken = default) =>
        SendAsync("POST", $"/v1/remote-session-commands/{Escape(commandId)}/session", token, body.ToJson(), cancellationToken);

    public async Task<ValueList<RunnerWorkItem>> PendingRequestsAsync(string token, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("GET", "/v1/remote-session-requests/pending", token, null, cancellationToken).ConfigureAwait(false),
            node => WireJson.Items(node, "items").Select(RunnerWorkItem.FromJson).OfType<RunnerWorkItem>().ToValueList());

    public async Task<RunnerRequest> ClaimRequestAsync(string token, string requestId, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("POST", $"/v1/remote-session-requests/{Escape(requestId)}/claim", token, new JsonObject(), cancellationToken).ConfigureAwait(false),
            node => RunnerRequest.FromJson(WireJson.Required(node, "assignment", "RunnerRequestClaim")));

    public Task CompleteRequestAsync(string token, string requestId, RunnerRequestCompletion body, CancellationToken cancellationToken = default) =>
        SendAsync("POST", $"/v1/remote-session-requests/{Escape(requestId)}/complete", token, body.ToJson(), cancellationToken);

    public Task PutInventoryAsync(string token, RunnerInventory inventory, CancellationToken cancellationToken = default) =>
        SendAsync("PUT", "/v1/automation-runner/inventory", token, inventory.ToJson(), cancellationToken);

    /// <summary>Returns the organization's policy the answer repeats.</summary>
    public async Task<RunnerAccessPolicy?> PutSessionsAsync(string token, RunnerSessionReport report, CancellationToken cancellationToken = default) =>
        WireJson.Decode(await SendAsync("PUT", "/v1/session-runners/sessions", token, report.ToJson(), cancellationToken).ConfigureAwait(false),
            node => RunnerAccessPolicy.FromJson(node.Get("sessionAccess")));

    /// <summary><c>GET /v1/automation-runners/events</c> with the header that asks for work announcements.</summary>
    public HttpRequest EventsRequest(string token, string path = "/v1/automation-runners/events")
    {
        var request = MakeRequest("GET", path.StartsWith('/') ? path : "/" + path, token, null);
        var headers = new Dictionary<string, string>(request.Headers) { ["Accept"] = "text/event-stream", ["x-openwork-remote-session-push"] = "1" };
        return request with { Headers = headers };
    }

    // Requests

    public static string Escape(string segment) => RequestBuilder.Segment(segment).Replace(".", "%2E", StringComparison.Ordinal);

    private async Task<byte[]> SendAsync(string method, string path, string token, JsonNode? body, CancellationToken cancellationToken)
    {
        var reply = await transport.SendAsync(MakeRequest(method, path, token, body is null ? null : WireJson.Bytes(body)), cancellationToken).ConfigureAwait(false);
        if (!reply.IsSuccess) throw RunnerHttpException.From(reply.Status, reply.Body);
        return reply.Body;
    }

    public HttpRequest MakeRequest(string method, string path, string token, byte[]? body, string accept = "application/json", string contentType = "application/json")
    {
        var prefix = Console.AbsolutePath.TrimEnd('/');
        var url = new Uri($"{ConsoleAddress.Origin(Console)}{prefix}/api/den{path}");
        var headers = new Dictionary<string, string>
        {
            ["Accept"] = accept,
            ["User-Agent"] = userAgent,
            ["Authorization"] = $"Bearer {token}",
        };
        if (body is not null) headers["Content-Type"] = contentType;
        return new HttpRequest(method, url, headers, body);
    }
}

// Work announcements

/// <summary>Opens the console's event stream. Tests use a fake.</summary>
public interface IRunnerEventSource
{
    IAsyncEnumerable<SseMessage> Messages(HttpRequest request, CancellationToken cancellationToken);
}

/// <summary>
/// The real stream. A stream silent for 70 seconds (the console sends a comment every 25) counts as dead and ends; a
/// non-2xx answer ends it with <see cref="RunnerHttpException"/>. Redirects are refused.
/// </summary>
public sealed class RunnerEventStream : IRunnerEventSource
{
    public static readonly TimeSpan IdleTimeout = TimeSpan.FromSeconds(70);
    private readonly HttpClient client = new(RunnerConsole.NoRedirects()) { Timeout = Timeout.InfiniteTimeSpan };

    public async IAsyncEnumerable<SseMessage> Messages(HttpRequest request, [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        idle.CancelAfter(IdleTimeout);
        using var message = HttpClientTransport.ToMessage(request);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, idle.Token).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        if (status is < 200 or >= 300)
        {
            var body = await response.Content.ReadAsByteArrayAsync(idle.Token).ConfigureAwait(false);
            var parsed = RunnerHttpException.From(status, body.Length > 16_384 ? body[..16_384] : body);
            throw new RunnerHttpException(status, parsed.Code, ConsoleTransient.IsTransient(status) ? "" : $"The event stream answered with status {status}.");
        }
        await using var stream = await response.Content.ReadAsStreamAsync(idle.Token).ConfigureAwait(false);
        var parser = new SseParser();
        var chunk = new byte[16 * 1024];
        while (true)
        {
            int read;
            try
            {
                read = await stream.ReadAsync(chunk, idle.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw new IOException("The event stream went silent.");
            }
            if (read == 0) break;
            idle.CancelAfter(IdleTimeout);
            foreach (var item in parser.Feed(chunk.AsSpan(0, read))) yield return item;
        }
        parser.Finish();
    }
}
