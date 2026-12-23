using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.ViewModels;

/// <summary>Where a session the console holds is, for the sidebar and the composer.</summary>
public abstract record HandoffPlace
{
    public sealed record Moving : HandoffPlace;
    public sealed record Cloud : HandoffPlace;
    public sealed record Returning : HandoffPlace;
    /// <summary>Bringing it back failed; the cloud keeps its work until the person tries again or discards it.</summary>
    public sealed record Failed(string Message) : HandoffPlace;
}

/// <summary>
/// Cloud handoff on this PC (<c>apps/seyali-admin/docs/cloud-handoff.md</c>): while a session works, it reports the
/// session's status every 20 seconds and saves a checkpoint after each finished step, so the console can continue the
/// session in the cloud when the PC goes away. On quit it saves a last checkpoint and asks the console to move the
/// working sessions at once. When the PC is back it brings cloud sessions home: applies the cloud's files, replaces the
/// PC's copy of the conversation and continues where the cloud stopped. Ported from the Mac app's
/// <c>HandoffController</c>; it runs on the UI thread, like the Mac's main actor.
/// </summary>
public sealed partial class HandoffViewModel : ObservableObject
{
    /// <summary>A working session of this PC.</summary>
    public sealed record Working(string Workspace, HandoffSessionStatus Status, long? LastStepAt);

    public sealed record SavedCheckpoint(DateTimeOffset At, long Bytes);

    public static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(20);
    public static readonly TimeSpan ReturnsInterval = TimeSpan.FromSeconds(30);
    /// <summary>Within the window's 20 second limit for quitting.</summary>
    public static readonly TimeSpan QuitTimeout = TimeSpan.FromSeconds(15);

    private readonly AppEnvironment env;
    private readonly EngineController engine;
    private readonly ChatViewModel chat;
    private readonly RemoteAccessViewModel remote;
    private readonly Dictionary<string, HandoffPlace> places = [];
    private readonly Dictionary<string, HandoffReturnOutcome> returned = [];
    private readonly Dictionary<string, Working> working = [];
    private readonly Dictionary<string, SavedCheckpoint> saved = [];
    private readonly Dictionary<string, string> problems = [];
    private readonly Dictionary<string, string> handoffIds = [];
    private readonly Dictionary<string, CancellationTokenSource> debounce = [];
    private readonly HashSet<string> resolving = [];
    private readonly HashSet<string> stepWhileResolving = [];
    private readonly HashSet<string> endedWhileResolving = [];
    private readonly HashSet<string> saving = [];
    private readonly HashSet<string> again = [];
    private readonly HashSet<string> bringing = [];
    private Uri? consoleUrl;
    private HandoffStore? store;
    private CancellationTokenSource? loops;
    private bool returnsLoopRunning;
    private bool settingsLoopRunning;
    private bool checkingReturns;
    private bool quitting;
    private HandoffGit? git;
    private bool gitLooked;

    public HandoffViewModel(AppEnvironment env, EngineController engine, ChatViewModel chat, RemoteAccessViewModel remote)
    {
        this.env = env;
        this.engine = engine;
        this.chat = chat;
        this.remote = remote;
        chat.EngineEventReceived += Handle;
        chat.SessionDeleted += Deleted;
        chat.IsHeldInCloud = id => places.ContainsKey(id);
        chat.CloudLabel = Label;
        remote.Connected += () => env.Dispatcher.Post(() => _ = ConnectedAsync());
    }

    /// <summary>Tests give the console's handoff routes a transport and the store a folder.</summary>
    public Func<IHttpTransport>? Transport { get; init; }

    [ObservableProperty, NotifyPropertyChangedFor(nameof(SwitchAllowed), nameof(IsEnabled), nameof(LockText), nameof(LimitsText), nameof(SwitchDetail))]
    public partial HandoffSettings? Settings { get; private set; }

    [ObservableProperty, NotifyPropertyChangedFor(nameof(SwitchDetail))] public partial string? SettingsProblem { get; private set; }
    [ObservableProperty] public partial bool ChangingSetting { get; private set; }
    /// <summary>Sessions being moved while the app quits, for the overlay.</summary>
    [ObservableProperty] public partial int? LeavingCount { get; private set; }
    /// <summary>Goes up whenever a place, a checkpoint or a return changed, so views redraw.</summary>
    [ObservableProperty] public partial int Revision { get; private set; }

    public IReadOnlyDictionary<string, HandoffPlace> Places => places;
    public IReadOnlyDictionary<string, HandoffReturnOutcome> Returned => returned;
    public IReadOnlyDictionary<string, Working> WorkingSessions => working;
    public IReadOnlyDictionary<string, SavedCheckpoint> Saved => saved;
    public IReadOnlyDictionary<string, string> Problems => problems;

    private bool SavesCheckpoints => Settings?.SavesCheckpoints == true;

    private void Changed()
    {
        Revision++;
        chat.RebuildSidebar();
        chat.ComposerChanged();
    }

    // Lifecycle

    public void SignedIn(Uri console, string organization, string member)
    {
        SignedOut();
        consoleUrl = console;
        var key = RunnerPartition.Key(console.AbsoluteUri, organization, member, env.Settings.RunnerId);
        var handoffStore = new HandoffStore(Path.Combine(env.Paths.HandoffDirectory, key));
        handoffStore.PruneExports();
        store = handoffStore;
        loops = new CancellationTokenSource();
        _ = HeartbeatLoopAsync(loops.Token);
    }

    public void SignedOut()
    {
        loops?.Cancel();
        loops = null;
        foreach (var pending in debounce.Values) pending.Cancel();
        debounce.Clear();
        returnsLoopRunning = false;
        settingsLoopRunning = false;
        consoleUrl = null;
        store = null;
        Settings = null;
        SettingsProblem = null;
        places.Clear();
        returned.Clear();
        working.Clear();
        saved.Clear();
        problems.Clear();
        handoffIds.Clear();
        Changed();
    }

    /// <summary>The runner started or the PC reconnected: read the settings and bring sessions back before anything resumes.</summary>
    private async Task ConnectedAsync()
    {
        if (!settingsLoopRunning && loops is { } token)
        {
            settingsLoopRunning = true;
            _ = SettingsLoopAsync(token.Token);
        }
        if (Settings is null) await RefreshSettingsAsync();
        await CheckReturnsAsync(0);
    }

    private IHttpTransport? transport;

    private HandoffConsole? Console()
    {
        if (consoleUrl is not { } url || remote.Tokens is not { } tokens) return null;
        try
        {
            transport ??= Transport?.Invoke() ?? HandoffConsole.DefaultTransport();
            return new HandoffConsole(url, tokens, transport, env.UserAgent);
        }
        catch (SeyaliException)
        {
            return null;
        }
    }

    private HandoffGit? Git()
    {
        if (gitLooked) return git;
        gitLooked = true;
        git = HandoffGit.Find(env.InheritedEnvironment);
        return git;
    }

    // Settings

    public async Task RefreshSettingsAsync()
    {
        if (Console() is not { } console) return;
        try
        {
            Settings = await console.SettingsAsync();
            SettingsProblem = null;
        }
        catch (Exception error)
        {
            SettingsProblem = error.Message;
        }
    }

    public async Task SetEnabledAsync(bool enabled)
    {
        if (Console() is not { } console) return;
        ChangingSetting = true;
        try
        {
            Settings = await console.SetEnabledAsync(enabled);
            SettingsProblem = null;
            if (!enabled)
            {
                saved.Clear();
                Changed();
            }
        }
        catch (Exception error)
        {
            SettingsProblem = error.Message;
        }
        finally
        {
            ChangingSetting = false;
        }
    }

    private async Task SettingsLoopAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(TimeSpan.FromHours(1), token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            await RefreshSettingsAsync();
        }
    }

    public bool SwitchAllowed => Settings?.OrganizationEnabled == true;
    public bool IsEnabled => Settings?.ComputerEnabled == true;

    public string? LockText => Settings switch
    {
        null => null,
        { OrganizationEnabled: false } => "Your organization turned cloud handoff off.",
        { CloudAvailable: false, CloudReason: { } reason } => reason.Message,
        _ => null,
    };

    public string? LimitsText => Settings is { OrganizationEnabled: true } settings ? HandoffWords.Limits(settings.Limits) : null;

    public string SwitchDetail => SettingsProblem ?? (Settings is null
        ? "Connects once the agent is running."
        : "After each step, a working session and its folder are copied to your company's console. Copies are deleted when the session comes back, when you turn this off, or after 7 days.");

    // Engine events

    private void Handle(EngineEvent e)
    {
        if (e.SessionID is not { } id || places.ContainsKey(id)) return;
        switch (e.Type)
        {
            case "session.execution.started":
                Started(id, HandoffSessionStatus.Running);
                break;
            case "permission.asked":
                Started(id, HandoffSessionStatus.Waiting);
                break;
            case "permission.replied":
                Started(id, HandoffSessionStatus.Running);
                break;
            case "session.step.ended":
                StepEnded(id);
                break;
            case "session.execution.succeeded" or "session.execution.failed" or "session.execution.interrupted":
                Finished(id);
                break;
        }
    }

    private void Started(string id, HandoffSessionStatus status)
    {
        if (working.TryGetValue(id, out var current))
        {
            working[id] = current with { Status = status };
            Report(id);
            return;
        }
        if (!resolving.Add(id)) return;
        _ = ResolveAsync(id, status);
    }

    private async Task ResolveAsync(string id, HandoffSessionStatus status)
    {
        var workspace = await WorkspaceOfSessionAsync(id);
        resolving.Remove(id);
        var ended = endedWhileResolving.Remove(id);
        if (workspace is null || ended) return;
        working[id] = new Working(workspace, status, null);
        Changed();
        Report(id);
        if (stepWhileResolving.Remove(id)) StepEnded(id);
    }

    private void StepEnded(string id)
    {
        if (!working.TryGetValue(id, out var current))
        {
            stepWhileResolving.Add(id);
            Started(id, HandoffSessionStatus.Running);
            return;
        }
        working[id] = current with { LastStepAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
        if (debounce.Remove(id, out var previous)) previous.Cancel();
        var source = new CancellationTokenSource();
        debounce[id] = source;
        _ = DebouncedCheckpointAsync(id, source.Token);
    }

    private async Task DebouncedCheckpointAsync(string id, CancellationToken token)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(1), token);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        await CheckpointAsync(id);
    }

    private void Finished(string id)
    {
        if (debounce.Remove(id, out var pending)) pending.Cancel();
        stepWhileResolving.Remove(id);
        if (resolving.Contains(id)) endedWhileResolving.Add(id);
        if (!working.Remove(id, out var session)) return;
        Changed();
        Send(id, session with { Status = HandoffSessionStatus.Idle });
    }

    /// <summary>The sidebar folder a session belongs to.</summary>
    private async Task<string?> WorkspaceOfSessionAsync(string id)
    {
        if (chat.WorkspaceOfSession(id) is { } known) return known;
        if (engine.Client is not { } client) return null;
        try
        {
            var session = await client.SessionAsync(id);
            return chat.WorkspaceList.WorkspaceContaining(session.Location?.Directory, env.Paths.HomeDirectory);
        }
        catch (Exception)
        {
            return null;
        }
    }

    // Status and heartbeats

    private void Report(string id)
    {
        if (working.TryGetValue(id, out var session)) Send(id, session);
    }

    private void Send(string id, Working session)
    {
        if (!SavesCheckpoints || Console() is not { } console) return;
        var status = new HandoffStatusReport(RunnerWorkspaceId.Make(session.Workspace), id, WorkspacePath.DisplayName(session.Workspace), session.Status, session.LastStepAt);
        _ = SendAsync(console, status);
    }

    private async Task SendAsync(HandoffConsole console, HandoffStatusReport status)
    {
        try
        {
            if (await console.ReportAsync(status) is { } handoff && handoff.State.InCloud()) Hold(handoff);
        }
        catch (Exception)
        {
        }
    }

    /// <summary>Repeats the status of every working session every 20 seconds: the console counts a PC silent for a minute as away, even when its event stream still looks open.</summary>
    private async Task HeartbeatLoopAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(HeartbeatInterval, token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            if (quitting) return;
            foreach (var (id, session) in working.ToList())
                if (session.Status != HandoffSessionStatus.Idle) Send(id, session);
        }
    }

    // Checkpoints

    private HandoffCheckpointInput Input(string id, Working session, long now) =>
        new(RunnerWorkspaceId.Make(session.Workspace), id, session.Workspace, WorkspacePath.DisplayName(session.Workspace), session.Status, session.LastStepAt ?? now);

    public async Task CheckpointAsync(string id)
    {
        if (!SavesCheckpoints || Settings is not { } settings || !working.TryGetValue(id, out var session) || places.ContainsKey(id)
            || Console() is not { } console || engine.Client is not { } client || store is not { } handoffStore) return;
        if (!saving.Add(id))
        {
            again.Add(id);
            return;
        }
        var checkpointer = new HandoffCheckpointer(console, client, handoffStore, Git());
        try
        {
            var outcome = await checkpointer.CheckpointAsync(Input(id, session, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()), settings);
            saved[id] = new SavedCheckpoint(DateTimeOffset.FromUnixTimeMilliseconds(outcome.Committed.CommittedAt), outcome.Committed.Bytes);
            handoffIds[id] = outcome.Committed.HandoffId;
            problems.Remove(id);
        }
        catch (RunnerHttpException error)
        {
            Failed(id, error);
        }
        catch (Exception error)
        {
            problems[id] = error.Message;
        }
        saving.Remove(id);
        Changed();
        if (again.Remove(id) && working.ContainsKey(id)) await CheckpointAsync(id);
    }

    private void Failed(string id, RunnerHttpException error)
    {
        switch (error.Code)
        {
            case "session_in_cloud":
                places[id] = new HandoffPlace.Cloud();
                _ = CheckReturnsAsync(0);
                break;
            case "handoff_off" or "handoff_off_here" or "cloud_unavailable" or "no_console_url":
                _ = RefreshSettingsAsync();
                break;
            default:
                problems[id] = error.Message;
                break;
        }
    }

    /// <summary>Before the PC sleeps: a quick last checkpoint of each working session, at most two seconds.</summary>
    public async Task SaveBeforeSleepAsync()
    {
        var ids = working.Keys.ToList();
        if (!SavesCheckpoints || ids.Count == 0) return;
        var all = Task.WhenAll(ids.Select(CheckpointAsync));
        await Task.WhenAny(all, Task.Delay(TimeSpan.FromSeconds(2)));
    }

    // Quitting

    /// <summary>True when quitting should first move sessions to the cloud.</summary>
    public bool ShouldMoveOnQuit => SavesCheckpoints && !quitting && remote.Tokens is not null && engine.Client is not null
        && working.Values.Any(session => session.Status != HandoffSessionStatus.Idle);

    /// <summary>
    /// Saves a last checkpoint of every working session and asks the console to move them now (<c>POST /v1/handoff/leave</c>),
    /// within <see cref="QuitTimeout"/>. Never fails: whatever did not make it falls back to the two-minute rule.
    /// </summary>
    public async Task MoveForQuitAsync(CancellationToken cancellationToken = default)
    {
        if (quitting) return;
        quitting = true;
        var sessions = working.Where(pair => pair.Value.Status != HandoffSessionStatus.Idle && !places.ContainsKey(pair.Key)).ToList();
        if (Settings is not { } settings || Console() is not { } console || engine.Client is not { } client || store is not { } handoffStore || sessions.Count == 0) return;
        LeavingCount = sessions.Count;
        try
        {
            remote.Quitting();
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var inputs = sessions.Select(pair => Input(pair.Key, pair.Value, now)).ToList();
            var checkpointer = new HandoffCheckpointer(console, client, handoffStore, Git());
            var leave = HandoffQuit.LeaveAsync(inputs, checkpointer, console, settings, QuitTimeout);
            var result = await leave.WaitAsync(cancellationToken).ConfigureAwait(false);
            LastQuit = result;
        }
        catch (OperationCanceledException)
        {
        }
        finally
        {
            LeavingCount = null;
        }
    }

    /// <summary>What the last quit did, for tests and the log.</summary>
    public HandoffQuit.Result? LastQuit { get; private set; }

    // Coming back

    /// <summary>Asks which sessions are in the cloud (which also starts bringing them back) and brings back every one that is ready. Runs every 30 seconds while any session is away.</summary>
    public async Task CheckReturnsAsync(int waitMs)
    {
        if (checkingReturns || quitting || Console() is not { } console) return;
        checkingReturns = true;
        IReadOnlyList<HandoffRecord> items;
        try
        {
            items = await console.ReturnsAsync(waitMs);
        }
        catch (Exception)
        {
            checkingReturns = false;
            return;
        }
        checkingReturns = false;
        var listed = items.Select(item => item.SessionId).ToHashSet();
        foreach (var (id, place) in places.ToList())
            if (!listed.Contains(id) && !bringing.Contains(id) && place is not HandoffPlace.Failed) places.Remove(id);
        foreach (var item in items) Hold(item);
        foreach (var item in items)
            if (item.ReturnReady && !bringing.Contains(item.SessionId) && places.GetValueOrDefault(item.SessionId) is not HandoffPlace.Failed) await BringBackAsync(item);
        Changed();
        ScheduleReturns();
    }

    private void Hold(HandoffRecord handoff)
    {
        handoffIds[handoff.SessionId] = handoff.HandoffId;
        working.Remove(handoff.SessionId);
        if (places.GetValueOrDefault(handoff.SessionId) is HandoffPlace.Failed || bringing.Contains(handoff.SessionId)) return;
        places[handoff.SessionId] = handoff.State switch
        {
            HandoffState.Moving => new HandoffPlace.Moving(),
            HandoffState.Cloud => new HandoffPlace.Cloud(),
            _ => new HandoffPlace.Returning(),
        };
        Changed();
    }

    private void ScheduleReturns()
    {
        if (returnsLoopRunning || places.Count == 0 || loops is not { } source) return;
        returnsLoopRunning = true;
        _ = ReturnsLoopAsync(source.Token);
    }

    private async Task ReturnsLoopAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(ReturnsInterval, token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            await CheckReturnsAsync(0);
            if (places.Count == 0)
            {
                returnsLoopRunning = false;
                return;
            }
        }
    }

    private async Task BringBackAsync(HandoffRecord item)
    {
        var id = item.SessionId;
        if (Console() is not { } console || engine.Client is not { } client || store is not { } handoffStore) return;
        if (chat.Workspaces.FirstOrDefault(path => RunnerWorkspaceId.Make(path) == item.WorkspaceId) is not { } folder)
        {
            places[id] = new HandoffPlace.Failed("This session's folder is no longer in the sidebar. Add the folder again to bring the session back.");
            Changed();
            return;
        }
        bringing.Add(id);
        places[id] = new HandoffPlace.Returning();
        Changed();
        var returner = new HandoffReturner(console, client, handoffStore, Path.Combine(env.Paths.HandoffDirectory, "downloads"));
        try
        {
            var outcome = await returner.BringBackAsync(item.HandoffId, folder);
            places.Remove(id);
            handoffIds.Remove(id);
            saved.Remove(id);
            returned[id] = outcome;
            Changed();
            await chat.ReloadReturnedAsync(id, folder);
        }
        catch (Exception error)
        {
            places[id] = new HandoffPlace.Failed(error.Message);
        }
        bringing.Remove(id);
        Changed();
    }

    /// <summary>"Bring back now" and "Try again".</summary>
    public Task BringBackNowAsync(string id)
    {
        if (places.GetValueOrDefault(id) is HandoffPlace.Failed)
        {
            places[id] = new HandoffPlace.Returning();
            Changed();
        }
        return CheckReturnsAsync(20_000);
    }

    /// <summary>"Discard the cloud's work": the session stays as it is on this PC.</summary>
    public async Task DiscardCloudWorkAsync(string id)
    {
        if (Console() is not { } console || !handoffIds.TryGetValue(id, out var handoffId)) return;
        try
        {
            await console.DiscardAsync(handoffId);
            store?.SetProgress(null, handoffId);
            places.Remove(id);
            handoffIds.Remove(id);
        }
        catch (Exception error)
        {
            places[id] = new HandoffPlace.Failed(error.Message);
        }
        Changed();
    }

    public void DismissReturned(string id)
    {
        if (returned.Remove(id)) Changed();
    }

    /// <summary>The files of a returned session that both sides changed, to show in File Explorer.</summary>
    public IReadOnlyList<string> ConflictFiles(string id)
    {
        if (!returned.TryGetValue(id, out var outcome) || chat.Workspaces.FirstOrDefault(path => RunnerWorkspaceId.Make(path) == outcome.WorkspaceId) is not { } folder) return [];
        return outcome.Conflicts.Select(conflict => HandoffFileSet.Full(folder, conflict.CloudCopy ?? conflict.Path)).ToList();
    }

    /// <summary>The person deleted a session: its cloud copy and checkpoints go too.</summary>
    private void Deleted(EngineSession session, string? workspace)
    {
        workspace ??= chat.WorkspaceList.WorkspaceContaining(session.Location?.Directory, env.Paths.HomeDirectory);
        places.Remove(session.Id);
        working.Remove(session.Id);
        Changed();
        if (Console() is not { } console || workspace is null) return;
        store?.SetCommitted(null, RunnerWorkspaceId.Make(workspace), session.Id);
        _ = DiscardQuietlyAsync(console, RunnerWorkspaceId.Make(workspace), session.Id);
    }

    private static async Task DiscardQuietlyAsync(HandoffConsole console, string workspaceId, string sessionId)
    {
        try
        {
            await console.DiscardAsync(workspaceId, sessionId);
        }
        catch (Exception)
        {
        }
    }

    // Words

    /// <summary>The sidebar's words for a session the cloud holds.</summary>
    public string? Label(string id) => places.GetValueOrDefault(id) switch
    {
        HandoffPlace.Moving => "Moving to the cloud",
        HandoffPlace.Cloud => "Running in the cloud",
        HandoffPlace.Returning => "Coming back from the cloud",
        HandoffPlace.Failed => "Couldn't come back from the cloud",
        _ => null,
    };

    /// <summary>The line under the title on the card that takes the composer's place.</summary>
    public string Detail(string id) => places.GetValueOrDefault(id) switch
    {
        HandoffPlace.Moving => "This PC went away, so the session is moving to a private cloud copy of its folder.",
        HandoffPlace.Returning => "The cloud stops at the end of its step, then the session and its file changes come back here.",
        HandoffPlace.Failed failed => $"{failed.Message} The cloud keeps its work until you try again.",
        _ => "It continued while this PC was away. Follow it and answer its questions on your iPhone.",
    };
}

/// <summary>The words cloud handoff uses in the chat and in Settings.</summary>
public static class HandoffWords
{
    public static string Returned(HandoffReturnOutcome outcome)
    {
        var files = outcome.Changed == 1 ? "1 file changed." : $"{outcome.Changed} files changed.";
        var text = $"Continued in the cloud while this PC was away. {files}";
        if (outcome.Conflicts.Count > 0)
        {
            var names = string.Join(", ", outcome.Conflicts.Take(3).Select(conflict => conflict.CloudCopy ?? conflict.Path));
            var more = outcome.Conflicts.Count > 3 ? $" and {outcome.Conflicts.Count - 3} more" : "";
            var count = outcome.Conflicts.Count == 1 ? "1 conflict" : $"{outcome.Conflicts.Count} conflicts";
            text += $" {count}: {names}{more}.";
        }
        if (outcome.Skipped.Count > 0) text += $" {outcome.Skipped.Count} changed in the cloud but stayed there (too large or outside the folder).";
        return text;
    }

    public static string Limits(HandoffLimits limits) =>
        $"Up to {HandoffFileSet.FormatBytes(limits.MaxFileBytes)} a file and {HandoffFileSet.FormatBytes(limits.MaxFolderBytes)} a folder, files git ignores left out.";

    public static string Leaving(int count) => count == 1 ? "Moving 1 session to the cloud" : $"Moving {count} sessions to the cloud";
}
