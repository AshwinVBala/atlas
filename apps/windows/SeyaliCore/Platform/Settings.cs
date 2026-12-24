using System.Text.Json;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Platform;

/// <summary>Preferences as JSON values by key. A value IT sets by policy is managed: it wins and cannot be changed in the app.</summary>
public interface ISettingsStore
{
    JsonNode? Get(string key);
    void Set(string key, JsonNode? value);
    bool IsManaged(string key);
}

/// <summary>Preferences in one JSON file, written atomically. Managed values come from the caller (the Windows app reads them from the registry's policy keys).</summary>
public sealed class JsonFileSettingsStore : ISettingsStore
{
    private readonly string file;
    private readonly IReadOnlyDictionary<string, string> managed;
    private readonly JsonObject values;
    private readonly Lock gate = new();

    public JsonFileSettingsStore(string file, IReadOnlyDictionary<string, string>? managed = null)
    {
        this.file = file;
        this.managed = managed ?? new Dictionary<string, string>();
        values = Load(file);
    }

    private static JsonObject Load(string file)
    {
        try
        {
            return File.Exists(file) ? JsonNode.Parse(File.ReadAllText(file)) as JsonObject ?? [] : [];
        }
        catch (Exception error) when (error is IOException or JsonException or UnauthorizedAccessException)
        {
            return [];
        }
    }

    public JsonNode? Get(string key)
    {
        if (managed.TryGetValue(key, out var forced)) return JsonValue.Create(forced);
        lock (gate) return values.TryGetPropertyValue(key, out var value) ? value?.DeepClone() : null;
    }

    public void Set(string key, JsonNode? value)
    {
        lock (gate)
        {
            if (value is null) values.Remove(key);
            else values[key] = value.DeepClone();
            Directory.CreateDirectory(Path.GetDirectoryName(file) ?? ".");
            var temporary = file + ".tmp";
            File.WriteAllText(temporary, values.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
            File.Move(temporary, file, overwrite: true);
        }
    }

    public bool IsManaged(string key) => managed.ContainsKey(key);
}

public sealed class MemorySettingsStore(IReadOnlyDictionary<string, string>? managed = null) : ISettingsStore
{
    private readonly Dictionary<string, JsonNode> values = [];
    private readonly IReadOnlyDictionary<string, string> managed = managed ?? new Dictionary<string, string>();

    public JsonNode? Get(string key) => managed.TryGetValue(key, out var forced) ? JsonValue.Create(forced) : values.GetValueOrDefault(key)?.DeepClone();

    public void Set(string key, JsonNode? value)
    {
        if (value is null) values.Remove(key);
        else values[key] = value.DeepClone();
    }

    public bool IsManaged(string key) => managed.ContainsKey(key);
}

/// <summary>The signed-in member and organization, kept between launches.</summary>
public sealed record SavedAccount(ConsoleUser User, ConsoleOrganization Organization);

/// <summary>The app's preferences, with the same keys as the Mac app's defaults domain.</summary>
public sealed class AppSettings(ISettingsStore store)
{
    public const string ConsoleUrlKey = "ConsoleURL";
    private const string SignedInConsoleKey = "SignedInConsole";
    private const string AccountKey = "Account";
    private const string CurrentFolderKey = "CurrentFolder";
    private const string WorkspacesKey = "Workspaces";
    private const string ExpandedWorkspacesKey = "ExpandedWorkspaces";
    private const string LastModelKey = "LastModel";
    private const string RunnerIdKey = "RemoteRunnerID";
    private const string RemoteAccessKey = "RemoteAccess";
    private const string RemoteLastConnectedKey = "RemoteLastConnected";
    private const string HandoffKey = "CloudHandoff";
    private const string JournalSeenKey = "JournalSeen";
    /// <summary>Sessions whose last look is kept, newest first.</summary>
    public const int JournalSeenLimit = 500;

    public ISettingsStore Store { get; } = store;

    /// <summary>True when the <c>ConsoleURL</c> policy sets the console address.</summary>
    public bool ConsoleUrlIsManaged => Store.IsManaged(ConsoleUrlKey);

    /// <summary>The policy's console, else the one the last sign-in came from or the person chose, else the public console.</summary>
    public ConsoleSettings Console => new(Store, ConsoleUrlKey);

    /// <summary>Before 2026-12 the app saved the typed address under <c>ConsoleURL</c>; the first launch after the update keeps it, or the console the app was signed in to, as the remembered console.</summary>
    public void MigrateConsole() => Console.Migrate(SignedInConsole);

    /// <summary>The console the saved key belongs to.</summary>
    public Uri? SignedInConsole
    {
        get => Store.Get(SignedInConsoleKey).AsString() is { } text && Uri.TryCreate(text, UriKind.Absolute, out var url) ? url : null;
        set => Store.Set(SignedInConsoleKey, value is null ? null : ConsoleAddress.Origin(value));
    }

    public SavedAccount? Account
    {
        get => Json.Decode<SavedAccount>(Store.Get(AccountKey));
        set => Store.Set(AccountKey, value is null ? null : JsonSerializer.SerializeToNode(value, Json.Options));
    }

    public WorkspaceList LoadWorkspaces(string home)
    {
        var paths = Strings(WorkspacesKey);
        var active = Store.Get(CurrentFolderKey).AsString();
        if (paths is null)
        {
            var list = active is null ? new WorkspaceList(home: home) : WorkspaceList.Migrated([], active, home);
            SaveWorkspaces(list);
            return list;
        }
        return new WorkspaceList(paths, Strings(ExpandedWorkspacesKey) ?? [], active, home);
    }

    public void SaveWorkspaces(WorkspaceList list)
    {
        Store.Set(WorkspacesKey, new JsonArray(list.Paths.Select(path => (JsonNode)path).ToArray()));
        Store.Set(ExpandedWorkspacesKey, new JsonArray(list.Expanded.Select(path => (JsonNode)path).ToArray()));
        Store.Set(CurrentFolderKey, list.Active);
    }

    /// <summary>The model this person last picked in the model picker.</summary>
    public string? LastModel(string? userID) => string.IsNullOrEmpty(userID) ? null : Store.Get($"{LastModelKey}.{userID}").AsString();

    public void SetLastModel(string modelID, string? userID)
    {
        if (!string.IsNullOrEmpty(userID)) Store.Set($"{LastModelKey}.{userID}", modelID);
    }

    /// <summary>This PC's id as a remote-session computer: made once and kept, so the phone knows it across launches.</summary>
    public string RunnerId
    {
        get
        {
            if (Store.Get(RunnerIdKey).AsString() is { Length: >= 8 } saved) return saved;
            var made = Remote.RunnerRegistration.NewRunnerId();
            Store.Set(RunnerIdKey, made);
            return made;
        }
        set => Store.Set(RunnerIdKey, value);
    }

    /// <summary>What the person lets their phone reach on this PC, per console and organization. Null until they choose.</summary>
    public string? RemoteAccess(Uri console, string organization) => Store.Get($"{RemoteAccessKey}.{ConsoleAddress.Origin(console)}.{organization}").AsString();

    public void SetRemoteAccess(string access, Uri console, string organization) => Store.Set($"{RemoteAccessKey}.{ConsoleAddress.Origin(console)}.{organization}", access);

    /// <summary>When the console last answered this PC, for Settings.</summary>
    public DateTimeOffset? RemoteLastConnected
    {
        get => Store.Get(RemoteLastConnectedKey).AsLong() is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null;
        set => Store.Set(RemoteLastConnectedKey, value is null ? null : JsonValue.Create(value.Value.ToUnixTimeMilliseconds()));
    }

    /// <summary>Whether sessions continue in the cloud when this PC goes away, per console, organization and member. Null until they choose.</summary>
    public bool? CloudHandoff(Uri console, string organization, string member) => Store.Get($"{HandoffKey}.{ConsoleAddress.Origin(console)}.{organization}.{member}").AsBool();

    public void SetCloudHandoff(bool enabled, Uri console, string organization, string member) =>
        Store.Set($"{HandoffKey}.{ConsoleAddress.Origin(console)}.{organization}.{member}", enabled);

    /// <summary>When the person last looked at a session on this PC, so the catch-up shows only what the agent wrote since. Null for a session never seen here.</summary>
    public DateTimeOffset? JournalSeen(string session) =>
        Store.Get(JournalSeenKey)?[session].AsLong() is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null;

    public void SetJournalSeen(string session, DateTimeOffset at)
    {
        var times = Store.Get(JournalSeenKey) as JsonObject ?? new JsonObject();
        times[session] = at.ToUnixTimeMilliseconds();
        if (times.Count > JournalSeenLimit)
        {
            var oldest = times.OrderBy(item => item.Value.AsLong() ?? 0).Take(times.Count - JournalSeenLimit).Select(item => item.Key).ToList();
            foreach (var key in oldest) times.Remove(key);
        }
        Store.Set(JournalSeenKey, times);
    }

    private List<string>? Strings(string key) => Store.Get(key) is JsonArray array ? array.Select(item => item.AsString()).OfType<string>().ToList() : null;
}
