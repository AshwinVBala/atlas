using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

/// <summary>One event of the phone's stream (<c>GET /v1/remote-sessions/stream</c>).</summary>
public abstract record ControllerStreamEvent
{
    /// <summary>The whole list: replace what the phone shows.</summary>
    public sealed record Snapshot(ControllerSessionList List) : ControllerStreamEvent;
    /// <summary>A computer went online or offline.</summary>
    public sealed record Computer(ControllerComputer Value) : ControllerStreamEvent;
    /// <summary>A session changed. <see cref="Tail"/> is set on a stream filtered to that session.</summary>
    public sealed record Session(ControllerSession Value, ControllerReadResult? Tail) : ControllerStreamEvent;
    /// <summary>A create or attach was queued, claimed, delivered or failed.</summary>
    public sealed record Command(ControllerCommand Value) : ControllerStreamEvent;
    /// <summary>A request changed state.</summary>
    public sealed record Request(ControllerRequestEvent Value) : ControllerStreamEvent;
    /// <summary>An event this version does not know.</summary>
    public sealed record Other(string Name) : ControllerStreamEvent;

    /// <summary>Decodes one server-sent event.</summary>
    public static ControllerStreamEvent Parse(SseMessage message)
    {
        var name = message.Event ?? "message";
        if (name is not ("snapshot" or "computer" or "session" or "command" or "request")) return new Other(name);
        try
        {
            var node = JsonNode.Parse(message.Data) ?? throw SeyaliException.InvalidResponse("empty event");
            return name switch
            {
                "snapshot" => new Snapshot(ControllerSessionList.FromJson(node)),
                "computer" => new Computer(ControllerComputer.FromJson(WireJson.Required(node, "computer", name))),
                "session" => new Session(ControllerSession.FromJson(WireJson.Required(node, "session", name)), node.Get("tail") is JsonObject tail ? ControllerReadResult.FromJson(tail) : null),
                "command" => new Command(ControllerCommand.FromJson(node)),
                _ => new Request(ControllerRequestEvent.FromJson(node)),
            };
        }
        catch (Exception error) when (error is System.Text.Json.JsonException or SeyaliException)
        {
            throw SeyaliException.InvalidResponse($"{name} event: {error.Message}");
        }
    }
}

/// <summary>
/// Opens the phone's event stream and yields its events. The stream fails when no byte (event or keepalive comment)
/// arrives for <see cref="IdleTimeout"/>, so a dead connection is noticed; the console sends a keepalive every 25 seconds.
/// </summary>
public sealed class ControllerEventStream
{
    public static readonly TimeSpan IdleTimeout = TimeSpan.FromSeconds(60);
    private readonly HttpClient client = new(RunnerConsole.NoRedirects()) { Timeout = Timeout.InfiniteTimeSpan };

    public async IAsyncEnumerable<ControllerStreamEvent> Events(HttpRequest request, [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        idle.CancelAfter(IdleTimeout);
        using var message = HttpClientTransport.ToMessage(request);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, idle.Token).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        if (status is < 200 or >= 300)
        {
            var body = await response.Content.ReadAsByteArrayAsync(idle.Token).ConfigureAwait(false);
            throw ControllerError.From(status, body.Length > 4096 ? body[..4096] : body);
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
                throw new IOException("The connection to the console went silent.");
            }
            if (read == 0) break;
            idle.CancelAfter(IdleTimeout);
            foreach (var item in parser.Feed(chunk.AsSpan(0, read))) yield return ControllerStreamEvent.Parse(item);
        }
        parser.Finish();
    }
}

/// <summary>Waits before reconnecting: 1, 2, 4, 8, 16, then 30 seconds, from the start again once a connection delivered an event.</summary>
public sealed class ControllerBackoff
{
    public static readonly IReadOnlyList<double> Delays = [1, 2, 4, 8, 16, 30];
    public int Attempt { get; private set; }

    public double Next()
    {
        var delay = Delays[Math.Min(Attempt, Delays.Count - 1)];
        Attempt++;
        return delay;
    }

    public void Reset() => Attempt = 0;
}

/// <summary>How the live connection is doing, for the status line.</summary>
public abstract record ControllerFeedStatus
{
    public sealed record Connecting : ControllerFeedStatus;
    public sealed record Live : ControllerFeedStatus;
    /// <summary>The connection dropped; the next try is in <see cref="Seconds"/>.</summary>
    public sealed record Retrying(double Seconds, string Reason) : ControllerFeedStatus;
    /// <summary>The key no longer works. Do not reconnect: sign in again.</summary>
    public sealed record SignedOut : ControllerFeedStatus;
}

/// <summary>
/// Keeps one event stream open: connects, hands every event on, and reconnects with backoff when the stream ends or
/// fails. Stops for good on a 401 (the doc: never reconnect after it) and when cancelled.
/// </summary>
public static class ControllerFeed
{
    /// <summary>While the console restarts, the next try is at most this many seconds away.</summary>
    public const double TransientRetry = 5;

    public static async Task RunAsync(Func<CancellationToken, IAsyncEnumerable<ControllerStreamEvent>> connect, Func<ControllerStreamEvent, Task> onEvent,
        Func<ControllerFeedStatus, Task> onStatus, Func<double, CancellationToken, Task>? sleep = null, CancellationToken cancellationToken = default)
    {
        sleep ??= (seconds, token) => Task.Delay(TimeSpan.FromSeconds(seconds), token);
        var backoff = new ControllerBackoff();
        while (!cancellationToken.IsCancellationRequested)
        {
            await onStatus(new ControllerFeedStatus.Connecting()).ConfigureAwait(false);
            var reason = "The connection to the console ended.";
            var transient = false;
            var opened = DateTimeOffset.UtcNow;
            try
            {
                var first = true;
                await foreach (var item in connect(cancellationToken).WithCancellation(cancellationToken).ConfigureAwait(false))
                {
                    if (first)
                    {
                        first = false;
                        backoff.Reset();
                        await onStatus(new ControllerFeedStatus.Live()).ConfigureAwait(false);
                    }
                    await onEvent(item).ConfigureAwait(false);
                }
            }
            catch (SeyaliException error) when (error.Kind == SeyaliErrorKind.SignedOut)
            {
                await onStatus(new ControllerFeedStatus.SignedOut()).ConfigureAwait(false);
                return;
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                reason = error.Message;
                transient = ConsoleTransient.IsTransient(error);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            if (cancellationToken.IsCancellationRequested) return;
            // A connection that had been working ended, or the console is restarting: try again soon.
            if ((DateTimeOffset.UtcNow - opened).TotalSeconds >= 20) backoff.Reset();
            var delay = transient ? Math.Min(TransientRetry, backoff.Next()) : backoff.Next();
            await onStatus(new ControllerFeedStatus.Retrying(delay, reason)).ConfigureAwait(false);
            try
            {
                await sleep(delay, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}

/// <summary>A computer and its sessions, newest first, for one section of a session list.</summary>
public sealed record ControllerComputerGroup(ControllerComputer Computer, ValueList<ControllerSession> Sessions);

/// <summary>
/// What the phone knows about the member's computers and sessions, kept current from <c>GET /v1/sessions</c> and the
/// stream's events. Pure value logic, so the update rules are tested without a console. Ported from the Mac app's
/// <c>ControllerStore.swift</c>.
/// </summary>
public sealed class ControllerState
{
    public List<ControllerComputer> Computers { get; private set; } = [];
    public List<ControllerSession> Sessions { get; private set; } = [];
    /// <summary>The organization's ceiling for phone access (<c>off</c>, <c>created</c>, <c>all</c>).</summary>
    public string? Ceiling { get; private set; }
    public bool Loaded { get; private set; }

    public ControllerState() { }

    public ControllerState(ControllerSessionList list) => Replace(list);

    public void Replace(ControllerSessionList list)
    {
        Computers = [.. list.Computers];
        Sessions = [.. list.Sessions];
        Ceiling = list.Ceiling;
        Loaded = true;
    }

    /// <summary>Applies one event of the unfiltered stream.</summary>
    public void Apply(ControllerStreamEvent item)
    {
        switch (item)
        {
            case ControllerStreamEvent.Snapshot snapshot:
                Replace(snapshot.List);
                break;
            case ControllerStreamEvent.Computer computer:
                var index = Computers.FindIndex(existing => existing.ComputerId == computer.Value.ComputerId);
                if (index >= 0) Computers[index] = computer.Value;
                else Computers.Add(computer.Value);
                break;
            case ControllerStreamEvent.Session session:
                Upsert(session.Value);
                break;
            case ControllerStreamEvent.Command command:
                if (!command.Value.IsFailed) return;
                var row = Sessions.FindIndex(existing => existing.Key == "command:" + command.Value.CommandId);
                if (row >= 0) Sessions[row] = Sessions[row] with { State = "error", Error = command.Value.Error };
                break;
        }
    }

    /// <summary>Replaces the row with the same key. A started session also replaces its <c>command:</c> row.</summary>
    public void Upsert(ControllerSession session)
    {
        if (session.CommandId is { } commandId && session.SessionRef is not null)
            Sessions.RemoveAll(existing => existing.Key == "command:" + commandId && existing.Key != session.Key);
        var index = Sessions.FindIndex(existing => existing.Key == session.Key);
        if (index >= 0) Sessions[index] = session;
        else Sessions.Insert(0, session);
    }

    /// <summary>The session a screen shows: by key, and a starting <c>command:</c> key follows its command once it started.</summary>
    public ControllerSession? Session(string key)
    {
        if (Sessions.FirstOrDefault(session => session.Key == key) is { } found) return found;
        if (key.StartsWith("command:", StringComparison.Ordinal))
        {
            var commandId = key["command:".Length..];
            return Sessions.FirstOrDefault(session => session.CommandId == commandId);
        }
        return Sessions.FirstOrDefault(session => session.SessionRef == key);
    }

    public ControllerComputer? Computer(string computerId) => Computers.FirstOrDefault(computer => computer.ComputerId == computerId);

    /// <summary>Computers in the console's order, each with its sessions, newest first.</summary>
    public List<ControllerComputerGroup> Groups => Computers.Select(computer =>
        new ControllerComputerGroup(computer, NewestFirst(Sessions.Where(session => session.ComputerId == computer.ComputerId)).ToValueList())).ToList();

    /// <summary>Sessions that wait on the person: approvals and questions.</summary>
    public int WaitingCount => Sessions.Count(session => session.Status.NeedsPerson());

    /// <summary>Computers a new task can start on.</summary>
    public List<ControllerComputer> ComputersTakingTasks => Computers.Where(computer => computer.TakesTasks).ToList();

    internal static IEnumerable<ControllerSession> NewestFirst(IEnumerable<ControllerSession> sessions) =>
        sessions.OrderByDescending(session => session.UpdatedAt ?? "", StringComparer.Ordinal);
}

/// <summary>A message the person sent from the phone that the transcript does not show yet.</summary>
public sealed record ControllerOutgoing(string Id, string Text, double SentAt, string? Failure);

/// <summary>One session's conversation as a phone shows it: transcript pages merged by message id, plus follow-ups on their way.</summary>
public sealed class ControllerConversation
{
    public List<ControllerMessage> Messages { get; private set; } = [];
    /// <summary>The cursor of the next older page, or null when the start is shown.</summary>
    public string? OlderCursor { get; private set; }
    public string? Status { get; private set; }
    public ControllerFailure? LastError { get; private set; }
    public string? HistoryScope { get; private set; }
    public bool Loaded { get; private set; }
    public List<ControllerOutgoing> Outbox { get; } = [];

    /// <summary>Applies the newest page (a tail or a read from the end). Messages before the page stay when the page overlaps them; a page that does not overlap replaces the transcript.</summary>
    public void ApplyNewest(ControllerReadResult page)
    {
        Status = page.Status;
        LastError = page.LastError;
        HistoryScope = page.HistoryScope ?? HistoryScope;
        var overlap = page.Messages.Count > 0 ? Messages.FindIndex(message => message.Id == page.Messages[0].Id) : -1;
        if (overlap >= 0)
        {
            Messages = [.. Messages.Take(overlap), .. page.Messages];
        }
        else if (page.Messages.Count > 0 || !Loaded)
        {
            Messages = [.. page.Messages];
            OlderCursor = page.NextCursor;
        }
        Loaded = true;
        SettleOutbox();
    }

    /// <summary>Adds an older page in front.</summary>
    public void PrependOlder(ControllerReadResult page)
    {
        var known = Messages.Select(message => message.Id).ToHashSet();
        Messages = [.. page.Messages.Where(message => !known.Contains(message.Id)), .. Messages];
        OlderCursor = page.NextCursor;
    }

    public void SetStatus(string status) => Status = status;

    public void Queue(string messageId, string text, double at) => Outbox.Add(new ControllerOutgoing(messageId, text, at, null));

    public void Fail(string messageId, string reason)
    {
        var index = Outbox.FindIndex(outgoing => outgoing.Id == messageId);
        if (index >= 0) Outbox[index] = Outbox[index] with { Failure = reason };
    }

    public void Retry(string messageId)
    {
        var index = Outbox.FindIndex(outgoing => outgoing.Id == messageId);
        if (index >= 0) Outbox[index] = Outbox[index] with { Failure = null };
    }

    public void Remove(string messageId) => Outbox.RemoveAll(outgoing => outgoing.Id == messageId);

    /// <summary>A follow-up leaves the outbox once the transcript has it: by id, or the same text sent after it was queued.</summary>
    private void SettleOutbox() => Outbox.RemoveAll(outgoing => Messages.Any(message =>
    {
        if (message.Id == outgoing.Id) return true;
        if (message.Role != "user") return false;
        return message.Text.Trim() == outgoing.Text.Trim() && (message.CreatedAt ?? double.MaxValue) >= outgoing.SentAt - 60_000;
    }));

    public bool Running => Status == "running";

    /// <summary>True while a turn is unfinished: running, or waiting on the person in the middle of it. Its steps stay open.</summary>
    public bool InTurn => Status is "running" or "waiting";

    /// <summary>The transcript as the chat views draw it, with follow-ups still on their way at the end.</summary>
    public List<TranscriptMessage> Transcript
    {
        get
        {
            var result = TranscriptOf(Messages, InTurn);
            foreach (var outgoing in Outbox.Where(outgoing => outgoing.Failure is null))
                result.Add(new TranscriptMessage { Id = outgoing.Id, Role = MessageRole.User, Parts = [new TranscriptPart("text", new PartKind.Text(outgoing.Text))], Created = outgoing.SentAt });
            return result;
        }
    }

    internal static List<TranscriptMessage> TranscriptOf(IReadOnlyList<ControllerMessage> messages, bool running)
    {
        var lastAssistant = -1;
        for (var index = messages.Count - 1; index >= 0; index--)
        {
            if (messages[index].Role == "user") continue;
            lastAssistant = index;
            break;
        }
        return messages.Select((message, index) =>
        {
            if (message.Role == "user")
                return new TranscriptMessage
                {
                    Id = message.Id, Role = MessageRole.User, Parts = [new TranscriptPart("text", new PartKind.Text(message.Text))], Error = message.Error?.Message,
                    Created = message.CreatedAt, Attachments = Attachments(message),
                };
            var live = running && index == lastAssistant && message.CompletedAt is null;
            return new TranscriptMessage
            {
                Id = message.Id, Role = MessageRole.Assistant, Parts = Parts(message), Error = message.Error?.Message, Streaming = live,
                Created = message.CreatedAt, Completed = message.CompletedAt,
            };
        }).ToList();
    }

    /// <summary>The images on the person's message, as chips: the phone never receives their bytes.</summary>
    internal static List<TranscriptAttachment> Attachments(ControllerMessage message) =>
        (message.Parts ?? []).Select((part, index) => part is ControllerPart.Image image
            ? new TranscriptAttachment($"{message.Id}-file-{index}", image.Mime, image.Name, image.Bytes, null) : null).OfType<TranscriptAttachment>().ToList();

    internal static List<TranscriptPart> Parts(ControllerMessage message)
    {
        var result = new List<TranscriptPart>();
        var textOrdinal = 0;
        var reasoningOrdinal = 0;
        IEnumerable<ControllerPart> source = message.Parts is { Count: > 0 } parts ? parts
            : message.ToolCalls.Select(call => (ControllerPart)new ControllerPart.Tool(call)).Concat(message.Text.Length == 0 ? [] : [new ControllerPart.Text(message.Text)]);
        foreach (var part in source)
        {
            switch (part)
            {
                case ControllerPart.Text text:
                    result.Add(new TranscriptPart($"text-{textOrdinal++}", new PartKind.Text(text.Value)));
                    break;
                case ControllerPart.Reasoning reasoning:
                    result.Add(new TranscriptPart($"reasoning-{reasoningOrdinal++}", new PartKind.Reasoning(reasoning.Value)));
                    break;
                case ControllerPart.Tool tool:
                    result.Add(new TranscriptPart($"tool-{tool.Call.Id}", new PartKind.Tool(Activity(tool.Call))));
                    break;
            }
        }
        return result;
    }

    /// <summary>
    /// A tool call as the chat's <see cref="ToolActivity"/>. The computer sends <c>input</c> as text, often the JSON of the
    /// call's arguments; plain text is filed under the argument the tool's sentence reads.
    /// </summary>
    internal static ToolActivity Activity(ControllerToolCall call)
    {
        var status = call.Status switch
        {
            "pending" => ToolStatus.Preparing,
            "running" => ToolStatus.Running,
            "error" or "failed" => ToolStatus.Failed,
            _ => ToolStatus.Completed,
        };
        var raw = call.Input ?? "";
        JsonNode? input = null;
        if (Json.Parse(raw) is JsonObject parsed) input = parsed;
        else if (raw.Length > 0 && ArgumentKey(call.Name) is { } key) input = new JsonObject { [key] = raw };
        else if (raw.Length == 0 && call.Title is { Length: > 0 } title && ArgumentKey(call.Name) is { } titled) input = new JsonObject { [titled] = title };
        return new ToolActivity(call.Id, call.Name, status, input, raw, call.Output ?? "", call.Error);
    }

    internal static string? ArgumentKey(string tool) => tool.ToLowerInvariant() switch
    {
        "shell" or "bash" => "command",
        "read" or "write" or "edit" or "multiedit" or "patch" or "apply_patch" or "list" or "ls" => "filePath",
        "glob" or "grep" or "search" or "codesearch" => "pattern",
        "webfetch" or "fetch" => "url",
        "websearch" => "query",
        "task" => "description",
        _ => null,
    };
}
