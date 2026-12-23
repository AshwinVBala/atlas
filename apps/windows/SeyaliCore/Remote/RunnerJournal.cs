using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using SeyaliCore.Http;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Remote;

// The console keeps commands and requests in memory only, so this PC is the durable side: every claimed command and
// request is written here before anything happens to a session, and every result before it is acknowledged. After a
// crash the runner resends unacknowledged results and never repeats a native effect that may have happened. The
// journal holds prompts and transcript pages, so it lives in a private folder under %LOCALAPPDATA%\Seyali Agent\remote,
// one per console, organization, member and runner id. It never holds a credential. The file has the Mac app's
// format (`RunnerJournal.swift`): version 1, sorted keys, absent optionals left out.

/// <summary>
/// The turn a prompt started: its user message, how many messages the session had just before, and whether the turn was
/// seen running. Until it was seen running, or two new messages appeared, an idle session still shows the previous
/// answer, so the runner keeps reporting <c>running</c>.
/// </summary>
public sealed record RunnerTurn(string MessageId, int? BaselineMessageCount, bool SeenActive)
{
    public JsonNode ToJson()
    {
        var json = new JsonObject { ["messageId"] = MessageId };
        json.Optional("baselineMessageCount", Value(BaselineMessageCount));
        json["seenActive"] = SeenActive;
        return json;
    }

    public static RunnerTurn? FromJson(JsonNode? node) => node is JsonObject
        ? new RunnerTurn(Str(node, "messageId", nameof(RunnerTurn)), node.Get("baselineMessageCount").AsInt(), node.Get("seenActive").AsBool() ?? false)
        : null;
}

public enum RunnerPhase
{
    /// <summary>Journaled, no session yet.</summary>
    Prepared,
    /// <summary>The session exists; the first prompt may not have been sent.</summary>
    Created,
    Delivered,
    Failed,
}

public sealed record RunnerCommandEntry
{
    public required RunnerCommand Command { get; init; }
    /// <summary>Whether creation could be replayed safely when this command was accepted (pinned, never reinterpreted).</summary>
    public required bool CreationReplayable { get; init; }
    /// <summary>Whether a send could be replayed safely under its message id when this command was accepted.</summary>
    public required bool SendReplayable { get; init; }
    /// <summary>The session id an idempotent creation uses (<c>ses_</c> and the command id's letters and digits).</summary>
    public required string IntendedSessionId { get; init; }
    public long? LastObservedAt { get; init; }
    public required RunnerPhase Phase { get; init; }
    public RunnerReceipt? Receipt { get; init; }
    /// <summary>The first prompt's stable message id, or null for an attach or an empty session.</summary>
    public string? PromptMessageId { get; init; }
    public RunnerTurn? Turn { get; init; }
    /// <summary>The last message this PC sent for the session, for an unguarded stop.</summary>
    public string? LastMessageId { get; init; }
    public RunnerCompletion? Completion { get; init; }
    public bool CompletionAcknowledged { get; init; }
    /// <summary>A report saved but not accepted yet.</summary>
    public RunnerProgress? Progress { get; init; }
    public RunnerProgress? ReportedProgress { get; init; }
    /// <summary><c>command_not_found</c> or <c>command_session_retired</c>: the console no longer takes reports for it.</summary>
    public string? Retirement { get; init; }

    public string CommandId => Command.CommandId;

    public JsonNode ToJson()
    {
        var json = new JsonObject
        {
            ["command"] = Command.ToJson(),
            ["creationReplayable"] = CreationReplayable,
            ["sendReplayable"] = SendReplayable,
            ["intendedSessionId"] = IntendedSessionId,
            ["phase"] = Phase.ToString().ToLowerInvariant(),
            ["completionAcknowledged"] = CompletionAcknowledged,
        };
        json.Optional("lastObservedAt", Value(LastObservedAt));
        json.Optional("receipt", Receipt?.ToJson());
        json.Optional("promptMessageId", Value(PromptMessageId));
        json.Optional("turn", Turn?.ToJson());
        json.Optional("lastMessageId", Value(LastMessageId));
        json.Optional("completion", Completion?.ToJson());
        json.Optional("progress", Progress?.ToJson());
        json.Optional("reportedProgress", ReportedProgress?.ToJson());
        json.Optional("retirement", Value(Retirement));
        return json;
    }

    public static RunnerCommandEntry FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerCommandEntry);
        return new RunnerCommandEntry
        {
            Command = RunnerCommand.FromJson(Required(node, "command", type)),
            CreationReplayable = Bool(node, "creationReplayable", type),
            SendReplayable = Bool(node, "sendReplayable", type),
            IntendedSessionId = Str(node, "intendedSessionId", type),
            LastObservedAt = node.Get("lastObservedAt").AsLong(),
            Phase = Enum.TryParse<RunnerPhase>(Str(node, "phase", type), ignoreCase: true, out var phase) ? phase : throw Missing(type, "phase"),
            Receipt = RunnerReceipt.FromJson(node.Get("receipt")),
            PromptMessageId = node.Str("promptMessageId"),
            Turn = RunnerTurn.FromJson(node.Get("turn")),
            LastMessageId = node.Str("lastMessageId"),
            Completion = node.Get("completion") is JsonObject completion ? RunnerCompletion.FromJson(completion) : null,
            CompletionAcknowledged = Bool(node, "completionAcknowledged", type),
            Progress = RunnerProgress.FromJson(node.Get("progress")),
            ReportedProgress = RunnerProgress.FromJson(node.Get("reportedProgress")),
            Retirement = node.Str("retirement"),
        };
    }
}

public sealed record RunnerRequestEntry
{
    public required RunnerRequest Request { get; init; }
    public required bool SendReplayable { get; init; }
    /// <summary>A send's stable message id, a stop's pinned turn, or an answer's marker that its reply was dispatched.</summary>
    public string? MessageId { get; init; }
    public RunnerTurn? Turn { get; init; }
    public RunnerRequestCompletion? Completion { get; init; }
    public bool CompletionAcknowledged { get; init; }

    public string RequestId => Request.RequestId;

    public JsonNode ToJson()
    {
        var json = new JsonObject
        {
            ["request"] = Request.ToJson(),
            ["sendReplayable"] = SendReplayable,
            ["completionAcknowledged"] = CompletionAcknowledged,
        };
        json.Optional("messageId", Value(MessageId));
        json.Optional("turn", Turn?.ToJson());
        json.Optional("completion", Completion?.ToJson());
        return json;
    }

    public static RunnerRequestEntry FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerRequestEntry);
        return new RunnerRequestEntry
        {
            Request = RunnerRequest.FromJson(Required(node, "request", type)),
            SendReplayable = Bool(node, "sendReplayable", type),
            MessageId = node.Str("messageId"),
            Turn = RunnerTurn.FromJson(node.Get("turn")),
            Completion = node.Get("completion") is JsonObject completion ? RunnerRequestCompletion.FromJson(completion) : null,
            CompletionAcknowledged = Bool(node, "completionAcknowledged", type),
        };
    }
}

public sealed record RunnerJournal(ValueList<RunnerCommandEntry> Commands, ValueList<RunnerRequestEntry> Requests)
{
    public const int MaxCommands = 256;
    public const int MaxRequests = 256;

    public RunnerJournal() : this([], []) { }

    public int Version => 1;

    public JsonNode ToJson() => new JsonObject
    {
        ["version"] = Version,
        ["commands"] = List(Commands, entry => entry.ToJson()),
        ["requests"] = List(Requests, entry => entry.ToJson()),
    };

    public static RunnerJournal FromJson(JsonNode node)
    {
        var version = node.Get("version").AsInt();
        if (version != 1) throw new RunnerJournalException($"version {version?.ToString() ?? "missing"}");
        return new RunnerJournal(Array(node, "commands", nameof(RunnerJournal)).Select(RunnerCommandEntry.FromJson).ToValueList(),
            Array(node, "requests", nameof(RunnerJournal)).Select(RunnerRequestEntry.FromJson).ToValueList());
    }
}

/// <summary>Loads and atomically replaces the journal. A journal that cannot be read is never replaced by an empty one: that would forget which prompts were already sent.</summary>
public interface IRunnerJournalStore
{
    RunnerJournal Load();
    void Save(RunnerJournal journal);
}

public sealed class RunnerJournalException(string detail) : Exception($"The remote session journal could not be read: {detail}");

/// <summary><c>journal.json</c> in a private folder. Writes go to a temporary file that replaces the journal in one rename.</summary>
public sealed class RunnerFileJournal(string directory) : IRunnerJournalStore
{
    public const int MaxBytes = 64 * 1024 * 1024;
    private readonly Lock gate = new();

    public string Directory { get; } = directory;
    public string FilePath => Path.Combine(Directory, "journal.json");

    public RunnerJournal Load()
    {
        lock (gate)
        {
            if (PrivateFile.Read(FilePath, MaxBytes) is not { } data) return new RunnerJournal();
            try
            {
                return RunnerJournal.FromJson(JsonNode.Parse(data) ?? throw new RunnerJournalException("empty"));
            }
            catch (RunnerJournalException)
            {
                throw;
            }
            catch (Exception error) when (error is JsonException or SeyaliException or InvalidOperationException)
            {
                throw new RunnerJournalException(error.Message);
            }
        }
    }

    public void Save(RunnerJournal journal)
    {
        lock (gate) PrivateFile.Write(Encoding.UTF8.GetBytes(Json.Canonical(journal.ToJson())), FilePath);
    }
}

/// <summary>A journal in memory, for tests and previews.</summary>
public sealed class RunnerMemoryJournal(RunnerJournal? journal = null) : IRunnerJournalStore
{
    private readonly Lock gate = new();
    private RunnerJournal stored = journal ?? new RunnerJournal();

    /// <summary>Set to make the next saves fail, as a full disk would.</summary>
    public bool FailSaves { get; set; }

    public RunnerJournal Journal
    {
        get
        {
            lock (gate) return stored;
        }
    }

    public RunnerJournal Load() => Journal;

    public void Save(RunnerJournal journal)
    {
        lock (gate)
        {
            if (FailSaves) throw new RunnerJournalException("save refused");
            stored = journal;
        }
    }
}

/// <summary>
/// Small private files: a folder only the person can open, files only they can read, never through a link. On Windows
/// the folder is under <c>%LOCALAPPDATA%</c>, whose permissions already keep other users out; on Linux and macOS the
/// folder is 0700 and the files 0600. A write goes to a temporary file in the same folder, is flushed to disk and
/// renamed over the old one, so a crash leaves the old file or the new one, never half of either.
/// </summary>
public static class PrivateFile
{
    public static byte[]? Read(string path, int maxBytes)
    {
        FileInfo info;
        try
        {
            info = new FileInfo(path);
            if (!info.Exists) return info.LinkTarget is not null ? throw new RunnerJournalException("not a plain file") : null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new RunnerJournalException(error.Message);
        }
        if (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint) || info.Attributes.HasFlag(FileAttributes.Directory))
            throw new RunnerJournalException("not a plain file");
        if (info.Length > maxBytes) throw new RunnerJournalException("too large");
        try
        {
            return File.ReadAllBytes(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new RunnerJournalException(error.Message);
        }
    }

    public static void Write(byte[] data, string path)
    {
        var directory = Path.GetDirectoryName(path) ?? ".";
        CreateDirectory(directory);
        var temporary = Path.Combine(directory, $".{Path.GetFileName(path)}-{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var stream = new FileStream(temporary, options))
            {
                stream.Write(data);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, path, overwrite: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            try
            {
                File.Delete(temporary);
            }
            catch (Exception cleanup) when (cleanup is IOException or UnauthorizedAccessException)
            {
            }
            throw new RunnerJournalException($"cannot write {Path.GetFileName(path)}: {error.Message}");
        }
    }

    public static void CreateDirectory(string directory)
    {
        if (OperatingSystem.IsWindows())
        {
            System.IO.Directory.CreateDirectory(directory);
            return;
        }
        System.IO.Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }
}

/// <summary>Where one account's journal lives: a SHA-256 of the console, organization, member and runner id, so signing in to another account uses another journal.</summary>
public static class RunnerPartition
{
    public static string Key(string console, string organizationId, string memberId, string runnerId)
    {
        var parts = new JsonArray("seyali-windows", console, organizationId, memberId, runnerId);
        return RunnerSha256.Hex(Encoding.UTF8.GetBytes(parts.ToJsonString()));
    }
}

/// <summary>
/// The folders this PC ever reported, by workspace id, so a command naming a folder that left the sidebar can still find
/// it (and add it back when it is still on disk). Kept beside the journal.
/// </summary>
public sealed class RunnerFolderBook
{
    private readonly string? file;
    private readonly Lock gate = new();
    private readonly Dictionary<string, string> paths = [];

    /// <summary><paramref name="file"/> null keeps the book in memory.</summary>
    public RunnerFolderBook(string? file)
    {
        this.file = file;
        if (file is null) return;
        try
        {
            if (PrivateFile.Read(file, 4 * 1024 * 1024) is { } data && JsonNode.Parse(data) is JsonObject saved)
                foreach (var (id, path) in saved)
                    if (path.AsString() is { } text) paths[id] = text;
        }
        catch (Exception error) when (error is RunnerJournalException or JsonException)
        {
        }
    }

    public string? PathFor(string workspaceId)
    {
        lock (gate) return paths.GetValueOrDefault(workspaceId);
    }

    public void Remember(IEnumerable<string> folders)
    {
        JsonObject snapshot;
        lock (gate)
        {
            var changed = false;
            foreach (var path in folders)
            {
                var id = RunnerWorkspaceId.Make(path);
                if (paths.GetValueOrDefault(id) == path) continue;
                paths[id] = path;
                changed = true;
            }
            if (!changed || file is null) return;
            snapshot = new JsonObject(paths.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)JsonValue.Create(pair.Value))));
        }
        try
        {
            PrivateFile.Write(Encoding.UTF8.GetBytes(Json.Canonical(snapshot)), file);
        }
        catch (RunnerJournalException)
        {
        }
    }
}

/// <summary>
/// A folder's workspace id: <c>ws_</c> and a hash of its path, so the console learns the folder's name but never its
/// path. Windows paths name the same folder whatever their letter case or slashes, so they are hashed in one form.
/// </summary>
public static class RunnerWorkspaceId
{
    public static string Make(string path) => "ws_" + RunnerSha256.Hex(Encoding.UTF8.GetBytes(Canonical(path)))[..24];

    /// <summary>A Windows path (<c>C:\...</c> or <c>\\server\share</c>) with backslashes, no trailing one, in upper case; other paths as they are.</summary>
    public static string Canonical(string path)
    {
        if (!IsWindowsPath(path)) return path;
        var value = path.Replace('/', '\\');
        if (value.Length > 3) value = value.TrimEnd('\\');
        return value.ToUpperInvariant();
    }

    public static bool IsWindowsPath(string path) =>
        path.Length >= 2 && char.IsAsciiLetter(path[0]) && path[1] == ':' || path.StartsWith(@"\\", StringComparison.Ordinal);
}

public static class RunnerSha256
{
    public static string Hex(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
}
