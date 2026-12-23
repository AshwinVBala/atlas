using SeyaliCore.Http;

namespace SeyaliCore.Remote;

public enum RunnerConnection
{
    Stopped,
    Connecting,
    Connected,
    /// <summary>The console could not be reached; the runner keeps trying. <see cref="RunnerServiceStatus.Problem"/> says why.</summary>
    Offline,
    /// <summary>An admin disconnected this PC. Nothing happens until the member signs in again.</summary>
    Disconnected,
    /// <summary>The personal key no longer works.</summary>
    SignedOut,
}

/// <summary>How the PC's connection to the console is doing, for Settings.</summary>
public sealed record RunnerServiceStatus
{
    public RunnerConnection Connection { get; init; } = RunnerConnection.Stopped;
    /// <summary>Why the console could not be reached, while <see cref="Connection"/> is <see cref="RunnerConnection.Offline"/>.</summary>
    public string? Problem { get; init; }
    public DateTimeOffset? LastConnectedAt { get; init; }
    /// <summary>What phones can reach now: the owner's choice narrowed by the organization.</summary>
    public RunnerAccess Access { get; init; } = RunnerAccess.Created;
    /// <summary>The most the organization lets the owner allow, once the console said.</summary>
    public RunnerAccess? Ceiling { get; init; }
}

/// <summary>What the runner needs from the app.</summary>
public sealed record RunnerSettings
{
    public required Uri Console { get; init; }
    public required string PersonalKey { get; init; }
    public required string RunnerId { get; init; }
    public required string AppVersion { get; init; }
    /// <summary>The PC's name, as Windows shows it.</summary>
    public required Func<string> Label { get; init; }
    /// <summary>The owner's choice for this organization, or null when they never chose. Read before every native call and every report.</summary>
    public required Func<RunnerAccess?> Choice { get; init; }
    /// <summary>Where journals live (<c>%LOCALAPPDATA%\Seyali Agent\remote</c>); null keeps them in memory.</summary>
    public string? JournalRoot { get; init; }
    public string UserAgent { get; init; } = "SeyaliAgent-windows";
}

/// <summary>How often the runner asks the console. The defaults are the Mac app's; tests shorten them.</summary>
public sealed record RunnerTimings
{
    public TimeSpan PollInterval { get; init; } = TimeSpan.FromSeconds(60);
    public TimeSpan FastInterval { get; init; } = TimeSpan.FromSeconds(2);
    /// <summary>How long after the last command or request the fast poll continues.</summary>
    public long ActiveWindow { get; init; } = 30 * 60_000;
    public long TokenRefresh { get; init; } = 30 * 60_000;
    public long SessionReportInterval { get; init; } = 55_000;
    public long InventoryInterval { get; init; } = 2 * 60_000;
    /// <summary>While the console restarts, the poll tries again after at most this long.</summary>
    public double TransientRetry { get; init; } = 5;
    /// <summary>How long a restarting console shows as "connecting" before Settings says it can't be reached.</summary>
    public double TransientGrace { get; init; } = 30;
    /// <summary>An event stream open at least this long was healthy: its end starts the backoff from the beginning.</summary>
    public double HealthyStream { get; init; } = 20;
}

/// <summary>The access in force, read by the core before every native call and report.</summary>
internal sealed class RunnerAccessState(Func<RunnerAccess?> choice)
{
    private readonly Lock gate = new();
    private RunnerAccessPolicy? policy;
    private bool capable = true;
    private bool policyRead;

    public void Update(RunnerAccessPolicy? value, bool read = true)
    {
        lock (gate)
        {
            policy = value;
            if (read) policyRead = true;
        }
    }

    public void UpdateCapable(bool value)
    {
        lock (gate) capable = value;
    }

    public RunnerAccessPolicy? CurrentPolicy
    {
        get
        {
            lock (gate) return policy;
        }
    }

    public bool HasPolicy
    {
        get
        {
            lock (gate) return policyRead;
        }
    }

    public RunnerAccess Current()
    {
        var chosen = choice();
        lock (gate) return RunnerAccessPolicy.Effective(chosen, policy, capable);
    }
}

/// <summary>
/// Connects this PC to the console as a remote-session computer: keeps a runner token, listens for work announcements
/// with a poll every minute as the fallback, claims commands and requests and hands them to the core, and publishes
/// the PC's folders and sessions. Every two seconds while a phone is following a session, it reports progress and picks
/// up requests. Ported from the Mac app's <c>RunnerService.swift</c>.
/// </summary>
public sealed class RunnerService
{
    private RunnerSettings settings;
    private readonly IRunnerEngine engine;
    private readonly RunnerConsole console;
    private readonly IRunnerEventSource events;
    private readonly Func<long> clock;
    private readonly Action<RunnerServiceStatus> onStatus;
    private readonly Action<string> onRunnerIdChange;
    private readonly Action<string> log;
    private readonly RunnerTimings timings;
    internal RunnerAccessState Access { get; }

    private readonly Lock gate = new();
    private readonly SemaphoreSlim polling = new(1, 1);
    private RunnerServiceStatus status = new();
    private string? token;
    private long tokenMintedAt;
    private long tokenExpiresAt;
    private Task<string>? minting;
    private string eventsPath = "/v1/automation-runners/events";
    private string? partition;
    private volatile bool running;
    private volatile bool halted;
    private CancellationTokenSource? loops;
    private CancellationTokenSource? eventLoop;
    private volatile bool pollRequested;
    private long lastActivity;
    private RunnerSessionReport? lastSessionReport;
    private string? lastSessionStance;
    private long lastSessionCheck;
    private volatile bool sessionsDirty;
    private long sessionsBlockedUntil;
    private RunnerInventory? lastInventory;
    private long lastInventoryCheck = -1;
    private volatile bool inventoryDirty;
    /// <summary>The console may have lost what this PC told it (it restarted, or this is the first contact): send the folders, the sessions and every held session's progress again on the next successful poll.</summary>
    private volatile bool needsResync = true;

    public RunnerService(RunnerSettings settings, IRunnerEngine engine, IHttpTransport? http = null, IRunnerEventSource? events = null, Func<long>? clock = null,
        Action<RunnerServiceStatus>? onStatus = null, Action<string>? onRunnerIdChange = null, Action<string>? log = null, RunnerTimings? timings = null)
    {
        this.settings = settings;
        this.engine = engine;
        console = new RunnerConsole(settings.Console, http, settings.UserAgent);
        this.events = events ?? new RunnerEventStream();
        this.clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        this.onStatus = onStatus ?? (_ => { });
        this.onRunnerIdChange = onRunnerIdChange ?? (_ => { });
        this.log = log ?? (_ => { });
        this.timings = timings ?? new RunnerTimings();
        Access = new RunnerAccessState(settings.Choice);
    }

    public RunnerCore? Core { get; private set; }
    public RunnerEngineAdapter? Adapter { get; private set; }
    public RunnerServiceStatus Status
    {
        get
        {
            lock (gate) return status;
        }
    }

    // Lifecycle

    public void Start()
    {
        if (running) return;
        running = true;
        halted = false;
        SetConnection(RunnerConnection.Connecting);
        var source = new CancellationTokenSource();
        lock (gate) loops = source;
        _ = Task.Run(() => PollLoopAsync(source.Token));
        _ = Task.Run(() => FastLoopAsync(source.Token));
        OpenEvents();
    }

    public void Stop()
    {
        running = false;
        CancellationTokenSource? stopping;
        CancellationTokenSource? listening;
        lock (gate)
        {
            stopping = loops;
            listening = eventLoop;
            loops = null;
            eventLoop = null;
        }
        stopping?.Cancel();
        listening?.Cancel();
        SetConnection(RunnerConnection.Stopped);
    }

    /// <summary>Asks for work now: a work announcement, the owner changed their choice, the network came back.</summary>
    public void PollNow() => pollRequested = true;

    /// <summary>Closes the event stream, for example before the PC sleeps. The poll keeps the computer listed.</summary>
    public void Suspend()
    {
        CancellationTokenSource? listening;
        lock (gate)
        {
            listening = eventLoop;
            eventLoop = null;
        }
        listening?.Cancel();
    }

    /// <summary>Reopens the event stream and polls at once: after waking from sleep or a network change.</summary>
    public void Reconnect()
    {
        if (!running || halted) return;
        Suspend();
        OpenEvents();
        pollRequested = true;
    }

    /// <summary>The owner changed what phones may reach: report it at once.</summary>
    public void ChoiceChanged()
    {
        sessionsDirty = true;
        pollRequested = true;
    }

    /// <summary>Folders or sessions changed on the PC.</summary>
    public void LocalChanged(bool folders)
    {
        sessionsDirty = true;
        if (folders) inventoryDirty = true;
        pollRequested = true;
    }

    private void SetConnection(RunnerConnection connection, string? problem = null)
    {
        lock (gate) status = status with { Connection = connection, Problem = problem };
        Publish();
    }

    private void Publish()
    {
        RunnerServiceStatus snapshot;
        var current = Access.Current();
        var ceiling = Access.CurrentPolicy?.Ceiling;
        lock (gate)
        {
            status = status with { Access = current, Ceiling = ceiling };
            snapshot = status;
        }
        onStatus(snapshot);
    }

    private void Halt(RunnerConnection connection)
    {
        halted = true;
        CancellationTokenSource? stopping;
        CancellationTokenSource? listening;
        lock (gate)
        {
            token = null;
            stopping = loops;
            listening = eventLoop;
            loops = null;
            eventLoop = null;
        }
        SetConnection(connection);
        stopping?.Cancel();
        listening?.Cancel();
    }

    // Token

    private async Task<string> CurrentTokenAsync()
    {
        Task<string> task;
        lock (gate)
        {
            var now = clock();
            if (token is { } current && now < tokenMintedAt + timings.TokenRefresh && now < tokenExpiresAt - 60_000) return current;
            // The poll and the event stream may both find the token stale: mint once for both.
            minting ??= MintAsync(retryingConflict: true);
            task = minting;
        }
        try
        {
            return await task.ConfigureAwait(false);
        }
        finally
        {
            lock (gate)
            {
                if (minting == task) minting = null;
            }
        }
    }

    private async Task<string> MintAsync(bool retryingConflict)
    {
        await Task.Yield();
        RunnerTokenGrant grant;
        try
        {
            grant = await console.MintAsync(settings.PersonalKey, new RunnerRegistration(settings.RunnerId, settings.AppVersion)).ConfigureAwait(false);
        }
        catch (RunnerHttpException error)
        {
            if (error.Status == 409 && error.Code == "automation_runner_identity_conflict" && retryingConflict)
            {
                // Another member registered this id: take a new one and keep it.
                settings = settings with { RunnerId = RunnerRegistration.NewRunnerId() };
                onRunnerIdChange(settings.RunnerId);
                return await MintAsync(retryingConflict: false).ConfigureAwait(false);
            }
            if (error.Status == 401) Halt(RunnerConnection.SignedOut);
            if (error.Status == 403 && error.Code == "computer_disconnected") Halt(RunnerConnection.Disconnected);
            throw;
        }
        lock (gate)
        {
            token = grant.Token;
            tokenMintedAt = clock();
            tokenExpiresAt = grant.ExpiresAt;
            if (grant.EventsPath is { } path && path.StartsWith('/')) eventsPath = path;
        }
        var claims = RunnerTokenClaims.Read(grant.Token);
        Access.UpdateCapable(claims?.C?.Contains("remote_session_access_v1") ?? true);
        PrepareCore(claims);
        return grant.Token;
    }

    /// <summary>One journal per console, organization, member and runner id. Token rotation keeps it.</summary>
    private void PrepareCore(RunnerTokenClaims? claims)
    {
        var key = RunnerPartition.Key(settings.Console.AbsoluteUri, claims?.O ?? "", claims?.M ?? "", claims?.R ?? settings.RunnerId);
        lock (gate)
        {
            if (key == partition && Core is not null) return;
            var directory = settings.JournalRoot is { } root ? Path.Combine(root, key) : null;
            IRunnerJournalStore store = directory is null ? new RunnerMemoryJournal() : new RunnerFileJournal(directory);
            var book = new RunnerFolderBook(directory is null ? null : Path.Combine(directory, "folders.json"));
            var adapter = new RunnerEngineAdapter(engine, book, key, clock);
            Core = new RunnerCore(adapter, store, new RunnerServiceLink(this), Access.Current, clock);
            Adapter = adapter;
            partition = key;
        }
    }

    /// <summary>
    /// The runner token for other runner routes (cloud handoff), minted when needed. Works after <see cref="Stop"/> too,
    /// so the app can still save a last checkpoint while it quits; not after an admin disconnected the PC or the key ended.
    /// </summary>
    public Task<string> RunnerTokenAsync()
    {
        if (halted) throw new RunnerFailure("runner_stopped", "Remote access is stopped on this PC.");
        return CurrentTokenAsync();
    }

    /// <summary>The console refused <paramref name="rejected"/> (401): mint a new one on the next call.</summary>
    public void TokenRejected(string rejected)
    {
        lock (gate)
        {
            if (token == rejected) token = null;
        }
    }

    /// <summary>Runs a call with the runner token, minting a new one once when the console answers 401.</summary>
    internal async Task<T> AuthorizedAsync<T>(Func<string, Task<T>> call)
    {
        if (halted) throw new RunnerFailure("runner_stopped", "Remote access is stopped on this PC.");
        var current = await CurrentTokenAsync().ConfigureAwait(false);
        try
        {
            return await call(current).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status == 401)
        {
            TokenRejected(current);
            return await call(await CurrentTokenAsync().ConfigureAwait(false)).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status == 403 && error.Code == "computer_disconnected")
        {
            Halt(RunnerConnection.Disconnected);
            throw;
        }
    }

    internal Task AuthorizedAsync(Func<string, Task> call) => AuthorizedAsync(async current =>
    {
        await call(current).ConfigureAwait(false);
        return true;
    });

    // Loops

    private static async Task Sleep(TimeSpan delay, CancellationToken cancellationToken)
    {
        try
        {
            await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
        }
    }

    private static double Jitter() => 0.5 + Random.Shared.NextDouble();

    private async Task PollLoopAsync(CancellationToken cancellationToken)
    {
        var failures = 0;
        DateTimeOffset? unreachableSince = null;
        while (running && !halted && !cancellationToken.IsCancellationRequested)
        {
            try
            {
                await PollOnceAsync(cancellationToken).ConfigureAwait(false);
                failures = 0;
                unreachableSince = null;
                await WaitForPollAsync(timings.PollInterval, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                if (halted || cancellationToken.IsCancellationRequested) return;
                failures++;
                needsResync = true;
                var transient = ConsoleTransient.IsTransient(error);
                var since = unreachableSince ?? DateTimeOffset.UtcNow;
                unreachableSince = since;
                // A restarting console shows as connecting for a while, never as a raw proxy status.
                if (transient && (DateTimeOffset.UtcNow - since).TotalSeconds < timings.TransientGrace) SetConnection(RunnerConnection.Connecting);
                else SetConnection(RunnerConnection.Offline, transient ? ConsoleTransient.Reconnecting : error.Message);
                log($"runner poll failed: {error.Message}");
                var backoff = Math.Min(30, 0.5 * Math.Pow(2, failures));
                await WaitForPollAsync(TimeSpan.FromSeconds((transient ? Math.Min(timings.TransientRetry, backoff) : backoff) * Jitter()), cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private async Task WaitForPollAsync(TimeSpan duration, CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow + duration;
        while (!pollRequested && DateTimeOffset.UtcNow < deadline && !cancellationToken.IsCancellationRequested && running)
            await Sleep(TimeSpan.FromMilliseconds(250), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// True while a phone follows a session here: a command or request came in recently, or a held session is active, a
    /// report is queued or a result waits for its acknowledgement.
    /// </summary>
    private async Task<bool> InActiveRemoteUseAsync(RunnerCore core, CancellationToken cancellationToken) =>
        clock() - Interlocked.Read(ref lastActivity) < timings.ActiveWindow || await core.NeedsFastPollAsync(cancellationToken).ConfigureAwait(false);

    private async Task FastLoopAsync(CancellationToken cancellationToken)
    {
        while (running && !halted && !cancellationToken.IsCancellationRequested)
        {
            await Sleep(timings.FastInterval, cancellationToken).ConfigureAwait(false);
            if (!running || halted || cancellationToken.IsCancellationRequested || !Access.HasPolicy || Core is not { } core) continue;
            if (!await InActiveRemoteUseAsync(core, cancellationToken).ConfigureAwait(false)) continue;
            try
            {
                await core.ReconcileAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                log($"remote session recovery failed: {error.Message}");
            }
            // Reconciling can retire the last held session: decide again before asking for requests, so a retired
            // command leaves no fast request poll behind (the desktop runner's `inActiveRemoteUse` fix).
            if (!await InActiveRemoteUseAsync(core, cancellationToken).ConfigureAwait(false)) continue;
            try
            {
                await DrainRequestsAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                log($"remote session request poll failed: {error.Message}");
            }
        }
    }

    private void OpenEvents()
    {
        var source = new CancellationTokenSource();
        lock (gate) eventLoop = source;
        _ = Task.Run(() => EventsLoopAsync(source.Token));
    }

    private async Task EventsLoopAsync(CancellationToken cancellationToken)
    {
        var attempt = 0;
        while (running && !halted && !cancellationToken.IsCancellationRequested)
        {
            var opened = DateTimeOffset.UtcNow;
            var transient = false;
            try
            {
                string path;
                lock (gate) path = eventsPath;
                var request = await AuthorizedAsync(current => Task.FromResult(console.EventsRequest(current, path))).ConfigureAwait(false);
                await foreach (var message in events.Messages(request, cancellationToken).ConfigureAwait(false))
                {
                    attempt = 0;
                    if (message.Event == "remote_session_work_available") pollRequested = true;
                }
            }
            catch (RunnerHttpException error)
            {
                transient = error.IsTransient;
                if (error.Status == 401)
                {
                    lock (gate) token = null;
                }
                if (error.Status == 403 && error.Code == "computer_disconnected")
                {
                    Halt(RunnerConnection.Disconnected);
                    return;
                }
                if (error.Status == 404)
                {
                    // A console without announcements: the minute poll does the work; ask again much later.
                    await Sleep(TimeSpan.FromMinutes(10), cancellationToken).ConfigureAwait(false);
                    continue;
                }
            }
            catch (Exception error)
            {
                if (cancellationToken.IsCancellationRequested) return;
                transient = ConsoleTransient.IsTransient(error) || error is IOException;
            }
            if (cancellationToken.IsCancellationRequested || halted) return;
            // The stream ended: the console may have restarted. Resend what it knew and ask for work as soon as the next
            // poll gets through, and reconnect quickly after a stream that had been working.
            needsResync = true;
            pollRequested = true;
            if ((DateTimeOffset.UtcNow - opened).TotalSeconds >= timings.HealthyStream) attempt = 0;
            var full = Math.Min(30, Math.Pow(2, attempt));
            var backoff = transient ? Math.Min(timings.TransientRetry, full) : full;
            attempt++;
            await Sleep(TimeSpan.FromSeconds(backoff * Jitter()), cancellationToken).ConfigureAwait(false);
        }
    }

    // One poll

    /// <summary>Reads the work list and the organization's policy, reports the PC's folders and sessions, runs what was announced and reconciles the journal.</summary>
    public async Task PollOnceAsync(CancellationToken cancellationToken = default)
    {
        await polling.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            pollRequested = false;
            RunnerWork work;
            try
            {
                work = await AuthorizedAsync(current => console.WorkAsync(current, cancellationToken)).ConfigureAwait(false);
            }
            catch
            {
                needsResync = true;
                throw;
            }
            Access.Update(work.SessionAccess);
            if (needsResync)
            {
                needsResync = false;
                lastSessionReport = null;
                lastSessionStance = null;
                sessionsDirty = true;
                inventoryDirty = true;
                lastInventory = null;
                try
                {
                    if (Core is { } core) await core.ResyncAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (!cancellationToken.IsCancellationRequested)
                {
                    needsResync = true;
                    log($"remote session resync failed: {error.Message}");
                }
            }
            lock (gate) status = status with { Connection = RunnerConnection.Connected, Problem = null, LastConnectedAt = DateTimeOffset.FromUnixTimeMilliseconds(clock()) };
            Publish();
            await ReportSessionsAsync(cancellationToken).ConfigureAwait(false);
            await PublishInventoryAsync().ConfigureAwait(false);
            foreach (var item in work.Items.Where(item => item.IsCommand)) await RunCommandAsync(item.CommandId ?? "", cancellationToken).ConfigureAwait(false);
            if (work.Items.Any(item => item.IsRequest)) await DrainRequestsAsync(cancellationToken).ConfigureAwait(false);
            if (Core is { } held)
            {
                try
                {
                    await held.ReconcileAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (!cancellationToken.IsCancellationRequested)
                {
                    log($"remote session recovery failed: {error.Message}");
                }
                try
                {
                    var journal = await held.InspectAsync(cancellationToken).ConfigureAwait(false);
                    if (journal.Commands.Count > 192 || journal.Requests.Count > 192) await held.PruneAsync(cancellationToken: cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                }
            }
        }
        finally
        {
            polling.Release();
        }
    }

    private async Task RunCommandAsync(string id, CancellationToken cancellationToken)
    {
        if (Core is not { } core) return;
        RunnerCommand command;
        try
        {
            command = await AuthorizedAsync(current => console.ClaimCommandAsync(current, id, cancellationToken)).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status is 409 or 404)
        {
            return;
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            log($"claiming command failed: {error.Message}");
            return;
        }
        Interlocked.Exchange(ref lastActivity, clock());
        try
        {
            await core.AcceptAsync(command, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            log($"remote session command failed: {error.Message}");
        }
        sessionsDirty = true;
    }

    /// <summary>Claims and runs every queued request.</summary>
    internal async Task DrainRequestsAsync(CancellationToken cancellationToken = default)
    {
        if (Core is not { } core) return;
        var items = await AuthorizedAsync(current => console.PendingRequestsAsync(current, cancellationToken)).ConfigureAwait(false);
        foreach (var item in items.Where(item => item.IsRequest))
        {
            RunnerRequest request;
            try
            {
                request = await AuthorizedAsync(current => console.ClaimRequestAsync(current, item.RequestId ?? "", cancellationToken)).ConfigureAwait(false);
            }
            catch (RunnerHttpException error) when (error.Status is 409 or 404)
            {
                continue;
            }
            Interlocked.Exchange(ref lastActivity, clock());
            try
            {
                await core.ExecuteAsync(request, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                log($"remote session request failed: {error.Message}");
            }
        }
    }

    // Reports

    /// <summary>
    /// Tells the console the access in force, whether the owner chose, and with <c>all</c> the PC's sessions. Read at most
    /// about once a minute unless something changed; sent only when it differs from the last report.
    /// </summary>
    internal async Task ReportSessionsAsync(CancellationToken cancellationToken = default)
    {
        if (Adapter is not { } adapter || clock() < sessionsBlockedUntil) return;
        var current = Access.Current();
        var chosen = settings.Choice() is not null;
        var stance = $"{current.Wire()}:{chosen}";
        if (stance == lastSessionStance && !sessionsDirty && clock() - lastSessionCheck < timings.SessionReportInterval) return;
        lastSessionStance = stance;
        lastSessionCheck = clock();
        sessionsDirty = false;
        ValueList<RunnerSessionReport.Session> sessions = [];
        if (current == RunnerAccess.All)
        {
            try
            {
                sessions = await adapter.SessionListAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                lastSessionStance = null;
                return;
            }
        }
        // Access may have narrowed while the sessions were read: never send them then.
        if (Access.Current() != current)
        {
            lastSessionStance = null;
            return;
        }
        var report = new RunnerSessionReport(current, chosen, sessions);
        if (report == lastSessionReport) return;
        try
        {
            var policy = await AuthorizedAsync(token => console.PutSessionsAsync(token, report, cancellationToken)).ConfigureAwait(false);
            lastSessionReport = report;
            if (policy is not null) Access.Update(policy);
            Publish();
        }
        catch (RunnerHttpException error) when (error.Status == 404)
        {
            sessionsBlockedUntil = clock() + 10 * 60_000;
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            lastSessionStance = null;
            log($"session report failed: {error.Message}");
        }
    }

    /// <summary>Sends the PC's name and folders on connect and when they change, looked at most every two minutes.</summary>
    internal async Task PublishInventoryAsync()
    {
        if (Adapter is not { } adapter) return;
        if (!inventoryDirty && lastInventoryCheck >= 0 && clock() - lastInventoryCheck < timings.InventoryInterval) return;
        lastInventoryCheck = clock();
        inventoryDirty = false;
        var inventory = await adapter.InventoryAsync(settings.Label(), settings.AppVersion).ConfigureAwait(false);
        if (inventory == lastInventory) return;
        try
        {
            await AuthorizedAsync(token => console.PutInventoryAsync(token, inventory)).ConfigureAwait(false);
            lastInventory = inventory;
        }
        catch (Exception error)
        {
            lastInventoryCheck = -1;
            log($"inventory report failed: {error.Message}");
        }
    }

    // Core transport

    internal Task CompleteAsync(string commandId, RunnerCompletion body, CancellationToken cancellationToken) =>
        AuthorizedAsync(token => console.CompleteCommandAsync(token, commandId, body, cancellationToken));

    internal Task CompleteRequestAsync(string requestId, RunnerRequestCompletion body, CancellationToken cancellationToken) =>
        AuthorizedAsync(token => console.CompleteRequestAsync(token, requestId, body, cancellationToken));

    internal async Task ReportAsync(string commandId, RunnerProgressReport body, CancellationToken cancellationToken)
    {
        try
        {
            await AuthorizedAsync(token => console.ReportAsync(token, commandId, body, cancellationToken)).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Code is "command_not_found" or "command_session_retired" or "command_session_stale")
        {
            throw new RunnerReportRejection(error.Code, error.LastObservedAt);
        }
    }
}

/// <summary>
/// The core's transport: acknowledgements and reports go through the service, with whatever token is current, so a
/// rotation never strands an outbox. Holds the service weakly; a stopped service fails the call and the journal keeps the
/// result for later.
/// </summary>
internal sealed class RunnerServiceLink(RunnerService service) : IRunnerTransport
{
    private readonly WeakReference<RunnerService> service = new(service);

    private RunnerService Live() =>
        service.TryGetTarget(out var live) ? live : throw new RunnerFailure("runner_stopped", "Remote access is stopped on this PC.");

    public Task CompleteAsync(string commandId, RunnerCompletion body, CancellationToken cancellationToken) => Live().CompleteAsync(commandId, body, cancellationToken);

    public Task ReportAsync(string commandId, RunnerProgressReport report, CancellationToken cancellationToken) => Live().ReportAsync(commandId, report, cancellationToken);

    public Task CompleteRequestAsync(string requestId, RunnerRequestCompletion body, CancellationToken cancellationToken) =>
        Live().CompleteRequestAsync(requestId, body, cancellationToken);
}
