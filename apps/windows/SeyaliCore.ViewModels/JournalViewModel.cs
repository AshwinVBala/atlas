using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Engine;
using SeyaliCore.Platform;

namespace SeyaliCore.ViewModels;

/// <summary>
/// The agent's journal for a workspace, as the engine keeps it in <c>.seyali/journal/</c>: the Journal page's entries
/// and settings, and the "While you were away" card for the open session. Ported from the Mac app's <c>JournalModel</c>.
/// </summary>
public sealed partial class JournalViewModel(EngineController engine, AppSettings settings) : ObservableObject
{
    private readonly HashSet<AgentJournalType> types = [.. AgentJournalText.AllTypes];

    /// <summary>The folder the page shows.</summary>
    [ObservableProperty] public partial string? Folder { get; private set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Days))] public partial IReadOnlyList<AgentJournalEntry> Entries { get; private set; } = [];
    [ObservableProperty] public partial AgentJournalSettings? Settings { get; private set; }
    [ObservableProperty] public partial bool Loading { get; private set; }
    [ObservableProperty] public partial bool ChangingSettings { get; private set; }
    [ObservableProperty] public partial string? Problem { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Days))] public partial string Search { get; set; } = "";
    /// <summary>The entry being edited in place.</summary>
    [ObservableProperty] public partial string? Editing { get; set; }
    /// <summary>Goes up when the type filter changes, so views redraw.</summary>
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Days))] public partial int Revision { get; private set; }
    /// <summary>The catch-up for the open session, until the person closes it or leaves the session.</summary>
    [ObservableProperty] public partial (string Session, AgentJournalCatchUp Card)? CatchUp { get; private set; }

    public IReadOnlySet<AgentJournalType> Types => types;
    public List<AgentJournalDay> Days => AgentJournalTimeline.Days(Entries, types, Search);

    public void ToggleType(AgentJournalType type)
    {
        if (types.Contains(type) && types.Count > 1) types.Remove(type);
        else types.Add(type);
        Revision++;
    }

    public void Reset()
    {
        Folder = null;
        Entries = [];
        Settings = null;
        Problem = null;
        CatchUp = null;
    }

    public async Task LoadAsync(string? folder)
    {
        if (folder is null || engine.Client is not { } client) return;
        if (Folder != folder)
        {
            Entries = [];
            Settings = null;
            Editing = null;
        }
        Folder = folder;
        Loading = true;
        try
        {
            var list = await client.JournalAsync(folder);
            if (Folder != folder) return;
            Entries = list.Entries;
            Settings = list.Settings;
            Problem = null;
        }
        catch (Exception error)
        {
            Problem = $"The journal could not be read: {error.Message}";
        }
        finally
        {
            Loading = false;
        }
    }

    public async Task SaveAsync(AgentJournalEntry entry, string title, string body)
    {
        await UpdateAsync(entry, new AgentJournalUpdate(Title: title, Body: body));
        Editing = null;
    }

    public Task SetAnsweredAsync(AgentJournalEntry entry, bool answered) => UpdateAsync(entry, new AgentJournalUpdate(Resolved: answered));

    private async Task UpdateAsync(AgentJournalEntry entry, AgentJournalUpdate change)
    {
        if (Folder is not { } folder || engine.Client is not { } client) return;
        try
        {
            var updated = await client.UpdateJournalEntryAsync(folder, entry.Id, change);
            Entries = Entries.Select(item => item.Id == entry.Id ? updated : item).ToList();
        }
        catch (Exception error)
        {
            Problem = $"The entry was not saved: {error.Message}";
        }
    }

    public async Task LoadSettingsAsync(string? folder)
    {
        if (folder is null || engine.Client is not { } client) return;
        try
        {
            Settings = await client.JournalSettingsAsync(folder);
            Folder = folder;
        }
        catch (Exception error)
        {
            Problem = $"The journal settings could not be read: {error.Message}";
        }
    }

    public Task SetEnabledAsync(bool enabled) => ChangeAsync(enabled, null);

    public Task SetIncludedInGitAsync(bool included) => ChangeAsync(null, included);

    private async Task ChangeAsync(bool? enabled, bool? git)
    {
        if (Folder is not { } folder || engine.Client is not { } client) return;
        ChangingSettings = true;
        try
        {
            Settings = await client.SetJournalSettingsAsync(folder, enabled, git);
            Problem = null;
        }
        catch (Exception error)
        {
            Problem = $"The journal setting was not changed: {error.Message}";
        }
        finally
        {
            ChangingSettings = false;
        }
    }

    /// <summary>
    /// Builds the card for a session the person opens: what the agent wrote since they last looked at it on this PC,
    /// such as work done from the iPhone or by an Automation. Opening it counts as looking, unless the session runs in
    /// the cloud, where its work can't be seen yet.
    /// </summary>
    public async Task OpenedAsync(string? session, string? folder, bool heldInCloud)
    {
        if (session is null || folder is null)
        {
            CatchUp = null;
            return;
        }
        if (CatchUp?.Session != session) CatchUp = null;
        await ShowAsync(session, folder, markSeen: !heldInCloud);
    }

    /// <summary>The person watched the session reach a stop, so what it wrote so far is seen.</summary>
    public void Watched(string session) => settings.SetJournalSeen(session, DateTimeOffset.UtcNow);

    /// <summary>A session came back from the cloud: show what it did there, since the person last saw it on this PC.</summary>
    public Task ReturnedAsync(string session, string folder) => ShowAsync(session, folder, markSeen: true);

    private async Task ShowAsync(string session, string folder, bool markSeen)
    {
        if (engine.Client is not { } client) return;
        var since = settings.JournalSeen(session);
        if (markSeen) settings.SetJournalSeen(session, DateTimeOffset.UtcNow);
        AgentJournalList list;
        try
        {
            list = await client.JournalAsync(folder, since: since, session: session);
        }
        catch (Exception)
        {
            return;
        }
        var card = AgentJournalCatchUp.Build(list.Entries, since ?? DateTimeOffset.MinValue, session);
        if (!card.IsEmpty) CatchUp = (session, card);
    }

    public void DismissCatchUp()
    {
        if (CatchUp is { } shown) settings.SetJournalSeen(shown.Session, DateTimeOffset.UtcNow);
        CatchUp = null;
    }
}
