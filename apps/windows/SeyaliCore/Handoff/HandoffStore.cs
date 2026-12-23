using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Remote;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Handoff;

/// <summary>
/// What the PC keeps for cloud handoff in <c>%LOCALAPPDATA%\Seyali Agent\handoff\&lt;account&gt;</c>: file hashes per folder
/// so unchanged files are not read again, each session's newest committed manifest for delta checkpoints, the PC's own
/// session exports before a return replaces them (7 days), and how far each return got so "Try again" resumes where it
/// stopped. <c>root</c> null keeps everything in memory. Ported from the Mac app's <c>HandoffStore.swift</c>.
/// </summary>
public sealed class HandoffStore(string? root)
{
    public static readonly TimeSpan ExportRetention = TimeSpan.FromDays(7);

    /// <summary>A file's hash, valid while its size, modification time, inode and mode are unchanged.</summary>
    public sealed record CachedHash(long Size, long Modified, ulong Inode, int Mode, string Sha256)
    {
        public JsonNode ToJson() => new JsonObject { ["size"] = Size, ["modified"] = Modified, ["inode"] = Inode, ["mode"] = Mode, ["sha256"] = Sha256 };

        public static CachedHash FromJson(JsonNode? node) =>
            new(Long(node, "size", nameof(CachedHash)), Long(node, "modified", nameof(CachedHash)), (ulong)(node.Get("inode").AsLong() ?? 0),
                Int(node, "mode", nameof(CachedHash)), Str(node, "sha256", nameof(CachedHash)));
    }

    /// <summary>The newest checkpoint the console committed for a session: the base of the next delta.</summary>
    public sealed record Committed(string HandoffId, string CheckpointId, string SessionSha256, long StepAt, long CommittedAt, long Bytes, bool Git,
        ValueList<string> Ignores, ValueList<HandoffEntry> Entries)
    {
        public JsonNode ToJson() => new JsonObject
        {
            ["handoffId"] = HandoffId, ["checkpointId"] = CheckpointId, ["sessionSha256"] = SessionSha256, ["stepAt"] = StepAt, ["committedAt"] = CommittedAt,
            ["bytes"] = Bytes, ["git"] = Git, ["ignores"] = Strings(Ignores), ["entries"] = List(Entries, entry => entry.ToJson()),
        };

        public static Committed FromJson(JsonNode node)
        {
            const string type = nameof(Committed);
            return new Committed(Str(node, "handoffId", type), Str(node, "checkpointId", type), Str(node, "sessionSha256", type), Long(node, "stepAt", type),
                Long(node, "committedAt", type), Long(node, "bytes", type), Bool(node, "git", type), StringList(node, "ignores"),
                Items(node, "entries").Select(HandoffEntry.FromJson).ToValueList());
        }
    }

    /// <summary>How far a return got. Each step is done once; a retry skips the ones already done.</summary>
    public sealed record ReturnProgress
    {
        public bool FilesApplied { get; init; }
        public ValueList<HandoffConflict> Conflicts { get; init; } = [];
        public int Changed { get; init; }
        public bool SessionReplaced { get; init; }
        public bool Resumed { get; init; }

        public JsonNode ToJson() => new JsonObject
        {
            ["filesApplied"] = FilesApplied,
            ["conflicts"] = List(Conflicts, conflict => { var json = new JsonObject { ["path"] = conflict.Path }; json.Optional("cloudCopy", Value(conflict.CloudCopy)); return json; }),
            ["changed"] = Changed,
            ["sessionReplaced"] = SessionReplaced,
            ["resumed"] = Resumed,
        };

        public static ReturnProgress FromJson(JsonNode node) => new()
        {
            FilesApplied = node.Get("filesApplied").AsBool() ?? false,
            Conflicts = Items(node, "conflicts").Select(item => new HandoffConflict(Str(item, "path", nameof(HandoffConflict)), item.Str("cloudCopy"))).ToValueList(),
            Changed = node.Get("changed").AsInt() ?? 0,
            SessionReplaced = node.Get("sessionReplaced").AsBool() ?? false,
            Resumed = node.Get("resumed").AsBool() ?? false,
        };
    }

    private readonly Lock gate = new();
    private readonly Dictionary<string, Dictionary<string, CachedHash>> hashes = [];
    private readonly Dictionary<string, Committed?> committed = [];
    private readonly Dictionary<string, ReturnProgress?> progress = [];
    private readonly Dictionary<string, byte[]> exports = [];

    public string? Root { get; } = root;

    // Hashes

    public Dictionary<string, CachedHash> Hashes(string folder)
    {
        lock (gate)
        {
            if (hashes.TryGetValue(folder, out var cached)) return new Dictionary<string, CachedHash>(cached);
            var loaded = new Dictionary<string, CachedHash>();
            if (Read(Location("hashes", Key(folder))) is JsonObject table)
                foreach (var (path, value) in table)
                    loaded[path] = CachedHash.FromJson(value);
            hashes[folder] = loaded;
            return new Dictionary<string, CachedHash>(loaded);
        }
    }

    public void SaveHashes(IReadOnlyDictionary<string, CachedHash> table, string folder)
    {
        lock (gate) hashes[folder] = new Dictionary<string, CachedHash>(table);
        Write(new JsonObject(table.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)pair.Value.ToJson()))), Location("hashes", Key(folder)));
    }

    // Committed checkpoints

    public Committed? CommittedFor(string workspaceId, string sessionId)
    {
        var name = Key(workspaceId + "\n" + sessionId);
        lock (gate)
        {
            if (committed.TryGetValue(name, out var cached)) return cached;
            Committed? loaded = null;
            try
            {
                if (Read(Location("checkpoints", name)) is JsonObject node) loaded = Committed.FromJson(node);
            }
            catch (SeyaliException)
            {
            }
            committed[name] = loaded;
            return loaded;
        }
    }

    public void SetCommitted(Committed? value, string workspaceId, string sessionId)
    {
        var name = Key(workspaceId + "\n" + sessionId);
        lock (gate) committed[name] = value;
        if (value is not null) Write(value.ToJson(), Location("checkpoints", name));
        else Delete(Location("checkpoints", name));
    }

    // Returns

    public ReturnProgress Progress(string handoffId)
    {
        lock (gate)
        {
            if (progress.TryGetValue(handoffId, out var cached) && cached is not null) return cached;
            var loaded = Read(Location("returns", Key(handoffId))) is JsonObject node ? ReturnProgress.FromJson(node) : new ReturnProgress();
            progress[handoffId] = loaded;
            return loaded;
        }
    }

    public void SetProgress(ReturnProgress? value, string handoffId)
    {
        lock (gate) progress[handoffId] = value;
        if (value is not null) Write(value.ToJson(), Location("returns", Key(handoffId)));
        else Delete(Location("returns", Key(handoffId)));
    }

    // The PC's own exports

    /// <summary>Keeps the PC's copy of a session before a return replaces it, and deletes copies older than 7 days. Returns the file, or null when kept in memory.</summary>
    public string? KeepExport(byte[] data, string sessionId, DateTimeOffset? now = null)
    {
        var at = now ?? DateTimeOffset.UtcNow;
        var name = $"{new string(sessionId.Where(c => char.IsLetterOrDigit(c) || c == '_').ToArray())}-{at.ToUnixTimeMilliseconds()}.json";
        if (Root is null)
        {
            lock (gate) exports[name] = data;
            return null;
        }
        var file = Path.Combine(Root, "exports", name);
        try
        {
            PrivateFile.Write(data, file);
        }
        catch (RunnerJournalException)
        {
            return null;
        }
        PruneExports(at);
        return file;
    }

    /// <summary>Copies kept in memory (tests).</summary>
    public IReadOnlyDictionary<string, byte[]> KeptExports
    {
        get
        {
            lock (gate) return new Dictionary<string, byte[]>(exports);
        }
    }

    public void PruneExports(DateTimeOffset? now = null)
    {
        if (Root is null) return;
        var directory = Path.Combine(Root, "exports");
        if (!Directory.Exists(directory)) return;
        var at = now ?? DateTimeOffset.UtcNow;
        foreach (var file in Directory.EnumerateFiles(directory))
        {
            try
            {
                if (at - File.GetLastWriteTimeUtc(file) > ExportRetention) File.Delete(file);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
            }
        }
    }

    // Files

    private static string Key(string text) => RunnerSha256.Hex(Encoding.UTF8.GetBytes(text))[..32];

    private string? Location(string folder, string name) => Root is null ? null : Path.Combine(Root, folder, name + ".json");

    private static JsonNode? Read(string? file)
    {
        if (file is null) return null;
        try
        {
            return PrivateFile.Read(file, 256 * 1024 * 1024) is { } data ? Json.Parse(data) : null;
        }
        catch (RunnerJournalException)
        {
            return null;
        }
    }

    private static void Write(JsonNode value, string? file)
    {
        if (file is null) return;
        try
        {
            PrivateFile.Write(Encoding.UTF8.GetBytes(value.ToJsonString()), file);
        }
        catch (RunnerJournalException)
        {
        }
    }

    private static void Delete(string? file)
    {
        if (file is null) return;
        try
        {
            File.Delete(file);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
        }
    }
}
