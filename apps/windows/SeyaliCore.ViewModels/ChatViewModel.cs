using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.ViewModels;

/// <summary>
/// The workspaces (folders) in the sidebar with their sessions, the open transcript, the composer and pending
/// permission requests. Ported from the Mac app's <c>ChatModel</c>.
/// </summary>
public sealed partial class ChatViewModel : ObservableObject
{
    private readonly AppEnvironment env;
    private readonly EngineController engine;
    private readonly ImagePreparer images;
    private Func<IReadOnlyList<ModelOption>> modelSource = () => [];
    private CancellationTokenSource? listening;
    private int connectedGeneration = -1;
    private CancellationTokenSource? sessionRefresh;
    private readonly HashSet<string> pendingRefresh = [];
    private readonly Dictionary<string, List<EngineSession>> sessionsByWorkspace = [];
    private HashSet<string> missingWorkspaces = [];
    private ComposerCatalog composerCatalog = ComposerCatalog.Empty;
    private ComposerEdit? pendingEdit;
    private readonly LatestSearch<List<EngineFileEntry>> fileSearch = new();
    private IReadOnlyList<EngineFileEntry> foundFiles = [];

    /// <summary>The app's own <c>/</c> actions. An engine command with the same name wins.</summary>
    public static IReadOnlyList<ComposerAction> ComposerActions { get; } = [new("new", "Start a new session"), new("model", "Choose the model")];
    private readonly ModelChoice modelChoice = new();

    public ChatViewModel(AppEnvironment env, EngineController engine)
    {
        this.env = env;
        this.engine = engine;
        images = new ImagePreparer(env.ImageCodec);
        Attachments.CollectionChanged += (_, _) => ComposerChanged();
    }

    /// <summary>Every folder the person added, which ones are expanded, and the active one.</summary>
    [ObservableProperty] public partial WorkspaceList WorkspaceList { get; private set; } = new();
    [ObservableProperty] public partial string? SelectedSessionID { get; private set; }
    [ObservableProperty] public partial Transcript? Transcript { get; private set; }
    [ObservableProperty] public partial bool LoadingTranscript { get; private set; }
    [ObservableProperty] public partial IReadOnlyList<EngineModel> EngineModels { get; private set; } = [];
    [ObservableProperty, NotifyPropertyChangedFor(nameof(CanSend), nameof(SendMode), nameof(SendHelp))] public partial string Draft { get; set; } = "";
    [ObservableProperty, NotifyPropertyChangedFor(nameof(CanSend), nameof(SendHelp))] public partial int PreparingImages { get; private set; }
    /// <summary>Why an image was not attached, until the person dismisses it or attaches again.</summary>
    [ObservableProperty] public partial string? AttachmentProblem { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(CanSend), nameof(SendHelp))] public partial bool Sending { get; private set; }
    /// <summary>A notice above the conversation (P11): the conversation stays in place.</summary>
    [ObservableProperty] public partial string? Notice { get; set; }
    /// <summary>Goes up to put the cursor in the composer, e.g. after a suggestion fills it.</summary>
    [ObservableProperty] public partial int FocusRequest { get; private set; }
    [ObservableProperty] public partial PermissionRequest? ActivePermission { get; private set; }
    /// <summary>Goes up when a menu choice changed the draft and the caret should go to <see cref="CaretPosition"/>.</summary>
    [ObservableProperty] public partial int CaretRequest { get; private set; }
    public int CaretPosition { get; private set; }
    /// <summary>Goes up when <c>/model</c> asks for the model picker.</summary>
    [ObservableProperty] public partial int ModelPickerRequest { get; private set; }

    /// <summary>The draft and the files, agents and skills picked into it from the menus; <see cref="Draft"/> is its text.</summary>
    public ComposerDraft Composer { get; private set; } = new();
    /// <summary>The <c>/</c> or <c>@</c> menu while it is open. <c>Menu</c> is raised whenever it changes.</summary>
    public ComposerMenu Menu { get; } = new();
    /// <summary>What the menus offer in the active folder.</summary>
    public ComposerCatalog Catalog => composerCatalog;

    /// <summary>Images attached to the draft, ready to send.</summary>
    public ObservableCollection<ComposerImage> Attachments { get; } = [];
    /// <summary>Every pending request the engine is waiting on, across sessions.</summary>
    public ObservableCollection<PermissionRequest> Permissions { get; } = [];
    /// <summary>The rows of the conversation, updated in place so only changed rows redraw.</summary>
    public ObservableCollection<TurnViewModel> Turns { get; } = [];
    public ObservableCollection<SidebarItem> SidebarItems { get; } = [];

    /// <summary>The signed-in person, whose last model pick is remembered.</summary>
    public string? UserID { get; set; }
    /// <summary>Told when the folder list changes and when the engine says a session list may have changed (for the phone).</summary>
    public event Action? WorkspacesChanged;
    public event Action? SessionsChanged;
    /// <summary>Every engine event, for cloud handoff.</summary>
    public event Action<EngineEvent>? EngineEventReceived;
    /// <summary>Told when the person deletes a session, so its cloud copy is discarded too.</summary>
    public event Action<EngineSession, string?>? SessionDeleted;
    /// <summary>True while a session belongs to the cloud: this PC must not prompt it.</summary>
    public Func<string, bool> IsHeldInCloud { get; set; } = _ => false;
    /// <summary>Where a session the cloud holds is, in words, for the sidebar: "Running in the cloud".</summary>
    public Func<string, string?> CloudLabel { get; set; } = _ => null;
    public Func<EngineModelRef?, string?> ModelLabel { get; set; } = model => model?.Id;

    public IReadOnlyList<string> Workspaces => WorkspaceList.Paths;
    /// <summary>The active workspace: the folder the agent works in and new sessions start in.</summary>
    public string? Folder => WorkspaceList.Active;
    public string? FolderName => Folder is null ? null : WorkspacePath.DisplayName(Folder);
    public IReadOnlyList<EngineSession> Sessions => Folder is null ? [] : sessionsByWorkspace.GetValueOrDefault(Folder) ?? [];
    public IReadOnlyList<EngineSession> SessionsIn(string workspace) => sessionsByWorkspace.GetValueOrDefault(workspace) ?? [];
    public IReadOnlyList<ModelOption> ModelOptions => modelSource();
    public IReadOnlySet<string> CommandNames => composerCatalog.CommandNames;
    public string? SelectedModelID => modelChoice.SelectedID;
    public ModelOption? SelectedModel => modelChoice.SelectedID is { } id ? ModelOptions.FirstOrDefault(option => option.Id == id) : null;
    public string ModelPillLabel => ModelOptions.Count == 0 ? "No models available" : SelectedModel?.ShortName ?? "Select model";

    public EngineSession? SelectedSession
    {
        get
        {
            if (SelectedSessionID is not { } id) return null;
            return Sessions.FirstOrDefault(session => session.Id == id)
                ?? sessionsByWorkspace.Values.SelectMany(list => list).FirstOrDefault(session => session.Id == id);
        }
    }

    public string Title => SelectedSession?.DisplayTitle ?? "New session";
    public bool IsRunning => Transcript?.Running ?? false;
    public bool IsMissing(string workspace) => missingWorkspaces.Contains(workspace);
    public bool IsExpanded(string workspace) => WorkspaceList.IsExpanded(workspace);
    /// <summary>The home screen shows for a new session; the conversation once there is something in it.</summary>
    public bool ShowsConversation => LoadingTranscript || Transcript is { } transcript && (transcript.Messages.Count > 0 || transcript.Running);

    public void Attach(Func<IReadOnlyList<ModelOption>> models)
    {
        modelSource = models;
        RefreshModelChoice();
    }

    public void Reset()
    {
        listening?.Cancel();
        listening = null;
        connectedGeneration = -1;
        sessionRefresh?.Cancel();
        pendingRefresh.Clear();
        WorkspaceList = new WorkspaceList();
        sessionsByWorkspace.Clear();
        missingWorkspaces = [];
        SelectedSessionID = null;
        SetTranscript(null);
        Permissions.Clear();
        EngineModels = [];
        composerCatalog = ComposerCatalog.Empty;
        modelChoice.Release();
        ClearComposer();
        Attachments.Clear();
        AttachmentProblem = null;
        Notice = null;
        UserID = null;
        RebuildSidebar();
        ComposerChanged();
    }

    // Engine connection

    /// <summary>Called when the engine (re)starts: reconnect the event stream and reload what is on screen.</summary>
    public async Task EngineChangedAsync()
    {
        if (engine.Client is not { } client || engine.Generation == connectedGeneration) return;
        connectedGeneration = engine.Generation;
        listening?.Cancel();
        listening = new CancellationTokenSource();
        _ = ListenAsync(client, listening.Token);
        await RefreshAllSessionsAsync();
        await RefreshModelsAsync();
        await RefreshCommandsAsync();
        if (SelectedSessionID is { } id) await ReloadTranscriptAsync(id);
    }

    private async Task ListenAsync(EngineClient client, CancellationToken token)
    {
        using var stream = Http.SseConnection.StreamingClient(env.LoopbackHandler());
        while (!token.IsCancellationRequested)
        {
            try
            {
                await foreach (var e in client.EventsAsync(stream, token))
                    Handle(e);
            }
            catch (Exception) when (!token.IsCancellationRequested)
            {
            }
            catch (OperationCanceledException)
            {
                return;
            }
            if (token.IsCancellationRequested) return;
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(1), token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            if (engine.Client?.BaseUrl != client.BaseUrl) return;
            if (SelectedSessionID is { } id) await ReloadTranscriptAsync(id);
        }
    }

    /// <summary>Applies one engine event. Public so tests and the remote runner can feed events.</summary>
    public void Handle(EngineEvent e)
    {
        if (e.Type == "server.connected") return;
        EngineEventReceived?.Invoke(e);
        if (Transcript is { } current && current.Apply(e)) TranscriptChanged();
        switch (e.Type)
        {
            case "permission.asked":
                if (e.Permission is { } request && Permissions.All(item => item.Id != request.Id))
                {
                    Permissions.Add(request);
                    if (request.SessionID != SelectedSessionID)
                        env.Notifier.RequestAttention("Seyali Agent needs your approval", $"{request.Title} in another session.");
                    PermissionsChanged();
                }
                break;
            case "permission.replied":
                if (e.Data.Str("requestID") is { } requestID) RemovePermissions(item => item.Id == requestID);
                break;
            case "session.execution.succeeded" or "session.execution.failed" or "session.execution.interrupted":
                if (e.SessionID is { } sessionID) RemovePermissions(item => item.SessionID == sessionID);
                break;
        }
        if (e.ChangesSessionList)
        {
            ScheduleSessionRefresh(e);
            SessionsChanged?.Invoke();
        }
        if (e.ChangesModels) _ = RefreshModelsAsync();
        if (e.ChangesComposerCatalog && (e.Directory is null || e.Directory == Folder)) _ = RefreshCommandsAsync();
    }

    /// <summary>Refreshes the sessions of the workspace the event happened in, a moment later so a burst of events loads once.</summary>
    private void ScheduleSessionRefresh(EngineEvent e)
    {
        var directory = e.Directory ?? e.Data.Get("location").Str("directory");
        if (directory is not null)
        {
            if (WorkspaceList.WorkspaceContaining(directory) is not { } workspace) return;
            pendingRefresh.Add(workspace);
        }
        else if (e.SessionID is { } id && WorkspaceOfSession(id) is { } owner)
        {
            pendingRefresh.Add(owner);
        }
        else
        {
            pendingRefresh.UnionWith(WorkspacesToLoad);
        }
        sessionRefresh?.Cancel();
        var token = (sessionRefresh = new CancellationTokenSource()).Token;
        _ = FlushSessionRefreshAsync(token);
    }

    private async Task FlushSessionRefreshAsync(CancellationToken token)
    {
        try
        {
            await Task.Delay(300, token);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        var targets = pendingRefresh.ToHashSet();
        pendingRefresh.Clear();
        foreach (var path in WorkspacesToLoad.Where(targets.Contains).ToList()) await RefreshSessionsAsync(path);
    }

    // Workspaces

    /// <summary>Reads the saved workspaces when the person signs in. An active folder that is gone is not used.</summary>
    public async Task LoadWorkspacesAsync()
    {
        var list = env.Settings.LoadWorkspaces(env.Paths.HomeDirectory);
        missingWorkspaces = Missing(list.Paths);
        if (list.Active is { } active && missingWorkspaces.Contains(active)) list.Activate(null);
        Save(list);
        sessionsByWorkspace.Clear();
        SelectedSessionID = null;
        SetTranscript(null);
        RebuildSidebar();
        await RefreshAllSessionsAsync();
        await RefreshModelsAsync();
    }

    /// <summary>Asks for a folder. A new one joins the end of the list; either way it becomes the active workspace.</summary>
    [RelayCommand]
    public async Task AddWorkspaceAsync()
    {
        var path = await env.Dialogs.PickFolderAsync("Choose a folder for Seyali Agent. The agent can read and change files in it.", null);
        if (path is not null) await AddFolderAsync(path);
    }

    /// <summary>Adds <paramref name="path"/> to the list if it is new and makes it the active workspace.</summary>
    public async Task AddFolderAsync(string path)
    {
        var previous = Folder;
        var list = WorkspaceList.Copy();
        var added = list.Add(path, env.Paths.HomeDirectory);
        Save(list);
        missingWorkspaces.Remove(added);
        if (Folder != previous) await ActiveChangedAsync();
        else await RefreshSessionsAsync(added);
    }

    /// <summary>Makes a listed workspace the one the agent works in. A folder that is gone asks to be located instead.</summary>
    public async Task ActivateAsync(string path)
    {
        if (!WorkspaceList.Contains(path)) return;
        if (IsMissing(path))
        {
            await LocateAsync(path);
            return;
        }
        var previous = Folder;
        var wasExpanded = IsExpanded(path);
        var list = WorkspaceList.Copy();
        list.Activate(path);
        Save(list);
        if (Folder != previous) await ActiveChangedAsync();
        else if (!wasExpanded || !sessionsByWorkspace.ContainsKey(path)) await RefreshSessionsAsync(path);
    }

    public async Task ToggleExpandedAsync(string path)
    {
        var list = WorkspaceList.Copy();
        list.ToggleExpanded(path);
        Save(list);
        RebuildSidebar();
        if (list.IsExpanded(path) && !IsMissing(path)) await RefreshSessionsAsync(path);
    }

    /// <summary>Takes a folder off the sidebar. Its files and its sessions stay; adding it again shows them.</summary>
    public async Task RemoveWorkspaceAsync(string path)
    {
        var previous = Folder;
        var missing = missingWorkspaces;
        var list = WorkspaceList.Copy();
        list.Remove(path, candidate => !missing.Contains(candidate));
        Save(list);
        sessionsByWorkspace.Remove(path);
        missingWorkspaces.Remove(path);
        RebuildSidebar();
        if (Folder != previous) await ActiveChangedAsync();
    }

    /// <summary>Asks where a folder that is gone moved to, and lists it there.</summary>
    public async Task LocateAsync(string path)
    {
        var chosen = await env.Dialogs.PickFolderAsync($"{WorkspacePath.DisplayName(path)} is no longer at {path}. Choose where it is now.", NearestExistingFolder(path));
        if (chosen is null) return;
        var previous = Folder;
        var list = WorkspaceList.Copy();
        var located = list.Relocate(path, chosen, env.Paths.HomeDirectory);
        Save(list);
        sessionsByWorkspace.Remove(path);
        missingWorkspaces = Missing(list.Paths);
        RebuildSidebar();
        if (Folder != previous) await ActiveChangedAsync();
        else if (list.IsExpanded(located)) await RefreshSessionsAsync(located);
    }

    /// <summary>Starts a new session in <paramref name="workspace"/>, making it the active one.</summary>
    public async Task NewSessionInAsync(string workspace)
    {
        await ActivateAsync(workspace);
        if (Folder == workspace) NewSession();
    }

    /// <summary>Opens a session from the sidebar. A session of another workspace makes that workspace active first.</summary>
    public async Task OpenAsync(string sessionID, string workspace)
    {
        if (workspace != Folder)
        {
            await ActivateAsync(workspace);
            if (Folder != workspace) return;
        }
        await SelectAsync(sessionID);
    }

    public void ShowInExplorer(string workspace) => env.Dialogs.ShowInExplorer(workspace);

    /// <summary>Marks folders that were moved or deleted since the last look, and loads the ones that came back. The app calls it when its window is activated.</summary>
    public async Task CheckWorkspacesOnDiskAsync()
    {
        var missing = Missing(Workspaces);
        if (missing.SetEquals(missingWorkspaces)) return;
        var returned = missingWorkspaces.Except(missing).ToHashSet();
        missingWorkspaces = missing;
        RebuildSidebar();
        foreach (var path in WorkspacesToLoad.Where(returned.Contains).ToList()) await RefreshSessionsAsync(path);
    }

    /// <summary>The open session and the composer belong to the active workspace: start over in the new one.</summary>
    private async Task ActiveChangedAsync()
    {
        SelectedSessionID = null;
        SetTranscript(null);
        modelChoice.Release();
        RefreshModelChoice();
        RebuildSidebar();
        if (Folder is { } active) await RefreshSessionsAsync(active);
        await RefreshModelsAsync();
        await RefreshCommandsAsync();
    }

    /// <summary>Reads what the <c>/</c> and <c>@</c> menus offer in the active folder, including what the engine imports from other agents.</summary>
    public async Task RefreshCommandsAsync()
    {
        if (engine.Client is not { } client || Folder is not { } directory)
        {
            composerCatalog = new ComposerCatalog(actions: ComposerActions);
            return;
        }
        var catalog = await client.ComposerCatalogAsync(directory, ComposerActions);
        if (Folder != directory) return;
        composerCatalog = catalog;
        if (Menu.Trigger == ComposerTrigger.Command) RefreshMenuRows();
        OnPropertyChanged(nameof(DraftCommand));
    }

    private void Save(WorkspaceList list)
    {
        var changed = !list.Paths.SequenceEqual(WorkspaceList.Paths) || list.Active != WorkspaceList.Active;
        WorkspaceList = list;
        env.Settings.SaveWorkspaces(list);
        OnPropertyChanged(nameof(Folder));
        OnPropertyChanged(nameof(FolderName));
        OnPropertyChanged(nameof(Workspaces));
        RebuildSidebar();
        if (changed) WorkspacesChanged?.Invoke();
    }

    /// <summary>Lists a folder a phone started a session in, without making it the active one. False when it is not a folder on disk.</summary>
    public async Task<bool> IncludeRemoteFolderAsync(string path)
    {
        if (!env.DirectoryExists(path)) return false;
        if (WorkspaceList.Contains(path)) return true;
        var list = WorkspaceList.Copy();
        var previous = list.Active;
        var added = list.Add(path, env.Paths.HomeDirectory);
        list.Activate(previous);
        list.SetExpanded(added, true);
        Save(list);
        missingWorkspaces.Remove(added);
        await RefreshSessionsAsync(added);
        return true;
    }

    /// <summary>A phone started a session here: show its folder's sessions so it appears in the sidebar at once.</summary>
    public async Task RemoteSessionStartedAsync(string? directory)
    {
        if (WorkspaceList.WorkspaceContaining(directory, env.Paths.HomeDirectory) is not { } workspace) return;
        if (!WorkspaceList.IsExpanded(workspace))
        {
            var list = WorkspaceList.Copy();
            list.SetExpanded(workspace, true);
            Save(list);
        }
        await RefreshSessionsAsync(workspace);
    }

    /// <summary>Workspaces whose sessions are on screen: the expanded ones and the active one, while they are on disk.</summary>
    private List<string> WorkspacesToLoad => Workspaces.Where(path => (WorkspaceList.IsExpanded(path) || path == Folder) && !missingWorkspaces.Contains(path)).ToList();

    public string? WorkspaceOfSession(string id) => Workspaces.FirstOrDefault(path => sessionsByWorkspace.GetValueOrDefault(path)?.Any(session => session.Id == id) == true);

    private string? WorkspaceOf(EngineSession session) => WorkspaceOfSession(session.Id) ?? WorkspaceList.WorkspaceContaining(session.Location?.Directory, env.Paths.HomeDirectory);

    private HashSet<string> Missing(IEnumerable<string> paths) => paths.Where(path => !env.DirectoryExists(path)).ToHashSet();

    private static string? NearestExistingFolder(string path)
    {
        var current = Path.GetDirectoryName(path);
        while (current is not null && !Directory.Exists(current)) current = Path.GetDirectoryName(current);
        return current;
    }

    // Sessions

    public async Task RefreshAllSessionsAsync()
    {
        missingWorkspaces = Missing(Workspaces);
        foreach (var path in WorkspacesToLoad) await RefreshSessionsAsync(path);
        RebuildSidebar();
    }

    public async Task RefreshSessionsAsync(string workspace)
    {
        if (engine.Client is not { } client || !WorkspaceList.Contains(workspace) || IsMissing(workspace)) return;
        try
        {
            var listed = await client.SessionsAsync(workspace);
            if (!WorkspaceList.Contains(workspace)) return;
            sessionsByWorkspace[workspace] = listed;
            RebuildSidebar();
            OnPropertyChanged(nameof(Title));
            if (workspace != Folder || SelectedSessionID is not { } id || listed.Any(session => session.Id == id)) return;
            if (Transcript?.SessionID == id && Transcript.Messages.Count > 0) return;
            SelectedSessionID = null;
            SetTranscript(null);
        }
        catch (Exception error)
        {
            Notice = $"Sessions in {WorkspacePath.DisplayName(workspace)} could not be loaded: {error.Message}";
        }
    }

    public async Task RefreshModelsAsync()
    {
        if (engine.Client is not { } client) return;
        try
        {
            EngineModels = await client.ModelsAsync(Folder ?? env.Paths.HomeDirectory);
            RefreshModelChoice();
        }
        catch (Exception)
        {
        }
    }

    /// <summary>Keeps the picker on a model the member may still use. Runs again whenever the console or the engine changes the list.</summary>
    public void RefreshModelChoice()
    {
        modelChoice.Resolve(ModelOptions, env.Settings.LastModel(UserID), SelectedSession?.Model);
        ComposerChanged();
    }

    /// <summary>The person picked a model in the picker: use it from now on and remember it for them.</summary>
    public void ChooseModel(string id)
    {
        modelChoice.Choose(id);
        env.Settings.SetLastModel(id, UserID);
        ComposerChanged();
    }

    public List<ModelGroup> ModelGroups(string query, string? organizationName) => ModelCatalog.Groups(ModelOptions, organizationName, query);

    public async Task SelectAsync(string? id)
    {
        if (id == SelectedSessionID) return;
        SelectedSessionID = id;
        modelChoice.Release();
        RebuildSidebar();
        await LoadSelectedAsync();
    }

    [RelayCommand]
    public void NewSession()
    {
        SelectedSessionID = null;
        SetTranscript(null);
        ClearComposer();
        Attachments.Clear();
        AttachmentProblem = null;
        modelChoice.Release();
        RefreshModelChoice();
        RebuildSidebar();
        FocusRequest++;
    }

    /// <summary>Fills the composer with a suggestion from the home screen.</summary>
    public void UseSuggestion(string prompt)
    {
        ClearComposer();
        Draft = prompt;
        FocusRequest++;
    }

    public static IReadOnlyList<(string Title, string Prompt)> Suggestions { get; } =
    [
        ("Summarize my week", "Summarize my week: pull the highlights from my connected email and calendar and give me a short digest of what happened and what needs my attention."),
        ("Clean up a spreadsheet", "Create a sample CSV file with 20 rows of fake customer data (name, email, company, revenue). Then show me a summary of the data."),
        ("Draft a document", "Draft a one-page project brief. Ask me for the bullet points you need, then turn them into a clear, well-structured document."),
        ("Automate a web task", "Open craigslist.org in the browser and search for couches for sale. Show me the top 5 results with prices."),
    ];

    public async Task RenameAsync(EngineSession session, string title)
    {
        if (engine.Client is not { } client || title.Trim() is not { Length: > 0 } trimmed) return;
        try
        {
            await client.RenameAsync(session.Id, trimmed);
            if (WorkspaceOf(session) is { } workspace) await RefreshSessionsAsync(workspace);
        }
        catch (Exception error)
        {
            Notice = $"The session could not be renamed: {error.Message}";
        }
    }

    public async Task DeleteAsync(EngineSession session)
    {
        if (engine.Client is not { } client) return;
        try
        {
            var workspace = WorkspaceOf(session);
            await client.DeleteAsync(session.Id);
            SessionDeleted?.Invoke(session, workspace);
            if (SelectedSessionID == session.Id) NewSession();
            if (workspace is not null) await RefreshSessionsAsync(workspace);
        }
        catch (Exception error)
        {
            Notice = $"The session could not be deleted: {error.Message}";
        }
    }

    /// <summary>A session came back from the cloud: list it again and reload it when it is open.</summary>
    public async Task ReloadReturnedAsync(string sessionID, string workspace)
    {
        await RefreshSessionsAsync(workspace);
        if (SelectedSessionID == sessionID) await ReloadTranscriptAsync(sessionID);
    }

    private async Task LoadSelectedAsync()
    {
        if (SelectedSessionID is not { } id)
        {
            SetTranscript(null);
            return;
        }
        RefreshModelChoice();
        await ReloadTranscriptAsync(id);
    }

    public async Task ReloadTranscriptAsync(string id)
    {
        if (engine.Client is not { } client) return;
        LoadingTranscript = Transcript?.SessionID != id;
        OnPropertyChanged(nameof(ShowsConversation));
        try
        {
            var messages = await client.MessagesAsync(id);
            EngineSession? session = null;
            try
            {
                session = await client.SessionAsync(id);
            }
            catch (Exception)
            {
            }
            if (SelectedSessionID != id) return;
            SetTranscript(new Transcript(id, messages, session?.IsBusy ?? false));
            var pending = new List<PermissionRequest>();
            try
            {
                pending = await client.PermissionsAsync(id);
            }
            catch (Exception)
            {
            }
            RemovePermissions(item => item.SessionID == id);
            foreach (var request in pending) Permissions.Add(request);
            PermissionsChanged();
        }
        catch (Exception error)
        {
            Notice = $"The conversation could not be loaded: {error.Message}";
        }
        finally
        {
            LoadingTranscript = false;
            OnPropertyChanged(nameof(ShowsConversation));
        }
    }

    // Composer

    /// <summary>True while the open session runs in the cloud.</summary>
    public bool SelectedHeldInCloud => SelectedSessionID is { } id && IsHeldInCloud(id);

    public bool CanSend => !Sending && engine.Client is not null && !SelectedHeldInCloud && SelectedModel is not null && PreparingImages == 0 && ImageNote is null
        && (!Composer.IsBlank || Attachments.Count > 0);

    /// <summary>Why the attached images cannot be sent as things stand. Send stays off until the person removes images or picks another model; images are never dropped.</summary>
    public string? ImageNote => ImageAttachments.ModelNote(SelectedModel, ModelOptions, Attachments.Count > 0) ?? ImageAttachments.TotalNote(Attachments.Select(image => image.Data.Length));

    /// <summary>While the agent works and the draft is empty, the round button stops it; with a draft it queues the message (T5).</summary>
    public SendButtonMode SendMode => IsRunning && string.IsNullOrWhiteSpace(Draft) && Attachments.Count == 0 ? SendButtonMode.Stop : SendButtonMode.Send;

    public string SendHelp
    {
        get
        {
            if (SendMode == SendButtonMode.Stop) return "Stop (Ctrl+.)";
            if (IsRunning) return "Queue for when the agent finishes this step (Enter)";
            if (SelectedModel is null) return "Choose a model first";
            if (ImageNote is { } note) return note;
            if (PreparingImages > 0) return "Preparing images";
            return "Send (Enter)";
        }
    }

    [RelayCommand]
    public async Task ChooseImagesAsync()
    {
        var files = await env.Dialogs.PickImagesAsync();
        if (files.Count == 0) return;
        AttachFiles(files);
        FocusRequest++;
    }

    public void AttachFiles(IEnumerable<string> paths) => Prepare(paths.Select(path => (Func<Task<ComposerImage>>)(() => images.PrepareFileAsync(path))).ToList());

    public void AttachData(byte[] data, string name) => Prepare([() => images.PrepareAsync(data, name)]);

    public void RemoveAttachment(string id)
    {
        if (Attachments.FirstOrDefault(image => image.Id == id) is { } image) Attachments.Remove(image);
        AttachmentProblem = null;
    }

    /// <summary>Reads and shrinks images off the UI thread, keeping at most <see cref="ImageAttachments.MaxCount"/> in the draft. Returns when all are done.</summary>
    public Task Prepare(IReadOnlyList<Func<Task<ComposerImage>>> jobs)
    {
        if (jobs.Count == 0) return Task.CompletedTask;
        var (accepted, message) = ImageAttachments.Admit(Attachments.Count + PreparingImages, jobs.Count);
        AttachmentProblem = message;
        var tasks = new List<Task>();
        foreach (var job in jobs.Take(accepted))
        {
            PreparingImages++;
            tasks.Add(RunJobAsync(job));
        }
        return Task.WhenAll(tasks);
    }

    private async Task RunJobAsync(Func<Task<ComposerImage>> job)
    {
        try
        {
            var image = await Task.Run(job);
            Attachments.Add(image);
        }
        catch (Exception error)
        {
            AttachmentProblem = error.Message;
        }
        finally
        {
            PreparingImages--;
            ComposerChanged();
        }
    }

    /// <summary>Sends the draft. Without a folder yet, asks for one first and sends once it is chosen.</summary>
    [RelayCommand]
    public async Task SubmitAsync()
    {
        if (SendMode == SendButtonMode.Stop)
        {
            await StopAsync();
            return;
        }
        if (!CanSend) return;
        if (Folder is null)
        {
            await AddWorkspaceAsync();
            if (Folder is null) return;
        }
        await SendAsync();
    }

    public async Task SendAsync()
    {
        if (!CanSend || engine.Client is not { } client || Folder is not { } folder || SelectedModel is not { } option) return;
        var text = Draft.Trim();
        var written = Composer.Copy();
        var sent = Attachments.ToList();
        Sending = true;
        try
        {
            var sessionID = SelectedSessionID;
            if (sessionID is null)
            {
                var firstLine = text.Split('\n')[0];
                var title = firstLine.Length > 80 ? firstLine[..80] : firstLine;
                var created = await client.CreateSessionAsync(folder, title.Length == 0 ? null : title, option.EngineRef);
                if (!sessionsByWorkspace.TryGetValue(folder, out var list)) sessionsByWorkspace[folder] = list = [];
                list.Insert(0, created);
                SetTranscript(new Transcript(created.Id));
                sessionID = created.Id;
                SelectedSessionID = created.Id;
                RebuildSidebar();
            }
            else if (SelectedSession?.Model is { } current && !current.SameModel(option.EngineRef))
            {
                await client.SwitchModelAsync(sessionID, option.EngineRef);
            }
            var directory = SelectedSession?.Location?.Directory ?? folder;
            ClearComposer();
            Attachments.Clear();
            AttachmentProblem = null;
            try
            {
                // A message with images goes as a message even when it starts with a command's name.
                var submission = written.Submission(sent.Count == 0 ? CommandNames : new HashSet<string>(), directory);
                if (submission.Command is { } name)
                    await client.RunCommandAsync(sessionID, name, submission.Prompt);
                else
                    await client.PromptAsync(sessionID, submission.Prompt with { Files = [.. sent.Select(image => image.PromptFile), .. submission.Prompt.Files] });
            }
            catch
            {
                if (Draft.Length == 0)
                {
                    Composer = written;
                    Draft = written.Text;
                }
                if (Attachments.Count == 0) foreach (var image in sent) Attachments.Add(image);
                throw;
            }
        }
        catch (Exception error)
        {
            Notice = $"The message was not sent: {error.Message}";
        }
        finally
        {
            Sending = false;
        }
    }

    [RelayCommand]
    public async Task StopAsync()
    {
        if (engine.Client is not { } client || SelectedSessionID is not { } id) return;
        try
        {
            await client.InterruptAsync(id);
        }
        catch (Exception error)
        {
            Notice = $"The agent could not be stopped: {error.Message}";
        }
    }

    public async Task AnswerAsync(PermissionRequest request, PermissionDecision decision)
    {
        if (engine.Client is not { } client) return;
        RemovePermissions(item => item.Id == request.Id);
        try
        {
            await client.ReplyAsync(request.SessionID, request.Id, decision);
        }
        catch (Exception error)
        {
            Notice = $"Your answer was not delivered: {error.Message}";
            await ReloadTranscriptAsync(request.SessionID);
        }
    }

    // Keeping derived state current

    private void SetTranscript(Transcript? transcript)
    {
        Transcript = transcript;
        TranscriptChanged();
    }

    /// <summary>Updates <see cref="Turns"/> in place: rows whose content changed are refreshed, new rows are added, gone rows removed.</summary>
    private void TranscriptChanged()
    {
        var turns = Transcript is { } transcript ? ChatTurn.Turns(transcript.Messages) : [];
        var running = Transcript?.Running ?? false;
        for (var index = 0; index < turns.Count; index++)
        {
            var turn = turns[index];
            var live = running && index == turns.Count - 1;
            var version = turn.Version + (live ? ":live" : "");
            if (index < Turns.Count && Turns[index].Id == turn.Id)
            {
                if (Turns[index].Version != version) Turns[index].Update(turn, live, ModelLabel);
            }
            else
            {
                var existing = Turns.Skip(index).ToList().FindIndex(item => item.Id == turn.Id);
                if (existing >= 0)
                {
                    for (var drop = 0; drop < existing; drop++) Turns.RemoveAt(index);
                    if (Turns[index].Version != version) Turns[index].Update(turn, live, ModelLabel);
                }
                else
                {
                    Turns.Insert(index, new TurnViewModel(turn, live, ModelLabel));
                }
            }
        }
        while (Turns.Count > turns.Count) Turns.RemoveAt(Turns.Count - 1);
        OnPropertyChanged(nameof(IsRunning));
        OnPropertyChanged(nameof(ShowsConversation));
        OnPropertyChanged(nameof(ShowWorkingRow));
        OnPropertyChanged(nameof(Failure));
        OnPropertyChanged(nameof(Title));
        ComposerChanged();
    }

    /// <summary>"Working" under the person's message, before the agent shows a step.</summary>
    public bool ShowWorkingRow => IsRunning && (Turns.Count == 0 || !Turns[^1].IsAgent);

    /// <summary>The last execution failure, shown under the transcript in red: it ended the turn (T2).</summary>
    public string? Failure => Transcript?.Failure;

    private void RemovePermissions(Func<PermissionRequest, bool> match)
    {
        foreach (var item in Permissions.Where(match).ToList()) Permissions.Remove(item);
        PermissionsChanged();
    }

    private void PermissionsChanged()
    {
        ActivePermission = SelectedSessionID is { } id ? Permissions.FirstOrDefault(request => request.SessionID == id) : null;
        RebuildSidebar();
    }

    public void ComposerChanged()
    {
        OnPropertyChanged(nameof(CanSend));
        OnPropertyChanged(nameof(ImageNote));
        OnPropertyChanged(nameof(SendMode));
        OnPropertyChanged(nameof(SendHelp));
        OnPropertyChanged(nameof(SelectedModel));
        OnPropertyChanged(nameof(SelectedModelID));
        OnPropertyChanged(nameof(ModelPillLabel));
        OnPropertyChanged(nameof(ModelOptions));
        OnPropertyChanged(nameof(SelectedHeldInCloud));
    }

    /// <summary>Rebuilds the sidebar rows: every workspace in order, each followed by its sessions when expanded.</summary>
    public void RebuildSidebar()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var waiting = Permissions.Select(request => request.SessionID).ToHashSet();
        var rows = new List<SidebarItem>();
        if (Workspaces.Count == 0) rows.Add(new SidebarAddFolder());
        foreach (var path in Workspaces)
        {
            var missing = IsMissing(path);
            var expanded = IsExpanded(path);
            rows.Add(new SidebarWorkspace(path, WorkspacePath.DisplayName(path), WorkspacePath.Color(path), path == Folder, expanded, missing));
            if (!expanded || missing) continue;
            var sessions = SessionsIn(path);
            if (sessions.Count == 0 && sessionsByWorkspace.ContainsKey(path)) rows.Add(new SidebarEmpty(path));
            foreach (var session in sessions)
                rows.Add(new SidebarSession(session, path, session.Id == SelectedSessionID, ChatTurn.RelativeAge(session.Time.Updated, now),
                    session.IsBusy, IsHeldInCloud(session.Id), waiting.Contains(session.Id), CloudLabel(session.Id)));
        }
        if (rows.SequenceEqual(SidebarItems)) return;
        for (var index = 0; index < rows.Count; index++)
        {
            if (index < SidebarItems.Count && SidebarItems[index] == rows[index]) continue;
            if (index < SidebarItems.Count) SidebarItems[index] = rows[index];
            else SidebarItems.Add(rows[index]);
        }
        while (SidebarItems.Count > rows.Count) SidebarItems.RemoveAt(SidebarItems.Count - 1);
    }

    // The / and @ menus

    /// <summary>The folder the menus search and files are attached from: the open session's, else the active workspace.</summary>
    public string? ComposerDirectory => SelectedSession?.Location?.Directory ?? Folder;

    /// <summary>The menus work against the engine the session runs on; a session held in the cloud takes no messages here.</summary>
    public bool MenusAvailable => engine.Client is not null && !SelectedHeldInCloud;

    /// <summary>The command the draft starts with, to show what it does while the person types its arguments.</summary>
    public EngineCommandInfo? DraftCommand => Menu.IsOpen ? null : composerCatalog.CommandStarting(Composer);

    partial void OnDraftChanged(string value)
    {
        if (Composer.SetText(value) is { } edit) pendingEdit = edit;
        OnPropertyChanged(nameof(DraftCommand));
    }

    /// <summary>The text box's caret moved or its text changed. <paramref name="text"/> is the box's own text, so a caret reported before the box passed its new text on is ignored.</summary>
    public void ComposerCaretMoved(int caret, string text)
    {
        if (text != Composer.Text) return;
        var edit = pendingEdit;
        pendingEdit = null;
        if (!MenusAvailable)
        {
            if (Menu.IsOpen) CloseMenu();
            return;
        }
        var wasOpen = Menu.IsOpen;
        if (Menu.Update(Composer, caret, edit)) RefreshMenuRows();
        else if (!Menu.IsOpen)
        {
            fileSearch.Cancel();
            foundFiles = [];
        }
        if (wasOpen != Menu.IsOpen || Menu.IsOpen) MenuChanged();
    }

    /// <summary>Up and Down in the open menu.</summary>
    public void MoveMenuHighlight(int delta)
    {
        Menu.Move(delta);
        MenuChanged();
    }

    /// <summary>The pointer is over a row.</summary>
    public void HighlightMenuRow(string id)
    {
        Menu.Highlight(id);
        MenuChanged();
    }

    /// <summary>Enter or Tab: takes the highlighted row, or closes the menu when nothing matches.</summary>
    public void AcceptMenuSelection()
    {
        if (Menu.Selection is { } row) Choose(row);
        else CloseMenu();
    }

    public void CloseMenu()
    {
        Menu.Close();
        fileSearch.Cancel();
        foundFiles = [];
        MenuChanged();
    }

    /// <summary>Puts a row in the draft: a command's name, or a token for a file, folder, agent, reference or skill. An app action runs instead.</summary>
    public void Choose(ComposerSuggestion suggestion)
    {
        var choice = Menu.Choose(suggestion, Composer);
        fileSearch.Cancel();
        foundFiles = [];
        Draft = Composer.Text;
        pendingEdit = null;
        CaretPosition = choice.Caret;
        CaretRequest++;
        MenuChanged();
        switch (choice.Action)
        {
            case "new": NewSession(); break;
            case "model": ModelPickerRequest++; break;
            default: FocusRequest++; break;
        }
    }

    /// <summary>The range Backspace or Delete should remove so a token goes as a whole, or null to delete as usual.</summary>
    public (int Start, int Length)? ComposerDeletionRange(int selectionStart, int selectionLength, bool forward) =>
        Composer.DeletionRange(selectionStart, selectionLength, forward);

    private void ClearComposer()
    {
        Composer = new ComposerDraft();
        Draft = "";
        pendingEdit = null;
        if (Menu.IsOpen) CloseMenu();
    }

    private void MenuChanged()
    {
        OnPropertyChanged(nameof(Menu));
        OnPropertyChanged(nameof(DraftCommand));
    }

    /// <summary>Builds the open menu's rows. Commands and skills come from the catalog at once; files are searched in the engine 100 ms after the last keystroke, keeping the previous answer (filtered to the new query) meanwhile.</summary>
    private void RefreshMenuRows()
    {
        switch (Menu.Trigger)
        {
            case null:
                fileSearch.Cancel();
                break;
            case ComposerTrigger.Command:
                Menu.Show(ComposerSuggestions.Commands(Menu.Query, composerCatalog, SelectedModel?.EngineRef), false);
                break;
            case ComposerTrigger.Mention:
                var query = Menu.Query;
                if (engine.Client is not { } client || ComposerDirectory is not { } directory)
                {
                    Menu.Show(ComposerSuggestions.Mentions(query, composerCatalog, []), false);
                    break;
                }
                Menu.Show(ComposerSuggestions.Mentions(query, composerCatalog, foundFiles), true);
                _ = fileSearch.RunAsync(token => client.FindFilesAsync(directory, query, cancellationToken: token), (files, _) =>
                {
                    if (Menu.Trigger != ComposerTrigger.Mention || Menu.Query != query) return;
                    if (files is not null) foundFiles = files;
                    Menu.Show(ComposerSuggestions.Mentions(query, composerCatalog, foundFiles), false);
                    MenuChanged();
                });
                break;
        }
        MenuChanged();
    }

    partial void OnSelectedSessionIDChanged(string? value)
    {
        PermissionsChanged();
        OnPropertyChanged(nameof(Title));
        OnPropertyChanged(nameof(SelectedSession));
        ComposerChanged();
    }
}

public enum SendButtonMode
{
    Send,
    Stop,
}
