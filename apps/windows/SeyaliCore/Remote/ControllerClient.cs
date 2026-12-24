using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

/// <summary>An error answer of the phone API: <c>{error, message, retryable}</c>. The message is written for the person.</summary>
public sealed class ControllerError(int status, string code, string message, bool retryable = false) : Exception(message), ITransientAware
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public bool Retryable { get; } = retryable;

    /// <summary>The code of a 502, 503 or 504: the console is restarting, or its proxy cannot reach it yet.</summary>
    public const string ConsoleUnavailable = "console_unavailable";

    public bool IsTransient => Code == ConsoleUnavailable;

    public bool Same(ControllerError other) => Status == other.Status && Code == other.Code && Message == other.Message && Retryable == other.Retryable;

    /// <summary>A 401 ends the sign-in (<see cref="SeyaliException.SignedOut"/>); anything else becomes a <see cref="ControllerError"/>.</summary>
    public static Exception From(int status, byte[] body)
    {
        if (status == 401) return SeyaliException.SignedOut();
        if (ConsoleTransient.IsTransient(status)) return new ControllerError(status, ConsoleUnavailable, ConsoleTransient.Message, true);
        var value = Json.Parse(body);
        if (OrganizationUnavailable.Matches(status, value)) return new ControllerError(status, OrganizationUnavailable.Code, OrganizationUnavailable.Message);
        return new ControllerError(status, value.Str("error") ?? $"http_{status}", value.Str("message") ?? $"The console answered with status {status}.",
            value.Get("retryable").AsBool() ?? false);
    }
}

/// <summary>How the person answers a permission from the phone. There is no "always": a remote device never grants a standing permission, and the console refuses it.</summary>
public enum ControllerDecision
{
    Once,
    Reject,
}

/// <summary>An answer to what a session waits on.</summary>
public abstract record ControllerAnswer(string RequestId)
{
    public sealed record Permission(string RequestId, ControllerDecision Decision) : ControllerAnswer(RequestId);
    /// <summary>One list of chosen option labels (or free text) per question.</summary>
    public sealed record Question(string RequestId, ValueList<ValueList<string>> Answers) : ControllerAnswer(RequestId);
    public sealed record Dismiss(string RequestId) : ControllerAnswer(RequestId);
}

/// <summary>The session a request is about: by <c>sessionRef</c> (preferred) or by the command that holds it.</summary>
public abstract record ControllerTarget
{
    public sealed record SessionRef(string Value) : ControllerTarget;
    public sealed record Command(string CommandId) : ControllerTarget;
}

/// <summary>A new task for <c>POST /v1/remote-sessions/create</c>.</summary>
public sealed record ControllerNewTask(string ComputerId, string? WorkspaceId, string Prompt, string? Title = null, ControllerModelRef? Model = null);

/// <summary>A device registration for <c>POST /v1/push/devices</c>.</summary>
public sealed record ControllerDeviceRegistration(string Token, string Environment, string Name, bool Enabled);

/// <summary>A client for the console's phone API (remote sessions), signed in with the member's personal key. Ported from the Mac app's <c>ControllerClient.swift</c>.</summary>
public sealed class ControllerClient
{
    public const string DefaultUserAgent = "SeyaliAgent-ios";
    /// <summary>The longest the console holds an answer (<c>waitMs</c>).</summary>
    public const int MaxWaitMs = 20_000;
    /// <summary>The longest the phone waits for the computer to answer a read, a follow-up, a stop or an answer.</summary>
    public static readonly TimeSpan AnswerDeadline = TimeSpan.FromSeconds(25);

    public Uri Console { get; }
    public string Token { get; }
    /// <summary>How long a restarting console is waited for before its error is shown.</summary>
    public ConsoleRetry Retry { get; }
    private readonly IHttpTransport transport;
    private readonly string userAgent;
    /// <summary>Told true while requests wait for a restarting console and false once it answers or the wait ends.</summary>
    private readonly Func<bool, Task>? reconnecting;

    public ControllerClient(Uri console, string token, IHttpTransport? transport = null, string userAgent = DefaultUserAgent, ConsoleRetry? retry = null,
        Func<bool, Task>? reconnecting = null)
    {
        Console = console;
        Token = token;
        this.transport = transport ?? DefaultTransport();
        this.userAgent = userAgent;
        Retry = retry ?? ConsoleRetry.Standard;
        this.reconnecting = reconnecting;
    }

    /// <summary>What the phone says when the computer did not answer in time.</summary>
    public static string NoAnswer(string? computer)
    {
        var name = computer?.Trim() ?? "";
        return $"{(name.Length == 0 ? "The computer" : name)} didn't answer. Is Seyali Agent open on it?";
    }

    /// <summary>HTTPS without cookies or redirects: the console never redirects an API call, so a redirect is refused.</summary>
    public static IHttpTransport DefaultTransport() => new HttpClientTransport(new HttpClient(RunnerConsole.NoRedirects()) { Timeout = TimeSpan.FromSeconds(40) });

    // Computers and sessions

    public async Task<ControllerSessionList> SessionsAsync(CancellationToken cancellationToken = default) =>
        ControllerSessionList.FromJson(await GetAsync("/v1/sessions", null, cancellationToken).ConfigureAwait(false));

    public async Task<ControllerComputerDetail> ComputerAsync(string computerId, CancellationToken cancellationToken = default) =>
        ControllerComputerDetail.FromJson(await GetAsync("/v1/remote-sessions/computers/" + Escape(computerId), null, cancellationToken).ConfigureAwait(false));

    public async Task<ControllerCommand> CreateAsync(ControllerNewTask task, int waitMs = 0, CancellationToken cancellationToken = default)
    {
        var title = task.Title?.Trim() ?? "";
        var body = new JsonObject
        {
            ["computerId"] = task.ComputerId,
            ["prompt"] = task.Prompt,
            ["waitMs"] = Wait(waitMs),
            ["workspaceId"] = WireJson.Value(task.WorkspaceId),
            ["title"] = title.Length == 0 ? null : RunnerError.Prefix(title, 120),
            ["model"] = task.Model?.ToJson(),
        };
        // A new task is not sent twice: the console has no way to recognize the second copy.
        return ControllerCommand.FromJson(await CheckedJsonAsync(MakeRequest("POST", "/v1/remote-sessions/create", null, body), retrying: false, cancellationToken).ConfigureAwait(false));
    }

    public async Task<ControllerCommand> AttachAsync(string computerId, string workspaceId, string sessionId, int waitMs = 0, CancellationToken cancellationToken = default) =>
        ControllerCommand.FromJson(await PostAsync("/v1/remote-sessions/attach",
            new JsonObject { ["computerId"] = computerId, ["workspaceId"] = workspaceId, ["sessionId"] = sessionId, ["waitMs"] = Wait(waitMs) }, cancellationToken).ConfigureAwait(false));

    public async Task<ControllerCommand> CommandAsync(string commandId, int waitMs = 0, CancellationToken cancellationToken = default) =>
        ControllerCommand.FromJson(await GetAsync("/v1/remote-sessions/commands/" + Escape(commandId), WaitQuery(waitMs), cancellationToken).ConfigureAwait(false));

    /// <summary>
    /// "Open on this phone": asks the computer to let this phone follow a session started on it, then waits until the
    /// computer opens it or refuses, however long it takes. <paramref name="update"/> sees <see cref="ControllerAttachState.Waiting"/>
    /// once the first wait ran out. Ends as opened or failed with the console's message; console errors are thrown.
    /// </summary>
    public async Task<ControllerAttachState> OpenAsync(ControllerSession session, int firstWaitMs = 15_000, Func<ControllerAttachState, Task>? update = null,
        CancellationToken cancellationToken = default)
    {
        update ??= _ => Task.CompletedTask;
        if (session.WorkspaceId is not { } workspaceId || session.SessionId is not { } sessionId) return new ControllerAttachState.Failed(ControllerAttachState.Unlisted);
        await update(new ControllerAttachState.Opening()).ConfigureAwait(false);
        var command = await AttachAsync(session.ComputerId, workspaceId, sessionId, firstWaitMs, cancellationToken).ConfigureAwait(false);
        if (!command.IsDelivered && !command.IsFailed) await update(new ControllerAttachState.Waiting()).ConfigureAwait(false);
        while (!command.IsDelivered && !command.IsFailed)
        {
            cancellationToken.ThrowIfCancellationRequested();
            command = await CommandAsync(command.CommandId, MaxWaitMs, cancellationToken).ConfigureAwait(false);
        }
        if (command.IsFailed) return new ControllerAttachState.Failed(command.Error?.Message ?? ControllerAttachState.Refused);
        return new ControllerAttachState.Opened(command.SessionRef ?? session.SessionRef);
    }

    public async Task<ControllerRequestResult> ReadAsync(ControllerTarget target, string? cursor = null, int limit = 30, int waitMs = 10_000, CancellationToken cancellationToken = default)
    {
        var body = TargetBody(target, waitMs);
        body["from"] = "end";
        body["cursor"] = WireJson.Value(cursor);
        body["limit"] = Math.Clamp(limit, 1, 100);
        return ControllerRequestResult.FromJson(await PostAsync("/v1/remote-sessions/read", body, cancellationToken).ConfigureAwait(false));
    }

    /// <summary>Sends a follow-up. Reuse <paramref name="messageId"/> when retrying, so the computer never adds the message twice.</summary>
    public async Task<ControllerRequestResult> SendAsync(ControllerTarget target, string prompt, string messageId, int waitMs = 10_000, CancellationToken cancellationToken = default)
    {
        var body = TargetBody(target, waitMs);
        body["prompt"] = prompt;
        body["messageId"] = messageId;
        body["model"] = null;
        return ControllerRequestResult.FromJson(await PostAsync("/v1/remote-sessions/send", body, cancellationToken).ConfigureAwait(false));
    }

    public async Task<ControllerRequestResult> StopAsync(ControllerTarget target, string? messageId = null, int waitMs = 10_000, CancellationToken cancellationToken = default)
    {
        var body = TargetBody(target, waitMs);
        body["messageId"] = WireJson.Value(messageId);
        return ControllerRequestResult.FromJson(await PostAsync("/v1/remote-sessions/stop", body, cancellationToken).ConfigureAwait(false));
    }

    public async Task<ControllerRequestResult> AnswerAsync(ControllerTarget target, ControllerAnswer answer, int waitMs = 10_000, CancellationToken cancellationToken = default)
    {
        var body = TargetBody(target, waitMs);
        body["requestId"] = answer.RequestId;
        switch (answer)
        {
            case ControllerAnswer.Permission permission:
                body["kind"] = "permission";
                body["decision"] = permission.Decision == ControllerDecision.Once ? "once" : "reject";
                break;
            case ControllerAnswer.Question question:
                body["kind"] = "question";
                body["answers"] = WireJson.List(question.Answers, list => WireJson.Strings(list));
                break;
            default:
                body["kind"] = "dismiss";
                break;
        }
        return ControllerRequestResult.FromJson(await PostAsync("/v1/remote-sessions/answer", body, cancellationToken).ConfigureAwait(false));
    }

    /// <summary>The answer of a queued request, waiting up to <paramref name="waitMs"/> for the computer.</summary>
    public async Task<ControllerRequestResult> RequestAsync(string requestId, int waitMs = 10_000, CancellationToken cancellationToken = default) =>
        ControllerRequestResult.FromJson(await GetAsync("/v1/remote-sessions/requests/" + Escape(requestId), WaitQuery(waitMs), cancellationToken).ConfigureAwait(false));

    /// <summary>Waits for a request the console answered as <c>pending</c> until it settles or <paramref name="deadline"/> passes, then returns it as it is: still pending means the computer did not answer in time.</summary>
    public async Task<ControllerRequestResult> SettleAsync(ControllerRequestResult result, DateTimeOffset? deadline = null, CancellationToken cancellationToken = default)
    {
        var until = deadline ?? Retry.Now() + AnswerDeadline;
        var current = result;
        while (current.IsPending)
        {
            var left = (until - Retry.Now()).TotalSeconds;
            if (left < 1) break;
            current = await RequestAsync(current.RequestId, Math.Min(MaxWaitMs, (int)(left * 1000)), cancellationToken).ConfigureAwait(false);
        }
        return current;
    }

    /// <summary>Sends a request and waits for its answer, all within <paramref name="within"/> (the phone's deadline by default).</summary>
    public async Task<ControllerRequestResult> SettledAsync(Func<Task<ControllerRequestResult>> start, TimeSpan? within = null, CancellationToken cancellationToken = default)
    {
        var deadline = Retry.Now() + (within ?? AnswerDeadline);
        return await SettleAsync(await start().ConfigureAwait(false), deadline, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>The newest transcript page the computer reported, without asking the computer.</summary>
    public async Task<ControllerTail> TailAsync(string sessionRef, CancellationToken cancellationToken = default) =>
        ControllerTail.FromJson(await GetAsync("/v1/remote-sessions/tail/" + Escape(sessionRef), null, cancellationToken).ConfigureAwait(false));

    /// <summary>The live event stream: all of the member's computers and sessions, or one session with its transcript tail.</summary>
    public HttpRequest StreamRequest(string? sessionRef = null)
    {
        var query = sessionRef is null ? null : new Dictionary<string, string> { ["sessionRef"] = sessionRef };
        var request = MakeRequest("GET", "/v1/remote-sessions/stream", query, null);
        return request with { Headers = new Dictionary<string, string>(request.Headers) { ["Accept"] = "text/event-stream" } };
    }

    // Push devices

    public async Task<ControllerPushDevice> RegisterDeviceAsync(ControllerDeviceRegistration registration, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject
        {
            ["token"] = registration.Token, ["platform"] = "ios", ["environment"] = registration.Environment,
            ["name"] = RunnerError.Prefix(registration.Name, 80), ["enabled"] = registration.Enabled,
        };
        return ControllerPushDevice.FromJson((await PostAsync("/v1/push/devices", body, cancellationToken).ConfigureAwait(false)).Get("device"));
    }

    public async Task<IReadOnlyList<ControllerPushDevice>> DevicesAsync(CancellationToken cancellationToken = default) =>
        WireJson.Items(await GetAsync("/v1/push/devices", null, cancellationToken).ConfigureAwait(false), "devices").Select(ControllerPushDevice.FromJson).ToList();

    public async Task<ControllerPushDevice> SetDeviceAsync(string deviceId, bool enabled, CancellationToken cancellationToken = default) =>
        ControllerPushDevice.FromJson((await CheckedJsonAsync(MakeRequest("PATCH", "/v1/push/devices/" + Escape(deviceId), null, new JsonObject { ["enabled"] = enabled }),
            retrying: true, cancellationToken).ConfigureAwait(false)).Get("device"));

    public Task RemoveDeviceAsync(string deviceId, CancellationToken cancellationToken = default) =>
        CheckedAsync(MakeRequest("DELETE", "/v1/push/devices/" + Escape(deviceId), null, null), retrying: true, cancellationToken);

    // Ids

    /// <summary>A new <c>messageId</c> for a follow-up: <c>msg_</c> and 24 letters or digits.</summary>
    public static string NewMessageId()
    {
        const string letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        return "msg_" + new string(Enumerable.Range(0, 24).Select(_ => letters[Random.Shared.Next(letters.Length)]).ToArray());
    }

    // Requests

    internal static string Escape(string segment) => RequestBuilder.Segment(segment);

    internal static int Wait(int waitMs) => Math.Clamp(waitMs, 0, MaxWaitMs);

    private static Dictionary<string, string>? WaitQuery(int waitMs) => waitMs > 0 ? new Dictionary<string, string> { ["waitMs"] = Math.Min(waitMs, MaxWaitMs).ToString() } : null;

    internal static JsonObject TargetBody(ControllerTarget target, int waitMs) => target switch
    {
        ControllerTarget.SessionRef reference => new JsonObject { ["sessionRef"] = reference.Value, ["waitMs"] = Wait(waitMs) },
        ControllerTarget.Command command => new JsonObject { ["commandId"] = command.CommandId, ["waitMs"] = Wait(waitMs) },
        _ => throw new InvalidOperationException(),
    };

    private Task<JsonNode> GetAsync(string path, Dictionary<string, string>? query, CancellationToken cancellationToken) =>
        CheckedJsonAsync(MakeRequest("GET", path, query, null), retrying: true, cancellationToken);

    private Task<JsonNode> PostAsync(string path, JsonNode body, CancellationToken cancellationToken) =>
        CheckedJsonAsync(MakeRequest("POST", path, null, body), retrying: true, cancellationToken);

    private async Task<JsonNode> CheckedJsonAsync(HttpRequest request, bool retrying, CancellationToken cancellationToken) =>
        WireJson.Parse(await CheckedAsync(request, retrying, cancellationToken).ConfigureAwait(false), "ControllerAnswer");

    private async Task<byte[]> CheckedAsync(HttpRequest request, bool retrying, CancellationToken cancellationToken)
    {
        var reply = await (retrying ? Retry : new ConsoleRetry { Budget = TimeSpan.Zero, Now = Retry.Now, Sleep = Retry.Sleep })
            .SendAsync(request, transport, reconnecting, cancellationToken).ConfigureAwait(false);
        if (!reply.IsSuccess) throw ControllerError.From(reply.Status, reply.Body);
        return reply.Body;
    }

    internal HttpRequest MakeRequest(string method, string path, Dictionary<string, string>? query, JsonNode? body)
    {
        if (string.IsNullOrEmpty(Token)) throw SeyaliException.SignedOut();
        var headers = new Dictionary<string, string>
        {
            ["Accept"] = "application/json",
            ["User-Agent"] = userAgent,
            ["Authorization"] = $"Bearer {Token}",
        };
        if (body is not null) headers["Content-Type"] = "application/json";
        return new HttpRequest(method, RequestBuilder.Url(Console, "/api/den" + path, query), headers, body is null ? null : WireJson.Bytes(body));
    }
}
