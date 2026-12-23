using System.Text.Json.Nodes;
using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.Remote;

namespace SeyaliCore.ViewModels;

/// <summary>
/// The runner's view of this PC: the sidebar's folders through the chat view model, and the engine through its client.
/// Runner calls come from background threads; the sidebar is touched on the UI thread. Ported from the Mac app's
/// <c>MacRunnerEngine</c>.
/// </summary>
public sealed class AppRunnerEngine(EngineController engine, ChatViewModel chat, IUiDispatcher dispatcher, Func<IReadOnlyList<ModelOption>> models) : IRunnerEngine
{
    private EngineClient Client() => engine.Client ?? throw RunnerFailure.Unreachable;

    private Task<T> OnUi<T>(Func<Task<T>> work)
    {
        var done = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        dispatcher.Post(async () =>
        {
            try
            {
                done.SetResult(await work());
            }
            catch (Exception error)
            {
                done.SetException(error);
            }
        });
        return done.Task;
    }

    // The sidebar

    public Task<IReadOnlyList<RunnerFolder>> FoldersAsync() =>
        OnUi(() => Task.FromResult<IReadOnlyList<RunnerFolder>>(chat.Workspaces.Select(path => new RunnerFolder(path, path == chat.Folder)).ToList()));

    public Task<bool> IncludeFolderAsync(string path) => OnUi(() => chat.IncludeRemoteFolderAsync(path));

    public Task<IReadOnlyList<ModelOption>> ModelOptionsAsync() => OnUi(() => Task.FromResult(models()));

    public Task SessionStartedAsync(RunnerEngineSession session) => OnUi(async () =>
    {
        await chat.RemoteSessionStartedAsync(session.Directory);
        return true;
    });

    // The engine

    public Task<RunnerEngineSession> SessionAsync(string id, CancellationToken cancellationToken = default) => Client().RunnerSessionAsync(id, cancellationToken);

    public async Task<IReadOnlyList<RunnerEngineSession>> SessionsAsync(string directory, int limit, CancellationToken cancellationToken = default) =>
        await Client().RunnerSessionsAsync(directory, limit, cancellationToken).ConfigureAwait(false);

    public Task<RunnerEngineSession> CreateSessionAsync(string directory, string id, string title, EngineModelRef? model, JsonObject metadata, CancellationToken cancellationToken = default) =>
        Client().RunnerCreateSessionAsync(directory, id, title, model, metadata, cancellationToken);

    public async Task<IReadOnlyList<EngineMessage>> MessagesAsync(string sessionID, int limit, CancellationToken cancellationToken = default) =>
        await Client().MessagesAsync(sessionID, limit, cancellationToken).ConfigureAwait(false);

    public Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default) => Client().IsRunningAsync(sessionID, cancellationToken);

    public Task SwitchModelAsync(string sessionID, EngineModelRef model, CancellationToken cancellationToken = default) => Client().SwitchModelAsync(sessionID, model, cancellationToken);

    public Task PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default) =>
        Client().RunnerPromptAsync(sessionID, messageID, text, cancellationToken);

    public Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default) => Client().InterruptAsync(sessionID, cancellationToken);

    public async Task<IReadOnlyList<PermissionRequest>> PermissionsAsync(string sessionID, CancellationToken cancellationToken = default) =>
        await Client().PermissionsAsync(sessionID, cancellationToken).ConfigureAwait(false);

    public async Task<IReadOnlyList<JsonNode?>> FormsAsync(string sessionID, CancellationToken cancellationToken = default) =>
        await Client().RunnerFormsAsync(sessionID, cancellationToken).ConfigureAwait(false);

    public Task ReplyPermissionAsync(string sessionID, string requestID, PermissionDecision decision, CancellationToken cancellationToken = default) =>
        Client().ReplyAsync(sessionID, requestID, decision, cancellationToken: cancellationToken);

    public Task ReplyFormAsync(string sessionID, string formID, IReadOnlyDictionary<string, JsonNode> values, CancellationToken cancellationToken = default) =>
        Client().RunnerReplyFormAsync(sessionID, formID, values, cancellationToken);

    public Task CancelFormAsync(string sessionID, string formID, CancellationToken cancellationToken = default) => Client().RunnerCancelFormAsync(sessionID, formID, cancellationToken);
}

/// <summary>
/// Lets the person's iPhone see and steer the agent sessions on this PC, through the console. Starts once the person is
/// signed in and the engine runs, stops on sign-out; the app closes its connection before the PC sleeps and reconnects
/// on resume and when the network changes. Ported from the Mac app's <c>RemoteAccess</c>.
/// </summary>
public sealed partial class RemoteAccessViewModel : ObservableObject
{
    private readonly AppEnvironment env;
    private readonly EngineController engine;
    private readonly ChatViewModel chat;
    private readonly Func<IReadOnlyList<ModelOption>> models;
    private (Uri Console, string Token, string Organization)? account;

    public RemoteAccessViewModel(AppEnvironment env, EngineController engine, ChatViewModel chat, Func<IReadOnlyList<ModelOption>> models)
    {
        this.env = env;
        this.engine = engine;
        this.chat = chat;
        this.models = models;
        LastConnectedAt = env.Settings.RemoteLastConnected;
        chat.WorkspacesChanged += () => LocalChanged(folders: true);
        chat.SessionsChanged += () => LocalChanged(folders: false);
    }

    [ObservableProperty, NotifyPropertyChangedFor(nameof(Access), nameof(ShownChoice), nameof(ConnectionText), nameof(LimitText), nameof(CanRetry))]
    public partial RunnerServiceStatus Status { get; private set; } = new();

    /// <summary>What the person chose for this organization; null until they choose.</summary>
    [ObservableProperty, NotifyPropertyChangedFor(nameof(ShownChoice))] public partial RunnerAccess? Choice { get; private set; }

    [ObservableProperty, NotifyPropertyChangedFor(nameof(ConnectionText))] public partial DateTimeOffset? LastConnectedAt { get; private set; }

    /// <summary>The runner while remote access runs.</summary>
    public RunnerService? Service { get; private set; }

    /// <summary>Called when the console no longer accepts the personal key.</summary>
    public event Action? SignedOutDetected;

    /// <summary>Called when the runner starts and whenever the PC reconnects (resume, network back), so cloud handoff can bring sessions back before anything resumes.</summary>
    public event Action? Connected;

    /// <summary>Tests shorten the runner's intervals and give it a transport.</summary>
    public RunnerTimings? Timings { get; init; }
    public Func<IHttpTransport>? RunnerTransport { get; init; }
    public IRunnerEventSource? Events { get; init; }

    /// <summary>The access in force: the person's choice narrowed by the organization.</summary>
    public RunnerAccess Access => Status.Access;

    /// <summary>The choice the menu shows: the person's, else what applies while they have not chosen.</summary>
    public RunnerAccess ShownChoice => Choice ?? Status.Access;

    /// <summary>The runner token's source while remote access runs, for cloud handoff's calls.</summary>
    public IHandoffTokenSource? Tokens => Service is { } service ? new RunnerServiceTokens(service) : null;

    public string ConnectionText => RemoteAccessText.Connection(Status, LastConnectedAt);
    public string? LimitText => RemoteAccessText.Limit(Status.Ceiling);
    public bool CanRetry => Status.Connection == RunnerConnection.Offline;

    /// <summary>False for choices the organization does not allow.</summary>
    public bool Allowed(RunnerAccess access) => Status.Ceiling is not { } ceiling || access.Narrowed(ceiling) == access;

    // Lifecycle

    public void SignedIn(Uri console, string token, string organization)
    {
        Stop();
        account = (console, token, organization);
        Choice = RunnerAccessText.Parse(env.Settings.RemoteAccess(console, organization));
        StartIfReady();
    }

    public void SignedOut()
    {
        Stop();
        account = null;
        Choice = null;
        Status = new RunnerServiceStatus();
    }

    /// <summary>The engine started or restarted: start the runner if it waited for it, else tell it folders and models may have changed.</summary>
    public void EngineChanged()
    {
        if (Service is null) StartIfReady();
        else LocalChanged(folders: true);
    }

    public void Choose(RunnerAccess access)
    {
        if (account is not { } current) return;
        env.Settings.SetRemoteAccess(access.Wire(), current.Console, current.Organization);
        Choice = access;
        Service?.ChoiceChanged();
    }

    /// <summary>Asks the console again now: from Settings after a failure, after the PC resumes, when the network comes back.</summary>
    public void Reconnect()
    {
        Service?.Reconnect();
        Connected?.Invoke();
    }

    /// <summary>Closes the event stream before the PC sleeps. The minute poll keeps the computer listed when it wakes.</summary>
    public void Suspend() => Service?.Suspend();

    /// <summary>The app is quitting: stop polling and listening, but keep the runner so a last checkpoint can still be sent with its token.</summary>
    public void Quitting() => Service?.Stop();

    public void LocalChanged(bool folders) => Service?.LocalChanged(folders);

    public void Shutdown() => Stop();

    private void StartIfReady()
    {
        if (Service is not null || account is not { } current || !engine.IsRunning) return;
        var settings = new RunnerSettings
        {
            Console = current.Console,
            PersonalKey = current.Token,
            RunnerId = env.Settings.RunnerId,
            AppVersion = env.AppVersion,
            Label = () => env.ComputerName,
            Choice = () => RunnerAccessText.Parse(env.Settings.RemoteAccess(current.Console, current.Organization)),
            JournalRoot = env.Paths.RemoteSessionsDirectory,
            UserAgent = env.UserAgent,
        };
        try
        {
            var service = new RunnerService(settings, new AppRunnerEngine(engine, chat, env.Dispatcher, models), RunnerTransport?.Invoke(), Events,
                onStatus: status => env.Dispatcher.Post(() => Update(status)),
                onRunnerIdChange: id => env.Dispatcher.Post(() => env.Settings.RunnerId = id),
                log: Log, timings: Timings);
            Service = service;
            OnPropertyChanged(nameof(Tokens));
            service.Start();
            Connected?.Invoke();
        }
        catch (Exception error)
        {
            Status = Status with { Connection = RunnerConnection.Offline, Problem = error.Message };
        }
    }

    private void Stop()
    {
        var service = Service;
        Service = null;
        service?.Stop();
        OnPropertyChanged(nameof(Tokens));
    }

    private void Update(RunnerServiceStatus status)
    {
        if (Service is null) return;
        Status = status;
        if (status.LastConnectedAt is { } connected)
        {
            LastConnectedAt = connected;
            env.Settings.RemoteLastConnected = connected;
        }
        if (status.Connection == RunnerConnection.SignedOut) SignedOutDetected?.Invoke();
    }

    private static readonly Lock LogGate = new();

    /// <summary><c>%LOCALAPPDATA%\Seyali Agent\Logs\remote.log</c>: connection and command failures, never prompts or transcripts.</summary>
    private void Log(string message)
    {
        var file = Path.Combine(env.Paths.LogDirectory, "remote.log");
        var line = $"[{DateTimeOffset.UtcNow:O}] {message}{Environment.NewLine}";
        try
        {
            lock (LogGate)
            {
                Directory.CreateDirectory(env.Paths.LogDirectory);
                if (File.Exists(file) && new FileInfo(file).Length > 5_000_000) File.WriteAllText(file, "");
                File.AppendAllText(file, line);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
        }
    }
}

/// <summary>The words Settings uses for remote access.</summary>
public static class RemoteAccessText
{
    public static RunnerAccess? Parse(string? text) => RunnerAccessText.Parse(text);

    public static string Name(RunnerAccess access) => access switch
    {
        RunnerAccess.Off => "Off",
        RunnerAccess.Created => "Sessions started on iPhone",
        _ => "All sessions",
    };

    public static string Explanation(RunnerAccess access) => access switch
    {
        RunnerAccess.Off => "Your iPhone can't start or open sessions on this PC.",
        RunnerAccess.Created => "Your iPhone can start sessions here and follow the ones it started.",
        _ => "Your iPhone can start sessions here and open the ones you started on this PC.",
    };

    public static string? Limit(RunnerAccess? ceiling) => ceiling switch
    {
        null or RunnerAccess.All => null,
        RunnerAccess.Off => "Your organization has turned iPhone access off.",
        _ => "Your organization allows only sessions started on iPhone.",
    };

    public static string Connection(RunnerServiceStatus status, DateTimeOffset? lastConnected, DateTimeOffset? now = null)
    {
        var current = now ?? DateTimeOffset.UtcNow;
        var last = lastConnected is { } when ? $"Last connected {Relative(when, current)}." : "";
        return status.Connection switch
        {
            RunnerConnection.Stopped => "Connects once the agent is running.",
            RunnerConnection.Connecting => "Connecting to the console.",
            RunnerConnection.Connected => lastConnected is { } checkedAt ? $"Connected, checked {Relative(checkedAt, current)}." : "Connected.",
            RunnerConnection.Offline => string.Join(" ", new[] { "Can't reach the console. Seyali Agent keeps trying.", last }.Where(part => part.Length > 0)),
            RunnerConnection.Disconnected => "Your organization disconnected this PC. Sign out and sign in again to reconnect it.",
            _ => "Your sign-in has ended. Sign in again.",
        };
    }

    /// <summary>"just now", "5 minutes ago", "3 hours ago", "2 days ago".</summary>
    public static string Relative(DateTimeOffset when, DateTimeOffset now)
    {
        var seconds = (now - when).TotalSeconds;
        if (seconds < 60) return "just now";
        static string Plural(int value, string unit) => value == 1 ? $"1 {unit} ago" : $"{value} {unit}s ago";
        if (seconds < 3600) return Plural((int)(seconds / 60), "minute");
        if (seconds < 86_400) return Plural((int)(seconds / 3600), "hour");
        return Plural((int)(seconds / 86_400), "day");
    }
}
