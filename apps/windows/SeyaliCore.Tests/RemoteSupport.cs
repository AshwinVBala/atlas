using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

public sealed class FakeClock
{
    private long value = 1_766_400_000_000;
    public long Now
    {
        get => Interlocked.Read(ref value);
        set => Interlocked.Exchange(ref this.value, value);
    }
}

public sealed class AccessBox(RunnerAccess value)
{
    public volatile RunnerAccess Value = value;
}

/// <summary>The engine side of the core, scripted: records every call and answers from what the test set.</summary>
public sealed class FakeAdapter : IRunnerAdapter
{
    private readonly Lock gate = new();
    private readonly List<string> calls = [];
    private readonly List<RunnerAnswer> answers = [];

    public bool ReplayableCreation { get; set; } = true;
    public bool ReplayableSend { get; set; } = true;
    public Exception? AnswerError { get; set; }
    public RunnerStopResult StopResult { get; set; } = new(true, null);
    public RunnerObservation Observation { get; set; } = new(new RunnerProgress { Status = RunnerStatus.Running, MessageCount = 0, ObservedAt = 0 });

    public List<string> Calls
    {
        get
        {
            lock (gate) return [.. calls];
        }
    }

    public List<RunnerAnswer> Answers
    {
        get
        {
            lock (gate) return [.. answers];
        }
    }

    private void Record(string call)
    {
        lock (gate) calls.Add(call);
    }

    public Task<RunnerReceipt> CreateAsync(RunnerCommand command, CancellationToken cancellationToken)
    {
        Record($"create {command.CommandId}");
        return Task.FromResult(new RunnerReceipt(RunnerCore.SessionIdForCommand(command.CommandId), command.WorkspaceId ?? "ws_active"));
    }

    public Task<RunnerReceipt> AttachAsync(RunnerCommand command, CancellationToken cancellationToken)
    {
        Record($"attach {command.SessionId}");
        return Task.FromResult(new RunnerReceipt(command.SessionId ?? "", command.WorkspaceId ?? ""));
    }

    public Task<RunnerSendResult> SendAsync(RunnerReceipt receipt, string prompt, string messageId, RunnerModel? model, CancellationToken cancellationToken)
    {
        Record($"send {receipt.SessionId} {messageId}");
        return Task.FromResult(new RunnerSendResult(messageId, false));
    }

    public Task<RunnerReadResult> ReadAsync(RunnerReceipt receipt, RunnerReadInput input, CancellationToken cancellationToken)
    {
        Record("read");
        return Task.FromResult(new RunnerReadResult { Title = "Draft", Status = RunnerStatus.Idle, MessageCount = 0, From = input.From, Messages = [] });
    }

    public Task<RunnerReadResult> ReadTailAsync(RunnerReceipt receipt, int limit, CancellationToken cancellationToken) =>
        Task.FromResult(new RunnerReadResult { Title = "Draft", Status = Observation.Progress.Status, MessageCount = Observation.Progress.MessageCount ?? 0, From = "end", Messages = [] });

    public Task<RunnerStopResult> StopAsync(RunnerReceipt receipt, string messageId, CancellationToken cancellationToken)
    {
        Record($"stop {messageId}");
        return Task.FromResult(StopResult);
    }

    public Task<RunnerObservation> ObserveAsync(RunnerReceipt receipt, CancellationToken cancellationToken)
    {
        Record("observe");
        return Task.FromResult(Observation);
    }

    public Task AnswerAsync(RunnerReceipt receipt, RunnerAnswer answer, CancellationToken cancellationToken)
    {
        Record("answer");
        if (AnswerError is { } error) throw error;
        lock (gate) answers.Add(answer);
        return Task.CompletedTask;
    }
}

public sealed class FakeCoreTransport : IRunnerTransport
{
    private readonly Lock gate = new();
    private readonly List<(string, RunnerCompletion)> completes = [];
    private readonly List<(string, RunnerProgressReport)> reports = [];
    private readonly List<(string, RunnerRequestCompletion)> requestCompletes = [];

    public volatile bool FailCompletes;
    public RunnerReportRejection? Rejection { get; set; }

    public List<(string Id, RunnerCompletion Body)> Completes
    {
        get
        {
            lock (gate) return [.. completes];
        }
    }

    public List<(string Id, RunnerProgressReport Report)> Reports
    {
        get
        {
            lock (gate) return [.. reports];
        }
    }

    public List<(string Id, RunnerRequestCompletion Body)> RequestCompletes
    {
        get
        {
            lock (gate) return [.. requestCompletes];
        }
    }

    public Task CompleteAsync(string commandId, RunnerCompletion body, CancellationToken cancellationToken)
    {
        if (FailCompletes) throw new HttpRequestException("The network connection was lost.");
        lock (gate) completes.Add((commandId, body));
        return Task.CompletedTask;
    }

    public Task ReportAsync(string commandId, RunnerProgressReport report, CancellationToken cancellationToken)
    {
        if (Rejection is { } rejection) throw rejection;
        lock (gate) reports.Add((commandId, report));
        return Task.CompletedTask;
    }

    public Task CompleteRequestAsync(string requestId, RunnerRequestCompletion body, CancellationToken cancellationToken)
    {
        lock (gate) requestCompletes.Add((requestId, body));
        return Task.CompletedTask;
    }
}

/// <summary>Answers each request from a handler chosen by method and path (<c>*</c> matches one path segment), and records it.</summary>
public sealed class PatternTransport : IHttpTransport
{
    private readonly Lock gate = new();
    private readonly List<(string Pattern, Func<HttpRequest, (int Status, byte[] Body)> Handler)> routes = [];
    private readonly List<HttpRequest> recorded = [];

    public void Route(string pattern, Func<HttpRequest, (int, byte[])> handler)
    {
        lock (gate)
        {
            routes.RemoveAll(route => route.Pattern == pattern);
            routes.Add((pattern, handler));
        }
    }

    public void Route(string pattern, int status, string json) => Route(pattern, _ => (status, Encoding.UTF8.GetBytes(json)));

    public void RouteFixture(string pattern, string fixture, int status = 200) => Route(pattern, _ => (status, Fixture.Data(fixture)));

    public List<HttpRequest> Requests(string pattern)
    {
        lock (gate) return recorded.Where(request => Matches(pattern, request)).ToList();
    }

    public static bool Matches(string pattern, HttpRequest request)
    {
        var parts = pattern.Split(' ', 2);
        if (parts.Length != 2 || request.Method != parts[0]) return false;
        var want = parts[1].Split('/', StringSplitOptions.RemoveEmptyEntries);
        var have = request.Url.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return want.Length == have.Length && want.Zip(have).All(pair => pair.First == "*" || pair.First == pair.Second);
    }

    public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
    {
        Func<HttpRequest, (int, byte[])>? handler;
        lock (gate)
        {
            recorded.Add(request);
            handler = routes.LastOrDefault(route => Matches(route.Pattern, request)).Handler;
        }
        if (handler is null) throw new HttpRequestException($"no route for {request.Method} {request.Url.AbsolutePath}");
        var (status, body) = handler(request);
        return Task.FromResult(new HttpReply(status, body, new Dictionary<string, string> { ["Content-Type"] = "application/json" }));
    }
}

public static class EngineFixture
{
    public static List<EngineMessage> Messages() => EngineMessage.ListFromJson(Fixture.Json("engine-messages.json").Get("data"));

    public static List<PermissionRequest> Permissions() => Json.Decode<List<PermissionRequest>>(Fixture.Json("engine-permissions.json").Get("data")) ?? [];

    public static EngineMessage Message(string json) => EngineMessage.FromJson(JsonNode.Parse(json)) ?? throw new InvalidOperationException(json);
}

/// <summary>An engine in memory: sessions, messages, requests, and every call the runner made.</summary>
public sealed class FakeRunnerEngine(IEnumerable<RunnerFolder>? folders = null) : IRunnerEngine
{
    private readonly Lock gate = new();
    private readonly Dictionary<string, RunnerEngineSession> sessions = [];

    public List<RunnerFolder> FolderList { get; set; } = folders?.ToList() ?? [];
    public List<ModelOption> Options { get; set; } = [];
    public Dictionary<string, List<EngineMessage>> MessageRows { get; } = [];
    public HashSet<string> Running { get; set; } = [];
    public Dictionary<string, List<PermissionRequest>> PermissionRows { get; } = [];
    public Dictionary<string, List<JsonNode?>> FormRows { get; } = [];
    public List<RunnerEngineSession> Created { get; } = [];
    public List<string> Started { get; } = [];
    public List<string> Included { get; } = [];
    public List<(string SessionID, string MessageID, string Text)> Prompts { get; } = [];
    public List<EngineModelRef> Switched { get; } = [];
    public List<(string Id, PermissionDecision Decision)> PermissionReplies { get; } = [];
    public List<(string Id, IReadOnlyDictionary<string, JsonNode> Values)> FormReplies { get; } = [];
    public List<string> Cancelled { get; } = [];
    public int Interrupts { get; private set; }
    public bool Unreachable { get; set; }

    public void Add(RunnerEngineSession session)
    {
        lock (gate) sessions[session.Id] = session;
    }

    private void Reachable()
    {
        if (Unreachable) throw SeyaliException.EngineUnavailable("The engine is not running.");
    }

    private static SeyaliException NotFound() => SeyaliException.Http(404, "SessionNotFoundError", "Session not found");

    public Task<IReadOnlyList<RunnerFolder>> FoldersAsync()
    {
        lock (gate) return Task.FromResult<IReadOnlyList<RunnerFolder>>(FolderList.ToList());
    }

    public Task<bool> IncludeFolderAsync(string path)
    {
        if (!Directory.Exists(path)) return Task.FromResult(false);
        lock (gate)
        {
            Included.Add(path);
            FolderList.Add(new RunnerFolder(path, false));
        }
        return Task.FromResult(true);
    }

    public Task<IReadOnlyList<ModelOption>> ModelOptionsAsync() => Task.FromResult<IReadOnlyList<ModelOption>>(Options);

    public Task SessionStartedAsync(RunnerEngineSession session)
    {
        lock (gate) Started.Add(session.Id);
        return Task.CompletedTask;
    }

    public Task<RunnerEngineSession> SessionAsync(string id, CancellationToken cancellationToken = default)
    {
        Reachable();
        lock (gate)
        {
            if (!sessions.TryGetValue(id, out var session)) throw NotFound();
            return Task.FromResult(session with { Busy = Running.Contains(id) });
        }
    }

    public Task<IReadOnlyList<RunnerEngineSession>> SessionsAsync(string directory, int limit, CancellationToken cancellationToken = default)
    {
        Reachable();
        lock (gate)
            return Task.FromResult<IReadOnlyList<RunnerEngineSession>>(sessions.Values.Where(session => session.Directory == directory && session.ParentID is null)
                .OrderByDescending(session => session.Updated).Select(session => session with { Busy = session.Busy || Running.Contains(session.Id) }).ToList());
    }

    public Task<RunnerEngineSession> CreateSessionAsync(string directory, string id, string title, EngineModelRef? model, JsonObject metadata, CancellationToken cancellationToken = default)
    {
        Reachable();
        lock (gate)
        {
            if (sessions.TryGetValue(id, out var existing)) return Task.FromResult(existing);
            var session = new RunnerEngineSession { Id = id, Title = title, Directory = directory, Model = model, Metadata = metadata.DeepClone(), Updated = 1 };
            sessions[id] = session;
            Created.Add(session);
            return Task.FromResult(session);
        }
    }

    public Task<IReadOnlyList<EngineMessage>> MessagesAsync(string sessionID, int limit, CancellationToken cancellationToken = default)
    {
        Reachable();
        lock (gate)
        {
            if (!sessions.ContainsKey(sessionID)) throw NotFound();
            var rows = MessageRows.GetValueOrDefault(sessionID) ?? [];
            return Task.FromResult<IReadOnlyList<EngineMessage>>(rows.Skip(Math.Max(0, rows.Count - limit)).ToList());
        }
    }

    public Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        Reachable();
        lock (gate) return Task.FromResult(Running.Contains(sessionID));
    }

    public Task SwitchModelAsync(string sessionID, EngineModelRef model, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            Switched.Add(model);
            if (sessions.TryGetValue(sessionID, out var session)) sessions[sessionID] = session with { Model = model };
        }
        return Task.CompletedTask;
    }

    public Task PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default)
    {
        Reachable();
        var message = EngineFixture.Message(new JsonObject { ["id"] = messageID, ["type"] = "user", ["text"] = text, ["time"] = new JsonObject { ["created"] = 5 } }.ToJsonString());
        lock (gate)
        {
            var rows = MessageRows.TryGetValue(sessionID, out var existing) ? existing : MessageRows[sessionID] = [];
            if (rows.Any(row => row.Id == messageID)) return Task.CompletedTask;
            Prompts.Add((sessionID, messageID, text));
            rows.Add(message);
        }
        return Task.CompletedTask;
    }

    public Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            Interrupts++;
            return Task.FromResult(Running.Remove(sessionID));
        }
    }

    public Task<IReadOnlyList<PermissionRequest>> PermissionsAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        lock (gate) return Task.FromResult<IReadOnlyList<PermissionRequest>>(PermissionRows.GetValueOrDefault(sessionID)?.ToList() ?? []);
    }

    public Task<IReadOnlyList<JsonNode?>> FormsAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        lock (gate) return Task.FromResult<IReadOnlyList<JsonNode?>>(FormRows.GetValueOrDefault(sessionID)?.ToList() ?? []);
    }

    public Task ReplyPermissionAsync(string sessionID, string requestID, PermissionDecision decision, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            PermissionReplies.Add((requestID, decision));
            PermissionRows.GetValueOrDefault(sessionID)?.RemoveAll(request => request.Id == requestID);
        }
        return Task.CompletedTask;
    }

    public Task ReplyFormAsync(string sessionID, string formID, IReadOnlyDictionary<string, JsonNode> values, CancellationToken cancellationToken = default)
    {
        lock (gate) FormReplies.Add((formID, values));
        return Task.CompletedTask;
    }

    public Task CancelFormAsync(string sessionID, string formID, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            Cancelled.Add(formID);
            FormRows.GetValueOrDefault(sessionID)?.RemoveAll(row => row.Str("id") == formID);
        }
        return Task.CompletedTask;
    }
}

/// <summary>An engine that keeps sessions as export bytes and records what handoff asked of it.</summary>
public sealed class FakeHandoffEngine(Dictionary<string, byte[]>? sessions = null, HashSet<string>? running = null) : IHandoffEngine
{
    private readonly Lock gate = new();
    private readonly Dictionary<string, byte[]> exports = sessions ?? [];
    private readonly HashSet<string> active = running ?? [];
    public List<string> Calls { get; } = [];
    public List<(string SessionID, string MessageID, string Text)> Prompts { get; } = [];
    public List<(byte[] Export, string Directory)> Imported { get; } = [];
    public int FailImports { get; set; }

    public byte[]? Session(string id)
    {
        lock (gate) return exports.GetValueOrDefault(id);
    }

    private void Record(string call)
    {
        lock (gate) Calls.Add(call);
    }

    public Task<byte[]> ExportSessionAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        Record($"export {sessionID}");
        return Session(sessionID) is { } data ? Task.FromResult(data) : throw SeyaliException.Http(404, "not_found", "no session");
    }

    public Task DeleteSessionAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        Record($"delete {sessionID}");
        lock (gate) exports.Remove(sessionID);
        return Task.CompletedTask;
    }

    public Task ImportSessionAsync(byte[] export, string directory, CancellationToken cancellationToken = default)
    {
        Record("import");
        lock (gate)
        {
            if (FailImports > 0)
            {
                FailImports--;
                throw SeyaliException.Http(500, "import_failed", "The engine could not import.");
            }
            var id = HandoffExport.Info(export)?.Id ?? throw SeyaliException.Http(400, "bad", "bad export");
            if (exports.ContainsKey(id)) throw SeyaliException.Http(409, "conflict", "exists");
            exports[id] = export;
            Imported.Add((export, directory));
        }
        return Task.CompletedTask;
    }

    public Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        lock (gate) return Task.FromResult(active.Contains(sessionID));
    }

    public Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default)
    {
        Record($"interrupt {sessionID}");
        lock (gate) return Task.FromResult(active.Remove(sessionID));
    }

    public Task PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default)
    {
        Record($"prompt {sessionID}");
        lock (gate) Prompts.Add((sessionID, messageID, text));
        return Task.CompletedTask;
    }
}

/// <summary>A folder in the temporary directory, deleted on dispose.</summary>
public sealed class TemporaryFolder : IDisposable
{
    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "seyali-handoff-" + Guid.NewGuid().ToString("N")[..12]);

    public TemporaryFolder() => Directory.CreateDirectory(Path);

    public string Full(string relative) => System.IO.Path.Combine(Path, relative.Replace('/', System.IO.Path.DirectorySeparatorChar));

    public void Write(string relative, string text, int mode = 0b110_100_100)
    {
        var file = Full(relative);
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(file)!);
        File.WriteAllBytes(file, Encoding.UTF8.GetBytes(text));
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(file, (UnixFileMode)mode);
    }

    public void Link(string relative, string target)
    {
        var file = Full(relative);
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(file)!);
        File.CreateSymbolicLink(file, target);
    }

    public string? Read(string relative) => File.Exists(Full(relative)) ? File.ReadAllText(Full(relative)) : null;

    public bool Exists(string relative)
    {
        var info = new FileInfo(Full(relative));
        return info.Exists || info.LinkTarget is not null || Directory.Exists(Full(relative));
    }

    public int Mode(string relative) => OperatingSystem.IsWindows() ? 0 : (int)File.GetUnixFileMode(Full(relative)) & 0b111_111_111;

    public void Dispose()
    {
        try
        {
            Directory.Delete(Path, recursive: true);
        }
        catch (IOException)
        {
        }
    }
}

public static class HandoffFixtures
{
    public static readonly Uri Console = new("https://console.example.org");
    public const string WorkspaceId = "ws_8f2c0a9d1e3b4c5d6e7f8091";
    public const string SessionId = "ses_handofffixture1";

    /// <summary>The files the recorder checkpointed, so hashes in the fixtures match.</summary>
    public static TemporaryFolder CheckpointFolder()
    {
        var folder = new TemporaryFolder();
        folder.Write("src/app.ts", "export const version = 1\n");
        folder.Write("notes.md", "Launch notes\n");
        folder.Write("scripts/run.sh", "#!/bin/sh\necho hi\n", 0b111_101_101);
        folder.Link("current", "src/app.ts");
        return folder;
    }

    public static HandoffSettings Settings() => HandoffSettings.FromJson(Fixture.Json("handoff-settings.json"));

    public static HandoffConsole Client(IHttpTransport transport, string token = "runner-token") => new(Console, new HandoffFixedToken(token), transport);

    /// <summary>The recorded begin answer with another <c>missing</c> list.</summary>
    public static byte[] Begin(IEnumerable<string> missing)
    {
        var node = Fixture.Json("handoff-begin.json");
        node["missing"] = WireJsonTest.Strings(missing);
        return Encoding.UTF8.GetBytes(node.ToJsonString());
    }

    public static Dictionary<string, byte[]> Blobs() =>
        Fixture.Json("handoff-return-blobs.json").AsObject().ToDictionary(pair => pair.Key, pair => Convert.FromBase64String(pair.Value!.GetValue<string>()));
}

public static class WireJsonTest
{
    public static JsonArray Strings(IEnumerable<string> values) => new(values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());

    public static string Path(HttpRequest request) => request.Url.AbsolutePath;
}
