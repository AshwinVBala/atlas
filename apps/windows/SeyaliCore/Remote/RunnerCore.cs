using SeyaliCore.Http;

namespace SeyaliCore.Remote;

// The durable side of remote sessions, ported from the Mac app's `RunnerCore.swift` (itself a port of the OpenWork
// core the Electron app uses, `packages/remote-sessions/src/runner.ts`). It owns the journal, stable message ids,
// acknowledgement and progress outboxes, monotonic observation clocks, replay after a crash, expiry, receipt checks,
// the owner's access choice, stop guards and answer replay. The adapter owns the engine; the transport owns HTTP.
// Every operation runs one at a time, and every state change is saved before the next native effect or acknowledgement.

/// <summary>
/// A definitive answer from the adapter: a rejection whose outcome is known (nothing happened), or an explicit
/// <c>ambiguous_send</c>. Any other error (network loss, timeout, cancellation) leaves the outcome uncertain.
/// </summary>
public sealed class RunnerFailure(string code, string message) : Exception(message)
{
    public string Code { get; } = code;

    /// <summary>Timeouts and malformed native answers prove nothing about what happened.</summary>
    public bool IsDefinitive => Code is not "operation_timeout" and not "invalid_data";

    public bool Same(RunnerFailure other) => Code == other.Code && Message == other.Message;

    public static RunnerFailure Unreachable => new("openwork_unreachable", "Seyali Agent's engine isn't running on this PC. Open Seyali Agent and try again.");
}

public sealed record RunnerSendResult(string? MessageId, bool AlreadyPresent);

/// <summary><see cref="Reason"/> is <c>different_turn</c> when another turn runs.</summary>
public sealed record RunnerStopResult(bool Stopped, string? Reason);

/// <summary>One look at a session: the report, and which user message is the latest with whether anything answered it, so a new turn is recognized even when the message count is capped.</summary>
public sealed record RunnerObservation(RunnerProgress Progress, string? LastUserMessageId = null, bool RepliedAfterLastUser = false);

/// <summary>The native side: sessions in the engine. No journal, acknowledgements or timers.</summary>
public interface IRunnerAdapter
{
    /// <summary>Creation reuses the session it created before for the same command (caller-chosen session id).</summary>
    bool ReplayableCreation { get; }
    /// <summary>Sending the same message id again never adds a second message.</summary>
    bool ReplayableSend { get; }
    /// <summary>Creates an empty session; the core sends the first prompt afterwards.</summary>
    Task<RunnerReceipt> CreateAsync(RunnerCommand command, CancellationToken cancellationToken);
    /// <summary>Confirms the session exists in that folder. Changes nothing.</summary>
    Task<RunnerReceipt> AttachAsync(RunnerCommand command, CancellationToken cancellationToken);
    Task<RunnerSendResult> SendAsync(RunnerReceipt receipt, string prompt, string messageId, RunnerModel? model, CancellationToken cancellationToken);
    Task<RunnerReadResult> ReadAsync(RunnerReceipt receipt, RunnerReadInput input, CancellationToken cancellationToken);
    /// <summary>The newest page, for a progress report.</summary>
    Task<RunnerReadResult> ReadTailAsync(RunnerReceipt receipt, int limit, CancellationToken cancellationToken);
    /// <summary>Stops the current turn only when its user message is <paramref name="messageId"/>.</summary>
    Task<RunnerStopResult> StopAsync(RunnerReceipt receipt, string messageId, CancellationToken cancellationToken);
    Task<RunnerObservation> ObserveAsync(RunnerReceipt receipt, CancellationToken cancellationToken);
    /// <summary>Throws <c>stale_request</c> when the request is no longer open and <c>invalid_answer</c> when the answer does not fit.</summary>
    Task AnswerAsync(RunnerReceipt receipt, RunnerAnswer answer, CancellationToken cancellationToken);
}

/// <summary>The console's acknowledgement and progress routes.</summary>
public interface IRunnerTransport
{
    Task CompleteAsync(string commandId, RunnerCompletion body, CancellationToken cancellationToken);
    Task ReportAsync(string commandId, RunnerProgressReport report, CancellationToken cancellationToken);
    Task CompleteRequestAsync(string requestId, RunnerRequestCompletion body, CancellationToken cancellationToken);
}

/// <summary>A progress report the console refused for a reason it named: <c>command_not_found</c>, <c>command_session_retired</c> or <c>command_session_stale</c>.</summary>
public sealed class RunnerReportRejection(string code, long? lastObservedAt) : Exception(code)
{
    public string Code { get; } = code;
    public long? LastObservedAt { get; } = lastObservedAt;
}

public sealed class RunnerCore
{
    private readonly IRunnerAdapter adapter;
    private readonly IRunnerJournalStore store;
    private readonly IRunnerTransport transport;
    private readonly Func<RunnerAccess> access;
    private readonly Func<long> clock;
    private readonly TimeSpan operationTimeout;
    /// <summary>How often a running session's tail is read again for the phone.</summary>
    private readonly long tailInterval;
    private readonly SemaphoreSlim gate = new(1, 1);

    private RunnerJournal? journal;
    private bool poisoned;
    private readonly Dictionary<string, long> refreshedAt = [];
    private readonly Dictionary<string, (string Digest, long At)> tailPush = [];
    private readonly Dictionary<string, (int Attempts, long RetryAt)> reportBackoff = [];

    public RunnerCore(IRunnerAdapter adapter, IRunnerJournalStore store, IRunnerTransport transport, Func<RunnerAccess> access, Func<long>? clock = null,
        double operationTimeout = 15, long tailInterval = 3_000)
    {
        this.adapter = adapter;
        this.store = store;
        this.transport = transport;
        this.access = access;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        this.operationTimeout = TimeSpan.FromSeconds(operationTimeout);
        this.tailInterval = tailInterval;
    }

    // Public operations

    /// <summary>Journals a claimed command, runs it and acknowledges the result. A lost acknowledgement throws; the result stays queued and <see cref="ReconcileAsync"/> sends it.</summary>
    public Task<RunnerCompletion> AcceptAsync(RunnerCommand command, CancellationToken cancellationToken = default) => Serialized(async () =>
    {
        cancellationToken.ThrowIfCancellationRequested();
        var existing = State().Commands.FirstOrDefault(entry => entry.CommandId == command.CommandId);
        if (existing is not null && existing.Command != command)
            throw new RunnerFailure("command_conflict", "A command id cannot be reused with different input.");
        if (existing is null)
        {
            if (State().Commands.Count >= RunnerJournal.MaxCommands)
                throw new RunnerFailure("journal_full", "Prune acknowledged commands before accepting more work.");
            var expired = command.Kind == RunnerCommandKind.Create && command.ExpiresAt <= clock();
            var current = State();
            Persist(current with
            {
                Commands =
                [
                    .. current.Commands,
                    new RunnerCommandEntry
                    {
                        Command = command,
                        CreationReplayable = adapter.ReplayableCreation,
                        SendReplayable = adapter.ReplayableSend,
                        IntendedSessionId = command.Kind == RunnerCommandKind.Attach ? command.SessionId ?? "" : SessionIdForCommand(command.CommandId),
                        Phase = expired ? RunnerPhase.Failed : RunnerPhase.Prepared,
                        PromptMessageId = command.Prompt is null ? null : StableMessageId(command.CommandId),
                        Completion = expired ? new RunnerCompletion.Failed(new RunnerError("expired", "The command expired before creation.")) : null,
                    },
                ],
            });
        }
        await CreatePreparedAsync(command.CommandId, existing is null, cancellationToken).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        var completion = await DeliverAsync(command.CommandId, cancellationToken).ConfigureAwait(false);
        await FlushCommandAsync(command.CommandId, cancellationToken).ConfigureAwait(false);
        return completion;
    }, cancellationToken);

    /// <summary>Journals a claimed request, runs it and acknowledges the result.</summary>
    public Task<RunnerRequestCompletion> ExecuteAsync(RunnerRequest request, CancellationToken cancellationToken = default) => Serialized(async () =>
    {
        cancellationToken.ThrowIfCancellationRequested();
        var existing = State().Requests.FirstOrDefault(entry => entry.RequestId == request.RequestId);
        if (existing is not null && existing.Request != request)
            throw new RunnerFailure("request_conflict", "A request id cannot be reused with different input.");
        if (existing is null)
        {
            if (State().Requests.Count >= RunnerJournal.MaxRequests)
                throw new RunnerFailure("journal_full", "Prune acknowledged requests before accepting more work.");
            Admit(request);
        }
        var completion = await PerformRequestAsync(request.RequestId, cancellationToken).ConfigureAwait(false);
        await FlushRequestAsync(request.RequestId, cancellationToken).ConfigureAwait(false);
        return completion;
    }, cancellationToken);

    /// <summary>
    /// Finishes interrupted work, resends unacknowledged results and reports progress for every held session. Call it on
    /// every poll. Independent entries are all tried; the first error is thrown at the end.
    /// </summary>
    public Task ReconcileAsync(CancellationToken cancellationToken = default) => Serialized(async () =>
    {
        Exception? first = null;
        async Task Attempt(Func<Task> operation)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                await operation().ConfigureAwait(false);
            }
            catch (Exception error)
            {
                if (cancellationToken.IsCancellationRequested || poisoned) throw;
                first ??= error;
            }
        }
        foreach (var id in State().Commands.Select(entry => entry.CommandId).ToList())
        {
            await Attempt(async () =>
            {
                await CreatePreparedAsync(id, false, cancellationToken).ConfigureAwait(false);
                await DeliverAsync(id, cancellationToken).ConfigureAwait(false);
                await FlushCommandAsync(id, cancellationToken).ConfigureAwait(false);
            }).ConfigureAwait(false);
        }
        foreach (var id in State().Requests.Select(entry => entry.RequestId).ToList())
        {
            await Attempt(async () =>
            {
                await PerformRequestAsync(id, cancellationToken).ConfigureAwait(false);
                await FlushRequestAsync(id, cancellationToken).ConfigureAwait(false);
            }).ConfigureAwait(false);
        }
        foreach (var id in State().Commands.Select(entry => entry.CommandId).ToList())
            await Attempt(() => WatchAsync(id, cancellationToken)).ConfigureAwait(false);
        if (first is not null) throw first;
        return true;
    }, cancellationToken);

    /// <summary>
    /// Reports every held session again on the next reconcile, as if nothing had been reported: after the console was
    /// unreachable it may have restarted and lost what it knew. A command it no longer knows is retired by its answer,
    /// so the phone can attach to the session again.
    /// </summary>
    public Task ResyncAsync(CancellationToken cancellationToken = default) => Serialized(() =>
    {
        var current = State();
        var changed = false;
        var commands = current.Commands.Select(entry =>
        {
            if (entry.Phase != RunnerPhase.Delivered || entry.Retirement is not null || entry.ReportedProgress is null) return entry;
            changed = true;
            return entry with { ReportedProgress = null };
        }).ToValueList();
        reportBackoff.Clear();
        tailPush.Clear();
        if (changed) Persist(current with { Commands = commands });
        return Task.FromResult(true);
    }, cancellationToken);

    /// <summary>A copy of the journal.</summary>
    public Task<RunnerJournal> InspectAsync(CancellationToken cancellationToken = default) => Serialized(() => Task.FromResult(State()), cancellationToken);

    /// <summary>True while a held session is active, a report is queued or a result waits for its acknowledgement: then the app polls every two seconds instead of every minute.</summary>
    public async Task<bool> NeedsFastPollAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            return await Serialized(() =>
            {
                var current = State();
                var now = access();
                if (current.Commands.Any(entry => entry.Completion is not null && !entry.CompletionAcknowledged)) return Task.FromResult(true);
                if (current.Requests.Any(entry => entry.Completion is null || !entry.CompletionAcknowledged)) return Task.FromResult(true);
                return Task.FromResult(current.Commands.Any(entry =>
                {
                    if (entry.Phase != RunnerPhase.Delivered || !entry.CompletionAcknowledged || entry.Retirement is not null) return false;
                    if (now == RunnerAccess.Off || (entry.Command.Kind == RunnerCommandKind.Attach && now != RunnerAccess.All)) return false;
                    if (reportBackoff.TryGetValue(entry.CommandId, out var backoff) && backoff.RetryAt > clock()) return false;
                    if (entry.Progress is not null) return true;
                    if (entry.ReportedProgress?.Status is not { } status) return true;
                    return status is RunnerStatus.Running or RunnerStatus.Waiting;
                }));
            }, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return false;
        }
    }

    /// <summary>Removes the oldest acknowledged, expired, settled entries until at most this many remain.</summary>
    public Task<RunnerJournal> PruneAsync(int retainCommands = 128, int retainRequests = 128, CancellationToken cancellationToken = default) => Serialized(() =>
    {
        var now = clock();
        var allowed = access();
        var current = State();
        var excess = Math.Max(0, current.Requests.Count - retainRequests);
        var requests = current.Requests.Where(entry =>
        {
            if (excess > 0 && entry.CompletionAcknowledged && entry.Request.ExpiresAt <= now)
            {
                excess--;
                return false;
            }
            return true;
        }).ToValueList();
        excess = Math.Max(0, current.Commands.Count - retainCommands);
        var commands = current.Commands.Where(entry =>
        {
            var revoked = entry.Command.Kind == RunnerCommandKind.Attach && allowed != RunnerAccess.All;
            var terminal = entry.Retirement is not null || entry.Phase == RunnerPhase.Failed
                || entry.ReportedProgress?.Status is RunnerStatus.Idle or RunnerStatus.Error;
            var settled = revoked || (terminal && entry.Progress is null);
            if (excess > 0 && settled && entry.CompletionAcknowledged && entry.Command.ExpiresAt <= now
                && !requests.Any(request => request.Request.CommandId == entry.CommandId))
            {
                excess--;
                return false;
            }
            return true;
        }).ToValueList();
        if (commands.Count != current.Commands.Count || requests.Count != current.Requests.Count) Persist(current with { Commands = commands, Requests = requests });
        return Task.FromResult(State());
    }, cancellationToken);

    // Ids

    private static string Alphanumerics(string id) => new(id.Where(char.IsAsciiLetterOrDigit).ToArray());

    /// <summary><c>msg_</c> and the letters and digits of a command or request id: the first prompt's and a follow-up's message id.</summary>
    public static string StableMessageId(string id) => "msg_" + Alphanumerics(id);

    /// <summary><c>ses_</c> and the letters and digits of a command id: the session an idempotent creation makes.</summary>
    public static string SessionIdForCommand(string id) => "ses_" + Alphanumerics(id);

    // Serialization and storage

    private async Task<T> Serialized<T>(Func<Task<T>> body, CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            Load();
            return await body().ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private RunnerJournal State()
    {
        if (journal is null || poisoned) throw new RunnerFailure("journal_unavailable", "The remote session journal must be reloaded before continuing.");
        return journal;
    }

    private void Persist(RunnerJournal next)
    {
        try
        {
            store.Save(next);
        }
        catch
        {
            poisoned = true;
            throw;
        }
        journal = next;
        var live = next.Commands.Where(entry => entry.Retirement is null).Select(entry => entry.CommandId).ToHashSet();
        foreach (var key in refreshedAt.Keys.Where(key => !live.Contains(key)).ToList()) refreshedAt.Remove(key);
        foreach (var key in tailPush.Keys.Where(key => !live.Contains(key)).ToList()) tailPush.Remove(key);
        foreach (var key in reportBackoff.Keys.Where(key => !live.Contains(key)).ToList()) reportBackoff.Remove(key);
    }

    private void Load()
    {
        if (poisoned) State();
        if (journal is not null) return;
        try
        {
            journal = store.Load();
        }
        catch
        {
            poisoned = true;
            throw;
        }
        var current = State();
        var changed = false;
        var commands = current.Commands.ToList();
        var requests = current.Requests.ToList();
        for (var index = 0; index < commands.Count; index++)
        {
            if (commands[index].Phase != RunnerPhase.Prepared || CanReplayCreation(commands[index])) continue;
            commands[index] = commands[index] with { Phase = RunnerPhase.Failed, Completion = new RunnerCompletion.Failed(AmbiguousCreation()) };
            changed = true;
        }
        for (var index = 0; index < commands.Count; index++)
        {
            var entry = commands[index];
            if (entry.Phase != RunnerPhase.Created || entry.Turn is null || entry.Receipt is not { } receipt || CanReplaySend(entry.SendReplayable)) continue;
            commands[index] = entry with { Phase = RunnerPhase.Failed, Completion = new RunnerCompletion.Failed(AmbiguousSend(receipt)) };
            changed = true;
        }
        for (var index = 0; index < requests.Count; index++)
        {
            var entry = requests[index];
            if (entry.Completion is not null || entry.Request.Call is not RunnerCall.Send || entry.Turn is not { } turn || CanReplaySend(entry.SendReplayable)) continue;
            requests[index] = entry with { Completion = new RunnerRequestCompletion.Failed(AmbiguousSend(new RunnerReceipt(entry.Request.SessionId, entry.Request.WorkspaceId))) };
            var commandIndex = commands.FindIndex(command => command.CommandId == entry.Request.CommandId);
            if (commandIndex >= 0 && commands[commandIndex].Phase == RunnerPhase.Delivered && commands[commandIndex].Retirement is null
                && commands[commandIndex].LastMessageId != entry.MessageId)
            {
                commands[commandIndex] = commands[commandIndex] with { Turn = turn, LastMessageId = entry.MessageId, Progress = null, ReportedProgress = null };
            }
            changed = true;
        }
        if (changed) Persist(new RunnerJournal(commands, requests));
    }

    private RunnerCommandEntry Command(string id) =>
        State().Commands.FirstOrDefault(entry => entry.CommandId == id) ?? throw new RunnerFailure("unknown_command", "The command is not in this account's journal.");

    private RunnerRequestEntry Request(string id) =>
        State().Requests.FirstOrDefault(entry => entry.RequestId == id) ?? throw new RunnerFailure("unknown_request", "The request is not in this account's journal.");

    private void SaveCommand(RunnerCommandEntry entry)
    {
        var current = State();
        Persist(current with { Commands = current.Commands.Select(item => item.CommandId == entry.CommandId ? entry : item).ToValueList() });
    }

    private void SaveRequest(RunnerRequestEntry entry)
    {
        var current = State();
        Persist(current with { Requests = current.Requests.Select(item => item.RequestId == entry.RequestId ? entry : item).ToValueList() });
    }

    /// <summary>Bounds one native or HTTP operation. On timeout the caller goes on with <c>operation_timeout</c> while the operation is cancelled; its outcome stays uncertain.</summary>
    private async Task<T> Local<T>(Func<CancellationToken, Task<T>> operation, CancellationToken cancellationToken)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var task = operation(linked.Token);
        try
        {
            return await task.WaitAsync(operationTimeout, cancellationToken).ConfigureAwait(false);
        }
        catch (TimeoutException) when (!task.IsCompleted)
        {
            await linked.CancelAsync().ConfigureAwait(false);
            _ = task.ContinueWith(finished => finished.Exception, TaskScheduler.Default);
            throw new RunnerFailure("operation_timeout", "The computer took too long to answer.");
        }
    }

    private Task Local(Func<CancellationToken, Task> operation, CancellationToken cancellationToken) =>
        Local(async token =>
        {
            await operation(token).ConfigureAwait(false);
            return true;
        }, cancellationToken);

    // Rules

    private bool CanReplayCreation(RunnerCommandEntry entry) => entry.Command.Kind == RunnerCommandKind.Attach || (entry.CreationReplayable && adapter.ReplayableCreation);

    private bool CanReplaySend(bool pinned) => pinned && adapter.ReplayableSend;

    /// <summary>Why nothing may happen to this command's session now, or null.</summary>
    private RunnerError? Closed(RunnerCommandEntry? entry)
    {
        var now = access();
        if (now == RunnerAccess.Off) return new RunnerError("remote_access_off", "This computer no longer takes anything from other devices.");
        if (entry?.Command.Kind == RunnerCommandKind.Attach && now != RunnerAccess.All) return AccessRevoked();
        if (entry?.Retirement is not null) return new RunnerError("command_session_retired", "This remote session is no longer connected.");
        return null;
    }

    private static RunnerError? Definitive(Exception error) =>
        error is RunnerFailure { IsDefinitive: true } failure ? new RunnerError(failure.Code, failure.Message) : null;

    private static RunnerError AmbiguousSend(RunnerReceipt receipt) =>
        new("ambiguous_send", $"The computer couldn't confirm the message was sent to session {receipt.SessionId}. Check the session on the computer before sending it again; it will not be sent again automatically.");

    private static RunnerError AmbiguousAnswer() =>
        new("ambiguous_answer", "The answer may already have reached the session. Check it on the computer before answering again; it will not be sent again automatically.");

    private static RunnerError AmbiguousCreation() =>
        new("ambiguous_creation", "Starting the session was interrupted before it was recorded. Check the computer; this command will not start another session.");

    private static RunnerError UnknownReceipt() => new("unknown_receipt", "Connect to this session again.");

    private static RunnerError AccessRevoked() => new("session_access_denied", "This computer no longer allows sessions that were started on it.");

    private static RunnerError TasksOff() => new("remote_access_off", "This computer doesn't take tasks from other devices.");

    // Commands

    private async Task FlushCommandAsync(string id, CancellationToken cancellationToken)
    {
        var entry = Command(id);
        if (entry.Completion is not { } completion || entry.CompletionAcknowledged) return;
        await Local(token => transport.CompleteAsync(id, completion, token), cancellationToken).ConfigureAwait(false);
        SaveCommand(Command(id) with { CompletionAcknowledged = true });
    }

    private async Task FlushRequestAsync(string id, CancellationToken cancellationToken)
    {
        var entry = Request(id);
        if (entry.Completion is not { } completion || entry.CompletionAcknowledged) return;
        await Local(token => transport.CompleteRequestAsync(id, completion, token), cancellationToken).ConfigureAwait(false);
        SaveRequest(Request(id) with { CompletionAcknowledged = true });
    }

    private void Fail(string id, RunnerError error) => SaveCommand(Command(id) with { Phase = RunnerPhase.Failed, Completion = new RunnerCompletion.Failed(error) });

    private async Task AttachPreparedAsync(RunnerCommand value, CancellationToken cancellationToken)
    {
        var id = value.CommandId;
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (value.ExpiresAt <= clock()) throw new RunnerFailure("expired", "The command expired before the session could be attached.");
            var now = access();
            if (now == RunnerAccess.Off) throw new RunnerFailure("remote_access_off", TasksOff().Message);
            if (now != RunnerAccess.All) throw new RunnerFailure("session_access_denied", "This computer only allows sessions that were started remotely.");
            if (value.SessionId is not { } sessionId || value.WorkspaceId is not { } workspaceId)
                throw new RunnerFailure("session_unavailable", "That session is not in this folder on this computer.");
            if (State().Commands.FirstOrDefault(entry => entry.Command.Kind == RunnerCommandKind.Create && entry.Phase != RunnerPhase.Failed && entry.Retirement is null
                    && entry.Receipt?.SessionId == sessionId && entry.Receipt?.WorkspaceId == workspaceId) is { } creator)
            {
                throw new RunnerFailure("session_already_attached", creator.Phase == RunnerPhase.Delivered
                    ? "This session is already reachable through another command."
                    : "Another command on this computer still holds this session.");
            }
            var receipt = await Local(token => adapter.AttachAsync(value, token), cancellationToken).ConfigureAwait(false);
            if (receipt.SessionId != sessionId || receipt.WorkspaceId != workspaceId)
                throw new RunnerFailure("invalid_receipt", "The computer answered for a different session than the one to attach.");
            // The newest attach holds the session: earlier attaches to it are dropped, and what they had not finished
            // fails, so the session is never touched again for them.
            var current = State();
            var position = current.Commands.ToList().FindIndex(entry => entry.CommandId == id);
            if (position < 0) position = current.Commands.Count;
            var superseded = current.Commands.Take(position)
                .Where(entry => entry.Command.Kind == RunnerCommandKind.Attach && entry.Command.SessionId == sessionId && entry.Command.WorkspaceId == workspaceId)
                .Select(entry => entry.CommandId).ToHashSet();
            var commands = current.Commands.Where(entry => !superseded.Contains(entry.CommandId))
                .Select(entry => entry.CommandId != id ? entry : entry with { Phase = RunnerPhase.Delivered, Receipt = receipt, Completion = new RunnerCompletion.Delivered(receipt) })
                .ToValueList();
            var requests = new List<RunnerRequestEntry>();
            foreach (var entry in current.Requests)
            {
                if (!superseded.Contains(entry.Request.CommandId) || entry.Completion is RunnerRequestCompletion.Failed)
                {
                    requests.Add(entry);
                    continue;
                }
                if (entry.Completion is not null) continue;
                var dispatchedSend = entry.Request.Call is RunnerCall.Send && entry.Turn is not null;
                var dispatchedAnswer = entry.Request.Call is RunnerCall.Answer && entry.MessageId is not null;
                requests.Add(entry with
                {
                    Completion = new RunnerRequestCompletion.Failed(dispatchedSend ? AmbiguousSend(receipt) : dispatchedAnswer ? AmbiguousAnswer() : UnknownReceipt()),
                });
            }
            Persist(new RunnerJournal(commands, requests));
        }
        catch (Exception error)
        {
            if (cancellationToken.IsCancellationRequested || poisoned) throw;
            if (Definitive(error) is not { } proven) throw;
            Fail(id, proven);
        }
    }

    private async Task CreatePreparedAsync(string id, bool firstAttempt, CancellationToken cancellationToken)
    {
        var entry = Command(id);
        if (entry.Phase != RunnerPhase.Prepared) return;
        if (entry.Command.Kind == RunnerCommandKind.Attach)
        {
            await AttachPreparedAsync(entry.Command, cancellationToken).ConfigureAwait(false);
            return;
        }
        if (!firstAttempt && !CanReplayCreation(entry))
        {
            Fail(id, AmbiguousCreation());
            return;
        }
        cancellationToken.ThrowIfCancellationRequested();
        if (entry.Command.ExpiresAt <= clock())
        {
            Fail(id, new RunnerError("expired", "The command expired before the session could be started."));
            return;
        }
        if (access() == RunnerAccess.Off)
        {
            Fail(id, TasksOff());
            return;
        }
        try
        {
            var command = entry.Command;
            var receipt = await Local(token => adapter.CreateAsync(command, token), cancellationToken).ConfigureAwait(false);
            if (command.WorkspaceId is { } workspaceId && receipt.WorkspaceId != workspaceId)
                throw new RunnerFailure("invalid_data", "The session was started in a different folder.");
            if (entry.CreationReplayable && receipt.SessionId != entry.IntendedSessionId)
                throw new RunnerFailure("invalid_data", "A replayable start must use the journal's session id.");
            SaveCommand(Command(id) with { Phase = RunnerPhase.Created, Receipt = receipt });
        }
        catch (Exception error)
        {
            if (cancellationToken.IsCancellationRequested) throw;
            if (Definitive(error) is not { } proven) throw;
            Fail(id, proven);
        }
    }

    private async Task<RunnerCompletion> DeliverAsync(string id, CancellationToken cancellationToken)
    {
        var entry = Command(id);
        if (entry.Completion is { } done) return done;
        if (entry.Turn is not null && entry.Receipt is { } pinned && !CanReplaySend(entry.SendReplayable))
        {
            Fail(id, AmbiguousSend(pinned));
            return Command(id).Completion!;
        }
        if (entry.Command.ExpiresAt <= clock())
        {
            Fail(id, new RunnerError("expired", "The command expired before its next step."));
            return Command(id).Completion!;
        }
        if (access() == RunnerAccess.Off)
        {
            if (entry.Turn is not null && entry.Receipt is { } sent) Fail(id, AmbiguousSend(sent));
            else Fail(id, TasksOff());
            return Command(id).Completion!;
        }
        if (entry.Receipt is not { } receipt) throw new RunnerFailure("ambiguous_creation", "A missing session receipt cannot be replayed.");
        if (entry.Command.Prompt is { } prompt && entry.PromptMessageId is { } messageId)
        {
            if (entry.Turn is null)
            {
                var baseline = await Local(token => adapter.ObserveAsync(receipt, token), cancellationToken).ConfigureAwait(false);
                cancellationToken.ThrowIfCancellationRequested();
                entry = Command(id);
                entry = entry with
                {
                    SendReplayable = CanReplaySend(entry.SendReplayable),
                    Turn = new RunnerTurn(messageId, baseline.Progress.MessageCount, false),
                    LastMessageId = messageId,
                };
                SaveCommand(entry);
            }
            try
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (entry.Command.ExpiresAt <= clock() || access() == RunnerAccess.Off) return await DeliverAsync(id, cancellationToken).ConfigureAwait(false);
                var model = entry.Command.Model;
                var result = await Local(token => adapter.SendAsync(receipt, prompt, messageId, model, token), cancellationToken).ConfigureAwait(false);
                if (result.MessageId is { } returned && returned != messageId) throw new RunnerFailure("invalid_data", "The engine returned a different message id.");
            }
            catch (Exception error)
            {
                if (poisoned) throw;
                var proven = Definitive(error);
                var cancelled = cancellationToken.IsCancellationRequested;
                var uncertain = proven?.Code == "ambiguous_send" || (!CanReplaySend(entry.SendReplayable) && (cancelled || proven is null));
                if (!uncertain && (cancelled || proven is null)) throw;
                Fail(id, uncertain ? AmbiguousSend(receipt) : proven!);
                cancellationToken.ThrowIfCancellationRequested();
                return Command(id).Completion!;
            }
        }
        var latest = Command(id) with { Phase = RunnerPhase.Delivered, Completion = new RunnerCompletion.Delivered(receipt) };
        SaveCommand(latest);
        return latest.Completion!;
    }

    // Requests

    private void Admit(RunnerRequest value)
    {
        var current = State();
        var holder = current.Commands.FirstOrDefault(entry => entry.CommandId == value.CommandId && entry.Phase == RunnerPhase.Delivered
            && entry.Receipt?.SessionId == value.SessionId && entry.Receipt?.WorkspaceId == value.WorkspaceId);
        RunnerRequestCompletion? completion = Closed(holder) is { } refusal ? new RunnerRequestCompletion.Failed(refusal)
            : holder is null ? new RunnerRequestCompletion.Failed(UnknownReceipt()) : null;
        string? messageId = null;
        switch (value.Call)
        {
            case RunnerCall.Send send:
                messageId = send.Input.MessageId ?? StableMessageId(value.RequestId);
                if (holder is not null && completion is null)
                {
                    var prior = current.Requests.FirstOrDefault(entry => entry.Request.Call is RunnerCall.Send && entry.Request.CommandId == value.CommandId && entry.MessageId == messageId);
                    (string? Prompt, RunnerModel? Model)? original = holder.PromptMessageId == messageId ? (holder.Command.Prompt, holder.Command.Model) : null;
                    var fingerprint = original;
                    if (fingerprint is null && prior?.Request.Call is RunnerCall.Send previous) fingerprint = (previous.Input.Prompt, previous.Input.Model);
                    if (fingerprint is { } known && (known.Prompt != send.Input.Prompt || known.Model != send.Input.Model))
                        completion = new RunnerRequestCompletion.Failed(new RunnerError("message_conflict", "A message id cannot be reused with a different message."));
                    else if (original is not null || prior?.Completion is RunnerRequestCompletion.Done)
                        completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Send(messageId, true));
                }
                break;
            case RunnerCall.Stop stop:
                messageId = stop.MessageId ?? holder?.LastMessageId;
                break;
            case RunnerCall.Answer answer:
                if (holder is not null && completion is null && current.Requests.Any(entry => entry.Request.Call is RunnerCall.Answer earlier
                        && entry.Completion is RunnerRequestCompletion.Done && entry.Request.CommandId == value.CommandId && earlier.Value.RequestId == answer.Value.RequestId))
                    completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Answer(answer.Value.RequestId, true));
                break;
        }
        Persist(current with
        {
            Requests =
            [
                .. current.Requests,
                new RunnerRequestEntry { Request = value, SendReplayable = adapter.ReplayableSend, MessageId = messageId, Completion = completion },
            ],
        });
    }

    private RunnerCommandEntry? Holder(RunnerRequestEntry entry) =>
        State().Commands.FirstOrDefault(command => command.CommandId == entry.Request.CommandId && command.Phase == RunnerPhase.Delivered
            && command.Receipt?.SessionId == entry.Request.SessionId && command.Receipt?.WorkspaceId == entry.Request.WorkspaceId);

    private async Task<RunnerRequestCompletion> PerformRequestAsync(string id, CancellationToken cancellationToken)
    {
        var entry = Request(id);
        if (entry.Completion is { } finished) return finished;
        cancellationToken.ThrowIfCancellationRequested();
        static RunnerReceipt ReceiptOf(RunnerRequestEntry e) => new(e.Request.SessionId, e.Request.WorkspaceId);
        RunnerRequestCompletion completion;
        var applyTurn = false;
        var holder = Holder(entry);
        var refusal = Closed(holder);
        var isSend = entry.Request.Call is RunnerCall.Send;
        var isAnswer = entry.Request.Call is RunnerCall.Answer;
        if (isSend && entry.Turn is not null && !CanReplaySend(entry.SendReplayable))
        {
            completion = new RunnerRequestCompletion.Failed(AmbiguousSend(ReceiptOf(entry)));
            applyTurn = true;
        }
        else if (entry.Request.ExpiresAt <= clock())
        {
            completion = new RunnerRequestCompletion.Failed(isAnswer && entry.MessageId is not null ? AmbiguousAnswer()
                : new RunnerError("expired", "The request expired before the computer could act on it."));
            applyTurn = entry.Turn is not null;
        }
        else if (refusal is not null)
        {
            completion = new RunnerRequestCompletion.Failed(isAnswer && entry.MessageId is not null ? AmbiguousAnswer()
                : isSend && entry.Turn is not null ? AmbiguousSend(ReceiptOf(entry)) : refusal);
            applyTurn = entry.Turn is not null;
        }
        else if (holder?.Receipt is { } receipt)
        {
            var earlier = State().Requests.TakeWhile(request => request.RequestId != id)
                .Any(request => request.Request.Call is not RunnerCall.Read && request.Request.CommandId == entry.Request.CommandId && request.Completion is null);
            if (earlier && entry.Request.Call is not RunnerCall.Read)
                throw new RunnerFailure("request_in_progress", "An earlier request for this session must finish first.");
            try
            {
                switch (entry.Request.Call)
                {
                    case RunnerCall.Read read:
                        var page = await Local(token => adapter.ReadAsync(receipt, read.Input, token), cancellationToken).ConfigureAwait(false);
                        completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Read(page));
                        break;
                    case RunnerCall.Send send:
                        if (entry.MessageId is not { } messageId) throw new RunnerFailure("invalid_data", "A send needs a message id.");
                        if (entry.Turn is null)
                        {
                            var baseline = await Local(token => adapter.ObserveAsync(receipt, token), cancellationToken).ConfigureAwait(false);
                            cancellationToken.ThrowIfCancellationRequested();
                            entry = Request(id);
                            entry = entry with { SendReplayable = CanReplaySend(entry.SendReplayable), Turn = new RunnerTurn(messageId, baseline.Progress.MessageCount, false) };
                            SaveRequest(entry);
                        }
                        cancellationToken.ThrowIfCancellationRequested();
                        if (entry.Request.ExpiresAt <= clock() || Closed(holder) is not null) return await PerformRequestAsync(id, cancellationToken).ConfigureAwait(false);
                        var result = await Local(token => adapter.SendAsync(receipt, send.Input.Prompt, messageId, send.Input.Model, token), cancellationToken).ConfigureAwait(false);
                        if (result.MessageId is { } returned && returned != messageId) throw new RunnerFailure("invalid_data", "The engine returned a different message id.");
                        completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Send(result.MessageId ?? messageId, result.AlreadyPresent));
                        applyTurn = true;
                        break;
                    case RunnerCall.Answer answer:
                        var replay = entry.MessageId is not null;
                        if (!replay)
                        {
                            entry = entry with { MessageId = answer.Value.RequestId };
                            SaveRequest(entry);
                        }
                        cancellationToken.ThrowIfCancellationRequested();
                        if (Closed(holder) is not null) return await PerformRequestAsync(id, cancellationToken).ConfigureAwait(false);
                        try
                        {
                            await Local(token => adapter.AnswerAsync(receipt, answer.Value, token), cancellationToken).ConfigureAwait(false);
                            completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Answer(answer.Value.RequestId, false));
                        }
                        catch (RunnerFailure failure) when (replay && failure.Code == "stale_request")
                        {
                            completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Answer(answer.Value.RequestId, true));
                        }
                        break;
                    case RunnerCall.Stop stop:
                        if (stop.MessageId is null && entry.MessageId is { } pinnedTurn && holder.LastMessageId != pinnedTurn)
                        {
                            completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(false, "different_turn"));
                        }
                        else if (entry.MessageId is { } pinned)
                        {
                            var stopped = await Local(token => adapter.StopAsync(receipt, pinned, token), cancellationToken).ConfigureAwait(false);
                            completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(stopped.Stopped, stopped.Reason));
                        }
                        else
                        {
                            completion = new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(false, null));
                        }
                        break;
                    default:
                        throw new InvalidOperationException();
                }
            }
            catch (Exception error)
            {
                if (poisoned) throw;
                var latest = Request(id);
                var proven = Definitive(error);
                var cancelled = cancellationToken.IsCancellationRequested;
                var uncertainSend = latest.Request.Call is RunnerCall.Send && latest.Turn is not null
                    && (proven?.Code == "ambiguous_send" || (!CanReplaySend(latest.SendReplayable) && (cancelled || proven is null)));
                if (uncertainSend)
                {
                    completion = new RunnerRequestCompletion.Failed(AmbiguousSend(receipt));
                    applyTurn = true;
                }
                else
                {
                    if (cancelled) throw;
                    if (proven is null) throw;
                    completion = new RunnerRequestCompletion.Failed(proven);
                }
            }
        }
        else
        {
            completion = new RunnerRequestCompletion.Failed(UnknownReceipt());
        }
        entry = Request(id);
        var current = State();
        var commands = current.Commands;
        if (applyTurn && holder is not null && holder.Retirement is null && entry.Turn is { } turn && holder.LastMessageId != entry.MessageId)
        {
            commands = commands.Select(command => command.CommandId != holder.CommandId ? command
                : command with { Turn = turn, LastMessageId = entry.MessageId, Progress = null, ReportedProgress = null }).ToValueList();
        }
        var completed = entry with { Completion = completion };
        Persist(new RunnerJournal(commands, current.Requests.Select(request => request.RequestId == id ? completed : request).ToValueList()));
        cancellationToken.ThrowIfCancellationRequested();
        return completion;
    }

    // Progress

    private async Task<bool> ReportProgressAsync(string id, RunnerProgress progress, bool refresh, CancellationToken cancellationToken)
    {
        var entry = Command(id);
        if (entry.Receipt is not { } receipt || Closed(entry) is not null) return false;
        try
        {
            if (refresh)
            {
                var hadPrevious = tailPush.TryGetValue(id, out var previous);
                if (hadPrevious && clock() - previous.At < tailInterval) return false;
                var tail = await Local(token => adapter.ReadTailAsync(receipt, 20, token), cancellationToken).ConfigureAwait(false);
                var digest = tail.MessagesDigest;
                if (hadPrevious && previous.Digest == digest)
                {
                    tailPush[id] = (digest, clock());
                    return false;
                }
                await Local(token => transport.ReportAsync(id, new RunnerProgressReport(progress, tail), token), cancellationToken).ConfigureAwait(false);
                tailPush[id] = (digest, clock());
                refreshedAt[id] = progress.ObservedAt;
            }
            else
            {
                RunnerReadResult? tail = null;
                try
                {
                    tail = await Local(token => adapter.ReadTailAsync(receipt, 20, token), cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                }
                await Local(token => transport.ReportAsync(id, new RunnerProgressReport(progress, tail), token), cancellationToken).ConfigureAwait(false);
                if (tail is not null) tailPush[id] = (tail.MessagesDigest, clock());
            }
            reportBackoff.Remove(id);
        }
        catch (RunnerReportRejection rejection)
        {
            var latest = Command(id);
            switch (rejection.Code)
            {
                case "command_not_found" or "command_session_retired":
                    SaveCommand(latest with { Progress = null, Retirement = rejection.Code });
                    break;
                case "command_session_stale":
                    var last = Math.Max(latest.LastObservedAt ?? -1, rejection.LastObservedAt ?? -1);
                    if (latest.Progress is not null || last != (latest.LastObservedAt ?? -1))
                        SaveCommand(latest with { Progress = null, LastObservedAt = last < 0 ? null : last });
                    break;
                default:
                    if (latest.Progress is not null) SaveCommand(latest with { Progress = null });
                    break;
            }
            return false;
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            var attempts = Math.Min(5, (reportBackoff.TryGetValue(id, out var backoff) ? backoff.Attempts : 0) + 1);
            var delay = Math.Min(60_000L, 5_000L << (attempts - 1));
            reportBackoff[id] = (attempts, clock() + delay);
            throw;
        }
        if (!refresh) SaveCommand(Command(id) with { Progress = null, ReportedProgress = progress });
        return true;
    }

    private async Task WatchAsync(string id, CancellationToken cancellationToken)
    {
        var entry = Command(id);
        if (entry.Phase != RunnerPhase.Delivered || entry.Receipt is not { } receipt || !entry.CompletionAcknowledged || Closed(entry) is not null) return;
        if (State().Requests.Any(request => request.Request.Call is RunnerCall.Send && request.Request.CommandId == id && request.Completion is null)) return;
        if (reportBackoff.TryGetValue(id, out var backoff) && backoff.RetryAt > clock()) return;
        if (entry.Progress is { } queued)
        {
            if (!await ReportProgressAsync(id, queued, false, cancellationToken).ConfigureAwait(false)) return;
            entry = Command(id);
        }
        if (Closed(entry) is not null) return;
        var observation = await Local(token => adapter.ObserveAsync(receipt, token), cancellationToken).ConfigureAwait(false);
        var progress = observation.Progress;
        var turn = entry.Turn;
        if (turn is { } current)
        {
            var active = progress.Status is RunnerStatus.Running or RunnerStatus.Waiting;
            if (active && !current.SeenActive) current = current with { SeenActive = true };
            var knownCounts = current.BaselineMessageCount is not null && progress.MessageCount is not null;
            var counted = knownCounts && progress.MessageCount!.Value >= current.BaselineMessageCount!.Value + 2;
            var answered = observation.LastUserMessageId == current.MessageId && observation.RepliedAfterLastUser;
            var newMessages = counted || answered;
            if (!active && !current.SeenActive && !newMessages)
                progress = progress with { Status = RunnerStatus.Running, WaitingFor = null, FinalText = null, Error = null };
            else if (!active && knownCounts && !newMessages)
                progress = progress with { FinalText = null };
            turn = current;
        }
        if (progress.Status is RunnerStatus.Running or RunnerStatus.Waiting) progress = progress with { FinalText = null, Error = null };
        long NextObservedAt(long observed) => Math.Max(observed, Math.Max(entry.LastObservedAt ?? -1, refreshedAt.GetValueOrDefault(id, -1)) + 1);
        if (!progress.SameObservation(entry.ReportedProgress))
        {
            progress = progress with { ObservedAt = NextObservedAt(progress.ObservedAt) };
            entry = entry with { Turn = turn, Progress = progress, LastObservedAt = progress.ObservedAt };
            SaveCommand(entry);
            await ReportProgressAsync(id, progress, false, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            if (turn != entry.Turn)
            {
                entry = entry with { Turn = turn };
                SaveCommand(entry);
            }
            if (progress.Status is RunnerStatus.Running or RunnerStatus.Waiting)
            {
                progress = progress with { ObservedAt = NextObservedAt(progress.ObservedAt) };
                await ReportProgressAsync(id, progress, true, cancellationToken).ConfigureAwait(false);
            }
        }
    }
}
