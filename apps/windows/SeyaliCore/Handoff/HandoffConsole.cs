using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Handoff;

/// <summary>Where the runner token comes from. <see cref="RunnerService"/> is the app's; tests pass a fixed token.</summary>
public interface IHandoffTokenSource
{
    Task<string> RunnerTokenAsync();
    /// <summary>The console answered 401 to this token: the next call mints a new one.</summary>
    void TokenRejected(string token);
}

/// <summary>The runner service as cloud handoff's token source.</summary>
public sealed class RunnerServiceTokens(RunnerService service) : IHandoffTokenSource
{
    public Task<string> RunnerTokenAsync() => service.RunnerTokenAsync();
    public void TokenRejected(string token) => service.TokenRejected(token);
}

/// <summary>A token that never changes, for tests and scripts.</summary>
public sealed class HandoffFixedToken(string token) : IHandoffTokenSource
{
    public Task<string> RunnerTokenAsync() => Task.FromResult(token);
    public void TokenRejected(string rejected) { }
}

public enum HandoffFailureKind
{
    /// <summary>A file, the folder or the session is over the console's limits.</summary>
    TooLarge,
    /// <summary>A path the console or the cloud named is not a safe path inside the folder.</summary>
    UnsafePath,
    /// <summary>Downloaded or read content did not match its hash.</summary>
    Corrupt,
    /// <summary>The folder changed while it was being saved; the next step saves again.</summary>
    Changed,
    Engine,
    Io,
}

/// <summary>A handoff step that failed on this PC, with a sentence for the person.</summary>
public sealed class HandoffFailure(HandoffFailureKind kind, string message) : Exception(message)
{
    public HandoffFailureKind Kind { get; } = kind;

    public static HandoffFailure TooLarge(string message) => new(HandoffFailureKind.TooLarge, message);
    public static HandoffFailure UnsafePath(string message) => new(HandoffFailureKind.UnsafePath, message);
    public static HandoffFailure Corrupt(string message) => new(HandoffFailureKind.Corrupt, message);
    public static HandoffFailure Changed(string message) => new(HandoffFailureKind.Changed, message);
    public static HandoffFailure Engine(string message) => new(HandoffFailureKind.Engine, message);
    public static HandoffFailure Io(string message) => new(HandoffFailureKind.Io, message);
}

/// <summary>
/// The console's cloud handoff routes under <c>&lt;console&gt;/api/den/v1/handoff</c>, with the runner token. The same rules
/// as <see cref="RunnerConsole"/>: https only (plain http to this PC itself), no redirects, no cookies. Error answers throw
/// <see cref="RunnerHttpException"/> with the console's code, message and whole body in <c>Details</c>.
/// </summary>
public sealed class HandoffConsole
{
    /// <summary>Blobs larger than this upload from the file instead of from memory.</summary>
    internal const long StreamThreshold = 16 * 1024 * 1024;

    private readonly RunnerConsole runner;
    private readonly IHttpTransport transport;
    private readonly IHandoffTokenSource tokens;

    public HandoffConsole(Uri console, IHandoffTokenSource tokens, IHttpTransport? transport = null, string userAgent = "SeyaliAgent-windows")
    {
        this.transport = transport ?? DefaultTransport();
        runner = new RunnerConsole(console, this.transport, userAgent);
        this.tokens = tokens;
    }

    /// <summary>No cookies, no redirects, no overall timeout (each call sets its own), and waiting out a restarting console for calls that repeat safely.</summary>
    public static IHttpTransport DefaultTransport() =>
        new ConsoleRetryingTransport(new HttpClientTransport(new HttpClient(RunnerConsole.NoRedirects()) { Timeout = Timeout.InfiniteTimeSpan }));

    public Uri Console => runner.Console;

    // Settings and status

    public async Task<HandoffSettings> SettingsAsync(CancellationToken cancellationToken = default) =>
        HandoffSettings.FromJson(await JsonCallAsync("GET", "/v1/handoff/settings", null, cancellationToken).ConfigureAwait(false));

    public async Task<HandoffSettings> SetEnabledAsync(bool enabled, CancellationToken cancellationToken = default) =>
        HandoffSettings.FromJson(await JsonCallAsync("PUT", "/v1/handoff/settings", new JsonObject { ["enabled"] = enabled }, cancellationToken).ConfigureAwait(false));

    /// <summary>A status report, also the heartbeat while a session works. Null when handoff is off or the console does not track the session.</summary>
    public async Task<HandoffRecord?> ReportAsync(HandoffStatusReport status, CancellationToken cancellationToken = default) =>
        HandoffRecord.FromJson((await JsonCallAsync("PUT", "/v1/handoff/status", status.ToJson(), cancellationToken).ConfigureAwait(false)).Get("handoff"));

    public async Task<ValueList<HandoffRecord>> SessionsAsync(CancellationToken cancellationToken = default) =>
        HandoffRecord.ListFromJson(await JsonCallAsync("GET", "/v1/handoff/sessions", null, cancellationToken).ConfigureAwait(false));

    /// <summary>The PC quits: move these sessions at once.</summary>
    public async Task<HandoffLeaveAnswer> LeaveAsync(HandoffLeaveRequest request, CancellationToken cancellationToken = default) =>
        HandoffLeaveAnswer.FromJson(await JsonCallAsync("POST", "/v1/handoff/leave", request.ToJson(), cancellationToken).ConfigureAwait(false));

    // Checkpoints

    public async Task<HandoffBeginAnswer> BeginAsync(HandoffBeginRequest request, CancellationToken cancellationToken = default) =>
        HandoffBeginAnswer.FromJson(await JsonCallAsync("POST", "/v1/handoff/checkpoints", request.ToJson(), cancellationToken).ConfigureAwait(false));

    /// <summary>Uploads one blob from memory.</summary>
    public async Task<HandoffUploadAnswer> UploadAsync(string sha256, byte[] data, CancellationToken cancellationToken = default) =>
        HandoffUploadAnswer.FromJson(WireJson.Parse(await AuthorizedAsync(token => runner.MakeRequest("PUT", $"/v1/handoff/blobs/{RunnerConsole.Escape(sha256)}", token, data,
            contentType: "application/octet-stream"), null, TimeSpan.FromMinutes(10), cancellationToken).ConfigureAwait(false), nameof(HandoffUploadAnswer)));

    /// <summary>Uploads one blob from a file, streaming it when it is large.</summary>
    public async Task<HandoffUploadAnswer> UploadAsync(string sha256, string file, long size, CancellationToken cancellationToken = default)
    {
        if (size <= StreamThreshold || transport is not IFileUploadTransport)
            return await UploadAsync(sha256, await File.ReadAllBytesAsync(file, cancellationToken).ConfigureAwait(false), cancellationToken).ConfigureAwait(false);
        return HandoffUploadAnswer.FromJson(WireJson.Parse(await AuthorizedAsync(token => runner.MakeRequest("PUT", $"/v1/handoff/blobs/{RunnerConsole.Escape(sha256)}", token, [],
            contentType: "application/octet-stream"), file, TimeSpan.FromMinutes(10), cancellationToken).ConfigureAwait(false), nameof(HandoffUploadAnswer)));
    }

    public async Task<HandoffCommitAnswer> CommitAsync(string checkpointId, CancellationToken cancellationToken = default) =>
        HandoffCommitAnswer.FromJson(await JsonCallAsync("POST", $"/v1/handoff/checkpoints/{RunnerConsole.Escape(checkpointId)}/commit", new JsonObject(), cancellationToken).ConfigureAwait(false));

    // Coming back

    /// <summary>This PC's sessions in the cloud. Also tells the console the PC is back, which starts bringing them back.</summary>
    public async Task<ValueList<HandoffRecord>> ReturnsAsync(int waitMs = 0, CancellationToken cancellationToken = default)
    {
        var wait = Math.Clamp(waitMs, 0, 20_000);
        var body = await AuthorizedAsync(token => WithQuery(runner.MakeRequest("GET", "/v1/handoff/returns", token, null), "waitMs", wait.ToString()), null,
            TimeSpan.FromSeconds(30 + wait / 1000.0), cancellationToken).ConfigureAwait(false);
        return HandoffRecord.ListFromJson(WireJson.Parse(body, "HandoffReturns"));
    }

    public async Task<HandoffReturnPackage> ReturnPackageAsync(string handoffId, CancellationToken cancellationToken = default) =>
        HandoffReturnPackage.FromJson(await JsonCallAsync("GET", $"/v1/handoff/sessions/{RunnerConsole.Escape(handoffId)}/return", null, cancellationToken).ConfigureAwait(false));

    /// <summary>Downloads a blob of a return package and checks its hash.</summary>
    public async Task<byte[]> DownloadAsync(string sha256, CancellationToken cancellationToken = default)
    {
        var data = await AuthorizedAsync(token => runner.MakeRequest("GET", $"/v1/handoff/blobs/{RunnerConsole.Escape(sha256)}", token, null, accept: "application/octet-stream"),
            null, TimeSpan.FromMinutes(10), cancellationToken).ConfigureAwait(false);
        if (Convert.ToHexStringLower(SHA256.HashData(data)) != sha256) throw HandoffFailure.Corrupt("A file from the cloud did not match its checksum. Try again.");
        return data;
    }

    public async Task<HandoffRecord?> AcknowledgeAsync(string handoffId, int conflicts, CancellationToken cancellationToken = default) =>
        HandoffRecord.FromJson((await JsonCallAsync("POST", $"/v1/handoff/sessions/{RunnerConsole.Escape(handoffId)}/ack",
            new JsonObject { ["applied"] = true, ["conflicts"] = conflicts }, cancellationToken).ConfigureAwait(false)).Get("handoff"));

    /// <summary>Deletes a handoff's checkpoints, cloud copy and return package. False when nothing was active.</summary>
    public async Task<bool> DiscardAsync(string handoffId, CancellationToken cancellationToken = default) =>
        (await JsonCallAsync("POST", "/v1/handoff/discard", new JsonObject { ["handoffId"] = handoffId }, cancellationToken).ConfigureAwait(false)).Get("discarded").AsBool() ?? false;

    public async Task<bool> DiscardAsync(string workspaceId, string sessionId, CancellationToken cancellationToken = default) =>
        (await JsonCallAsync("POST", "/v1/handoff/discard", new JsonObject { ["workspaceId"] = workspaceId, ["sessionId"] = sessionId }, cancellationToken).ConfigureAwait(false))
            .Get("discarded").AsBool() ?? false;

    // Requests

    private static HttpRequest WithQuery(HttpRequest request, string name, string value) =>
        request with { Url = new Uri($"{request.Url.GetLeftPart(UriPartial.Path)}?{RequestBuilder.EncodeQuery(name)}={RequestBuilder.EncodeQuery(value)}") };

    private async Task<JsonNode> JsonCallAsync(string method, string path, JsonNode? body, CancellationToken cancellationToken)
    {
        var bytes = body is null ? null : WireJson.Bytes(body);
        var data = await AuthorizedAsync(token => runner.MakeRequest(method, path, token, bytes), null, TimeSpan.FromSeconds(30), cancellationToken).ConfigureAwait(false);
        return WireJson.Parse(data, path);
    }

    /// <summary>Sends with the current runner token, and once more with a new one when the console answers 401.</summary>
    private async Task<byte[]> AuthorizedAsync(Func<string, HttpRequest> build, string? file, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var token = await tokens.RunnerTokenAsync().ConfigureAwait(false);
        try
        {
            return await SendAsync(build(token), file, timeout, cancellationToken).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status == 401)
        {
            tokens.TokenRejected(token);
            return await SendAsync(build(await tokens.RunnerTokenAsync().ConfigureAwait(false)), file, timeout, cancellationToken).ConfigureAwait(false);
        }
    }

    private async Task<byte[]> SendAsync(HttpRequest request, string? file, TimeSpan timeout, CancellationToken cancellationToken)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        HttpReply reply;
        try
        {
            reply = file is not null && transport is IFileUploadTransport uploads
                ? await uploads.SendFileAsync(request, file, deadline.Token).ConfigureAwait(false)
                : await transport.SendAsync(request, deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new RunnerHttpException((int)HttpStatusCode.GatewayTimeout, "timeout", "The console took too long to answer.");
        }
        if (!reply.IsSuccess) throw RunnerHttpException.From(reply.Status, reply.Body);
        return reply.Body;
    }
}
