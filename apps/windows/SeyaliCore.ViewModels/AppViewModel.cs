using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;

namespace SeyaliCore.ViewModels;

public enum AppPhase
{
    Launching,
    SignedOut,
    Ready,
}

/// <summary>The screens of the main window.</summary>
public enum AppRoute
{
    Chat,
    Artifacts,
    Automations,
    /// <summary>The journal of the open workspace folder.</summary>
    Journal,
    Settings,
}

/// <summary>The pages of Settings, in the order of its navigation.</summary>
public enum SettingsPage
{
    Preferences,
    Account,
    Usage,
    /// <summary>What the person's iPhone may reach on this PC.</summary>
    Phone,
    /// <summary>Cloud handoff: sessions continue in the cloud while this PC is away.</summary>
    Cloud,
    /// <summary>What the open folder brings from other coding agents.</summary>
    ImportedSetup,
    /// <summary>Whether the agent keeps a journal in the open folder, and whether it goes into git.</summary>
    Journal,
}

/// <summary>The signed-in member, the console client, the engine and the feature view models. Ported from the Mac app's <c>AppModel</c>.</summary>
public sealed partial class AppViewModel : ObservableObject
{
    private readonly AppEnvironment env;

    public AppViewModel(AppEnvironment env)
    {
        this.env = env;
        Engine = new EngineController(env.Launcher, env.Dispatcher, Path.Combine(env.Paths.LogDirectory, "engine.log"));
        Chat = new ChatViewModel(env, Engine) { ModelLabel = ModelLabel };
        Engine.Changed += () =>
        {
            OnPropertyChanged(nameof(EngineState));
            OnPropertyChanged(nameof(EngineProblem));
            OnPropertyChanged(nameof(EngineStatus));
            _ = Chat.EngineChangedAsync();
            EngineReady?.Invoke();
        };
        Artifacts = new ArtifactsViewModel(this);
        Automations = new AutomationsViewModel(this);
        Usage = new UsageViewModel(this);
        Remote = new RemoteAccessViewModel(env, Engine, Chat, () => ModelOptions);
        Handoff = new HandoffViewModel(env, Engine, Chat, Remote);
        Imports = new ImportedSetupViewModel(Engine);
        Journal = new JournalViewModel(Engine, env.Settings);
        Engine.Changed += () =>
        {
            Remote.EngineChanged();
            if (Engine.IsRunning) _ = Imports.RefreshAsync(Chat.Folder);
        };
        Imports.Changed += () => _ = Chat.RefreshCommandsAsync();
        Remote.SignedOutDetected += () => _ = FinishSignOutAsync(revoke: false, "Your sign-in has ended. Sign in again.");
        Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(ChatViewModel.Folder)) _ = Imports.RefreshAsync(Chat.Folder);
            if (e.PropertyName == nameof(ChatViewModel.SelectedSessionID)) _ = Journal.OpenedAsync(Chat.SelectedSessionID, Chat.Folder, Chat.SelectedHeldInCloud);
            if (e.PropertyName == nameof(ChatViewModel.IsRunning)) WatchForStop();
        };
        Handoff.PropertyChanged += (_, e) =>
        {
            // The open session came back from the cloud: show what it did there.
            if (e.PropertyName != nameof(HandoffViewModel.Revision) || Chat.SelectedSessionID is not { } id || Chat.Folder is not { } folder) return;
            if (Handoff.Returned.ContainsKey(id) && returnShown.Add(id)) _ = Journal.ReturnedAsync(id, folder);
        };
        BeforeQuit.Add(Handoff.MoveForQuitAsync);
        env.Settings.MigrateConsole();
        ConsolePreference = env.Settings.Console.Preference;
    }

    public AppEnvironment Environment => env;
    public EngineController Engine { get; }
    public ChatViewModel Chat { get; }
    public ArtifactsViewModel Artifacts { get; }
    public AutomationsViewModel Automations { get; }
    public UsageViewModel Usage { get; }
    /// <summary>This PC as a computer the person's iPhone can reach.</summary>
    public RemoteAccessViewModel Remote { get; }
    /// <summary>Sessions that continue in the cloud while this PC is away, and come back.</summary>
    public HandoffViewModel Handoff { get; }
    /// <summary>What the open folder brings from Claude Code, Codex, Cursor and GitHub Copilot.</summary>
    public ImportedSetupViewModel Imports { get; }
    /// <summary>The agent's journal of the open folder, and the catch-up for a session it worked on while the person was away.</summary>
    public JournalViewModel Journal { get; }
    private readonly HashSet<string> returnShown = [];
    private bool wasRunning;

    /// <summary>The person watched the open session reach a stop, so what it wrote so far is seen.</summary>
    private void WatchForStop()
    {
        var running = Chat.IsRunning;
        if (wasRunning && !running && Chat.SelectedSessionID is { } id && !Chat.SelectedHeldInCloud) Journal.Watched(id);
        wasRunning = running;
    }

    /// <summary>Opens the journal of <paramref name="workspace"/>.</summary>
    public async Task ShowJournalAsync(string workspace)
    {
        Route = AppRoute.Journal;
        await Journal.LoadAsync(workspace);
    }
    /// <summary>Told each time the engine's state changes, so the remote runner and cloud handoff follow it.</summary>
    public event Action? EngineReady;
    /// <summary>Told after sign-in and before sign-out, for the remote runner and cloud handoff.</summary>
    public event Action<Uri, string, SavedAccount?>? SignedIn;
    public event Action? SigningOut;

    [ObservableProperty] public partial AppPhase Phase { get; private set; } = AppPhase.Launching;
    /// <summary>The console sign-in starts at, and whether the <c>ConsoleURL</c> policy pins it.</summary>
    [ObservableProperty, NotifyPropertyChangedFor(nameof(ConsoleHost), nameof(ConsoleIsManaged), nameof(CanChooseServer), nameof(ConsoleChoiceOptions), nameof(CurrentConsoleChoice))]
    public partial ConsolePreference ConsolePreference { get; private set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(CanStartSignIn))] public partial bool SigningIn { get; private set; }
    /// <summary>True between opening the browser and the console handing back its code.</summary>
    [ObservableProperty] public partial bool WaitingForBrowser { get; private set; }
    [ObservableProperty] public partial string? SignInError { get; set; }
    [ObservableProperty] public partial SavedAccount? Account { get; private set; }
    [ObservableProperty] public partial ConsoleClient? Console { get; private set; }
    [ObservableProperty] public partial ConsoleDesktopConfig? DesktopConfig { get; private set; }
    [ObservableProperty] public partial IReadOnlyList<ConsoleProvider> Providers { get; private set; } = [];
    [ObservableProperty] public partial AppRoute Route { get; set; } = AppRoute.Chat;
    [ObservableProperty] public partial SettingsPage SettingsPage { get; set; } = SettingsPage.Preferences;
    [ObservableProperty] public partial bool SidebarVisible { get; set; } = true;

    public bool ConsoleIsManaged => ConsolePreference.IsOverridden;
    public bool CanChooseServer => !ConsolePreference.IsOverridden;

    /// <summary>The console's host name, for the sign-in screen and Settings.</summary>
    public string ConsoleHost => Console is { } client ? new ConsolePreference(null, client.Console).DisplayHost : ConsolePreference.DisplayHost;

    /// <summary>The choices "Sign in to a different server" offers, and the one in use.</summary>
    public IReadOnlyList<ConsoleChoice> ConsoleChoiceOptions => ConsoleChoices.Offered(ConsolePreference.Remembered);

    public ConsoleChoice CurrentConsoleChoice
    {
        get
        {
            try
            {
                return ConsoleChoices.Current(ConsolePreference.Console());
            }
            catch (SeyaliException)
            {
                return ConsoleChoice.PublicConsole;
            }
        }
    }

    /// <summary>Keeps the server picked under "Sign in to a different server". Another server must answer like a console. Returns the problem to show, or null.</summary>
    public async Task<string?> ChooseServerAsync(ConsoleChoice choice, string customAddress)
    {
        try
        {
            var chosen = await ConsoleChoices.ConsoleAsync(choice, customAddress, env.ConsoleTransport?.Invoke() ?? HttpClientTransport.Console());
            env.Settings.Console.Remember(chosen);
            ConsolePreference = env.Settings.Console.Preference;
            SignInError = null;
            return null;
        }
        catch (SeyaliException error)
        {
            return error.Message;
        }
    }
    public bool CanStartSignIn => !SigningIn;

    /// <summary>Work to finish before the app quits, such as moving running sessions to the cloud. Each gets the same deadline.</summary>
    public List<Func<CancellationToken, Task>> BeforeQuit { get; } = [];

    /// <summary>The window is closing: runs <see cref="BeforeQuit"/> for at most <paramref name="limit"/>, then returns so the app can stop the engine.</summary>
    public async Task QuitAsync(TimeSpan? limit = null)
    {
        using var deadline = new CancellationTokenSource(limit ?? TimeSpan.FromSeconds(20));
        try
        {
            await Task.WhenAll(BeforeQuit.Select(work => work(deadline.Token)));
        }
        catch (Exception)
        {
        }
    }
    public EngineState EngineState => Engine.State;
    public string? EngineProblem => Engine.State is EngineState.Failed failed ? failed.Message : null;

    /// <summary>The dot next to the account: nothing while the agent runs, else what it is doing.</summary>
    public string? EngineStatus => Engine.State switch
    {
        EngineState.Starting => "Starting the agent",
        EngineState.Failed failed => $"The agent stopped: {failed.Message}. Restart it from the Account page.",
        EngineState.Stopped => "The agent is off",
        _ => null,
    };

    /// <summary>The models the member may use, for chat and Automations.</summary>
    public IReadOnlyList<ModelOption> ModelOptions => ModelCatalog.Options(Providers, Chat.EngineModels, DesktopConfig?.DefaultModel?.ModelID);

    /// <summary>The organization's name, the heading of its own models in the picker.</summary>
    public string? OrganizationName => Account?.Organization.Name ?? Providers.FirstOrDefault(provider => provider.Id == ModelCatalog.ConsoleProviderID)?.Name;

    public string AccountName => Account?.User.Name is { Length: > 0 } name ? name : Account?.User.Email ?? "Signed in";
    public string AccountInitial => AccountName.Length > 0 ? AccountName[..1].ToUpperInvariant() : "S";

    /// <summary>A short name for the model that wrote a reply.</summary>
    public string? ModelLabel(EngineModelRef? reference)
    {
        if (reference is null) return null;
        if (ModelOptions.FirstOrDefault(option => option.EngineRef.SameModel(reference)) is { } option) return option.ShortName;
        return reference.Id.Split('/')[^1];
    }

    [RelayCommand]
    public void StartNewSession()
    {
        Route = AppRoute.Chat;
        Chat.NewSession();
    }

    public async Task OpenSessionAsync(string id, string workspace)
    {
        Route = AppRoute.Chat;
        await Chat.OpenAsync(id, workspace);
    }

    public async Task StartNewSessionInAsync(string workspace)
    {
        Route = AppRoute.Chat;
        await Chat.NewSessionInAsync(workspace);
    }

    public void ShowSettings(SettingsPage page)
    {
        SettingsPage = page;
        Route = AppRoute.Settings;
    }

    // Launch

    public async Task LaunchAsync()
    {
        if (Phase != AppPhase.Launching) return;
        if (env.Settings.SignedInConsole is not { } console || env.Secrets.Read(ConsoleAddress.Origin(console)) is not { } token)
        {
            Phase = AppPhase.SignedOut;
            return;
        }
        Account = env.Settings.Account;
        await BeginAsync(console, token);
    }

    private ConsoleClient Client(Uri console, string? token) =>
        new(console, token, env.ConsoleTransport?.Invoke(), env.UserAgent);

    private async Task BeginAsync(Uri console, string token)
    {
        Console = Client(console, token);
        Phase = AppPhase.Ready;
        Route = AppRoute.Chat;
        Chat.UserID = Account?.User.Id;
        Chat.Attach(() => ModelOptions);
        await Chat.LoadWorkspacesAsync();
        StartEngine(console, token);
        Handoff.SignedIn(console, Account?.Organization.Id ?? "", Account?.User.Id ?? "");
        Remote.SignedIn(console, token, Account?.Organization.Id ?? "");
        SignedIn?.Invoke(console, token, Account);
        await RefreshAccountAsync();
    }

    private void StartEngine(Uri console, string token)
    {
        if (env.EngineExecutable() is not { } executable)
        {
            Engine.Start(new EngineProcessConfiguration
            {
                Executable = "", Console = console, ApiKey = token, Password = "", SupportDirectory = env.Paths.EngineSupportDirectory,
                HomeDirectory = env.Paths.HomeDirectory, TemporaryDirectory = env.Paths.TemporaryDirectory, WorkingDirectory = env.Paths.HomeDirectory,
            });
            return;
        }
        Engine.Start(new EngineProcessConfiguration
        {
            Executable = executable,
            Console = console,
            ApiKey = token,
            Password = EngineProcessConfiguration.RandomPassword(),
            SupportDirectory = env.Paths.EngineSupportDirectory,
            HomeDirectory = env.Paths.HomeDirectory,
            TemporaryDirectory = env.Paths.TemporaryDirectory,
            WorkingDirectory = Chat.Folder is { } folder && env.DirectoryExists(folder) ? folder : env.Paths.HomeDirectory,
            UserName = env.UserName,
            Platform = env.Platform,
            Inherited = env.InheritedEnvironment,
            ExtraCertificatesFile = env.ExtraCertificatesFile,
            ModelBaseUrlOverride = env.ModelBaseUrlOverride,
        });
    }

    /// <summary>Re-reads who is signed in and what the console offers. A revoked key signs the app out.</summary>
    public async Task RefreshAccountAsync()
    {
        if (Console is not { } console) return;
        try
        {
            var me = await console.MeAsync();
            ConsoleOrgs? orgs = null;
            try
            {
                orgs = await console.OrgsAsync();
            }
            catch (Exception)
            {
            }
            if (Organization(me, orgs, Account?.Organization) is { } organization)
            {
                var saved = new SavedAccount(me.User, organization);
                env.Settings.Account = saved;
                Account = saved;
            }
            Chat.UserID = me.User.Id;
            try
            {
                DesktopConfig = await console.DesktopConfigAsync();
            }
            catch (Exception)
            {
            }
            try
            {
                Providers = await console.ProvidersAsync();
            }
            catch (Exception)
            {
            }
            Chat.RefreshModelChoice();
        }
        catch (SeyaliException error) when (error.Kind == SeyaliErrorKind.SignedOut)
        {
            await FinishSignOutAsync(revoke: false, "Your sign-in has ended. Sign in again.");
        }
        catch (Exception error) when (OrganizationUnavailable.Matches(error))
        {
            Chat.Notice = OrganizationUnavailable.Message;
        }
        catch (Exception error)
        {
            Chat.Notice = $"The console could not be reached: {error.Message}";
        }
    }

    /// <summary>The organization the key belongs to: <c>/me</c> names it, <c>/me/orgs</c> gives its name.</summary>
    public static ConsoleOrganization? Organization(ConsoleMe me, ConsoleOrgs? orgs, ConsoleOrganization? saved)
    {
        var id = me.OrganizationId ?? orgs?.ActiveOrgId ?? saved?.Id ?? orgs?.Orgs.FirstOrDefault()?.Id;
        if (id is null) return null;
        if (orgs?.Orgs.FirstOrDefault(entry => entry.Id == id) is { } entry) return new ConsoleOrganization(entry.Id, entry.Slug, entry.Name);
        if (saved is not null && saved.Id == id) return saved;
        return new ConsoleOrganization(id, saved?.Slug ?? "", saved?.Name ?? "");
    }

    // Sign-in

    /// <summary>Opens the console's sign-in page in the browser. The console hands the code back through the <c>seyali-agent://</c> link.</summary>
    [RelayCommand]
    public void SignIn()
    {
        SignInError = null;
        try
        {
            env.Dialogs.OpenUrl(DesktopSignIn.SignInUrl(ConsolePreference.Console()));
            WaitingForBrowser = true;
        }
        catch (SeyaliException error)
        {
            SignInError = error.Message;
        }
    }

    public void CancelSignIn() => WaitingForBrowser = false;

    /// <summary>The code the console's sign-in page shows, for when the browser cannot hand it back. Staff who signed in at the public console get their code from the internal one, so the other consoles this build knows are tried too.</summary>
    public async Task SignInWithCodeAsync(string pastedCode)
    {
        SignInError = null;
        SigningIn = true;
        try
        {
            var console = ConsolePreference.Console();
            var grant = DesktopSignIn.GrantFromPasted(pastedCode);
            var candidates = ConsoleIssuer.Candidates(console, ConsolePreference.IsOverridden);
            var (issuer, exchange) = await ConsoleIssuer.ExchangeAsync(candidates, candidate => Client(candidate, null).ExchangeAsync(grant));
            await SignedInAsync(issuer, exchange);
        }
        catch (Exception error)
        {
            SignInError = error.Message;
        }
        finally
        {
            SigningIn = false;
        }
    }

    /// <summary>A <c>seyali-agent://den-auth</c> link opened from the browser. Its <c>denBaseUrl</c> names the console that issued the code, which the app keeps.</summary>
    public async Task HandleCallbackAsync(string link)
    {
        if (Phase != AppPhase.SignedOut) return;
        SignInError = null;
        SigningIn = true;
        try
        {
            var callback = DesktopSignIn.ReadCallback(link, ConsolePreference.Console(), ConsolePreference.IsOverridden);
            var exchange = await Client(callback.Console, null).ExchangeAsync(callback.Grant);
            await SignedInAsync(callback.Console, exchange);
        }
        catch (Exception error)
        {
            SignInError = error.Message;
        }
        finally
        {
            SigningIn = false;
        }
    }

    /// <summary>Keeps the key, and the console that issued it as the one to sign in to next time, even after signing out.</summary>
    private async Task SignedInAsync(Uri console, DesktopHandoffExchange exchange)
    {
        env.Secrets.Save(ConsoleAddress.Origin(console), exchange.Token);
        env.Settings.SignedInConsole = console;
        env.Settings.Console.Remember(console);
        ConsolePreference = env.Settings.Console.Preference;
        var saved = new SavedAccount(exchange.User, exchange.Organization);
        env.Settings.Account = saved;
        Account = saved;
        WaitingForBrowser = false;
        await BeginAsync(console, exchange.Token);
    }

    // Sign-out

    [RelayCommand]
    public Task SignOutAsync() => FinishSignOutAsync(revoke: true, null);

    public async Task FinishSignOutAsync(bool revoke, string? message)
    {
        if (revoke && Console is { } console)
        {
            try
            {
                await console.SignOutAsync();
            }
            catch (Exception)
            {
            }
        }
        SigningOut?.Invoke();
        Handoff.SignedOut();
        Remote.SignedOut();
        Imports.Reset();
        Journal.Reset();
        if (env.Settings.SignedInConsole is { } signedIn) env.Secrets.Delete(ConsoleAddress.Origin(signedIn));
        env.Settings.SignedInConsole = null;
        env.Settings.Account = null;
        Engine.Stop();
        Chat.Reset();
        Artifacts.Reset();
        Automations.Reset();
        Usage.Reset();
        Console = null;
        Account = null;
        DesktopConfig = null;
        Providers = [];
        SignInError = message;
        WaitingForBrowser = false;
        Route = AppRoute.Chat;
        Phase = AppPhase.SignedOut;
    }

    /// <summary>The app is closing: stop the engine. Cloud handoff runs before this, see the handoff view model.</summary>
    public void Shutdown()
    {
        Remote.Shutdown();
        Engine.Shutdown();
    }

    partial void OnConsoleChanged(ConsoleClient? value) => OnPropertyChanged(nameof(ConsoleHost));

    partial void OnAccountChanged(SavedAccount? value)
    {
        OnPropertyChanged(nameof(AccountName));
        OnPropertyChanged(nameof(AccountInitial));
        OnPropertyChanged(nameof(OrganizationName));
    }

    partial void OnProvidersChanged(IReadOnlyList<ConsoleProvider> value) => ModelsChanged();

    partial void OnDesktopConfigChanged(ConsoleDesktopConfig? value) => ModelsChanged();

    private void ModelsChanged()
    {
        OnPropertyChanged(nameof(ModelOptions));
        OnPropertyChanged(nameof(OrganizationName));
        Chat.RefreshModelChoice();
    }
}
