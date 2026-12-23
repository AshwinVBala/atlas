using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

/// <summary>
/// Turns the console's commands into engine actions on this PC, through <see cref="IRunnerEngine"/>. Creation and
/// sending are replayable: a session's id is chosen from its command, and a message's id from the console, so the engine
/// never starts a second session or adds a second message when the runner retries after a crash or a lost answer.
/// Ported from the Mac app's <c>RunnerEngineAdapter.swift</c>.
/// </summary>
public sealed class RunnerEngineAdapter(IRunnerEngine engine, RunnerFolderBook folderBook, string owner, Func<long>? clock = null) : IRunnerAdapter
{
    private readonly Func<long> clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public IRunnerEngine Engine { get; } = engine;
    public RunnerFolderBook FolderBook { get; } = folderBook;
    /// <summary>The journal partition: marks the sessions this account's runner started.</summary>
    public string Owner { get; } = owner;

    public bool ReplayableCreation => true;
    public bool ReplayableSend => true;

    internal const int MessageWindow = 200;
    internal const int TailLimit = 20;
    internal const string SessionGone = "That session is not on this computer anymore.";

    // Folders and models

    /// <summary>The folder a command names: a sidebar folder, else one this PC reported before that is still on disk (it joins the sidebar again). Without a folder, the active one.</summary>
    internal async Task<(string Id, string Path)> FolderAsync(string? workspaceId, bool mayAdd)
    {
        var folders = await Engine.FoldersAsync().ConfigureAwait(false);
        FolderBook.Remember(folders.Select(folder => folder.Path));
        if (workspaceId is null)
        {
            if (folders.FirstOrDefault(folder => folder.Active) is not { } active)
                throw new RunnerFailure("workspace_unavailable", "No folder is open on this PC. Choose a folder on the phone, or open one on the PC.");
            if (!IsFolder(active.Path)) throw Missing(active.Path);
            return (RunnerWorkspaceId.Make(active.Path), active.Path);
        }
        if (folders.FirstOrDefault(folder => RunnerWorkspaceId.Make(folder.Path) == workspaceId) is { } listed)
        {
            if (!IsFolder(listed.Path)) throw Missing(listed.Path);
            return (workspaceId, listed.Path);
        }
        if (FolderBook.PathFor(workspaceId) is not { } remembered) throw new RunnerFailure("workspace_unavailable", "That folder isn't on this PC.");
        if (!mayAdd || !IsFolder(remembered) || !await Engine.IncludeFolderAsync(remembered).ConfigureAwait(false)) throw Missing(remembered);
        return (workspaceId, remembered);
    }

    private static RunnerFailure Missing(string path) => new("workspace_unavailable", $"The folder {WorkspacePath.DisplayName(path)} is no longer on this PC.");

    internal static bool IsFolder(string path) => Directory.Exists(path);

    /// <summary>The console names its models <c>lpr_seyali/&lt;id&gt;</c>; the engine runs them as <c>paraframes/&lt;id&gt;</c>.</summary>
    public static EngineModelRef EngineModel(RunnerModel model) =>
        new(model.ProviderId == ModelCatalog.ConsoleProviderID ? ModelCatalog.EngineProviderID : model.ProviderId, model.ModelId, model.Variant);

    public static RunnerModel? ConsoleModel(EngineModelRef? model) => model is null ? null
        : new RunnerModel(model.ProviderID == ModelCatalog.EngineProviderID ? ModelCatalog.ConsoleProviderID : model.ProviderID, model.Id, model.Variant);

    /// <summary>True when <paramref name="directory"/> is the folder or inside it. Windows paths compare without regard to letter case.</summary>
    public static bool Inside(string? directory, string folder)
    {
        if (string.IsNullOrEmpty(directory)) return false;
        var style = RunnerWorkspaceId.IsWindowsPath(folder) ? PathStyle.Windows : WorkspacePath.CurrentStyle;
        var target = WorkspacePath.Normalize(directory, style: style);
        var comparison = style == PathStyle.Windows ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        return string.Equals(target, folder, comparison) || WorkspacePath.IsAncestor(folder, target, style);
    }

    /// <summary>Only an explicit refusal proves nothing happened. A connection that was refused never reached the engine.</summary>
    internal static Exception Classify(Exception error, string? notFound = null)
    {
        switch (error)
        {
            case RunnerFailure or OperationCanceledException:
                return error;
            case SeyaliException { Kind: SeyaliErrorKind.EngineUnavailable }:
                return RunnerFailure.Unreachable;
            case SeyaliException { Kind: SeyaliErrorKind.Http, Status: 400 or 401 or 403 or 404 or 409 or 422 } http:
                if (http.Status == 404 && notFound is not null) return new RunnerFailure("session_unavailable", notFound);
                var detail = http.Message.Length == 0 ? $"The engine refused the request ({http.Code ?? http.Status.ToString()})." : http.Message;
                return new RunnerFailure(http.Status == 409 ? "conflict" : "execution_failed", RunnerError.Prefix(detail, 2000));
            case HttpRequestException { InnerException: SocketException { SocketErrorCode: SocketError.ConnectionRefused or SocketError.HostNotFound } }:
            case HttpRequestException { HttpRequestError: HttpRequestError.NameResolutionError }:
                return RunnerFailure.Unreachable;
            default:
                return error;
        }
    }

    private static bool IsNotFound(Exception error) => error is SeyaliException { Kind: SeyaliErrorKind.Http, Status: 404 };

    // Adapter

    public async Task<RunnerReceipt> CreateAsync(RunnerCommand command, CancellationToken cancellationToken)
    {
        var folder = await FolderAsync(command.WorkspaceId, mayAdd: true).ConfigureAwait(false);
        var id = RunnerCore.SessionIdForCommand(command.CommandId);
        var metadata = new JsonObject { ["seyaliRemoteCommand"] = command.CommandId, ["seyaliRemoteOwner"] = Owner };
        RunnerEngineSession session;
        try
        {
            session = await Engine.CreateSessionAsync(folder.Path, id, command.Title, command.Model is null ? null : EngineModel(command.Model), metadata, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            throw Classify(error);
        }
        // The same id from another command or account is never taken over.
        if (session.Id != id || session.Metadata.Str("seyaliRemoteCommand") != command.CommandId || session.Metadata.Str("seyaliRemoteOwner") != Owner
            || !Inside(session.Directory, folder.Path))
            throw new RunnerFailure("session_conflict", "Another session on this PC already uses this task's id.");
        await Engine.SessionStartedAsync(session).ConfigureAwait(false);
        return new RunnerReceipt(id, folder.Id);
    }

    public async Task<RunnerReceipt> AttachAsync(RunnerCommand command, CancellationToken cancellationToken)
    {
        var unavailable = new RunnerFailure("session_unavailable", "That session is not in this folder on this computer.");
        if (command.SessionId is not { } sessionId || command.WorkspaceId is not { } workspaceId) throw unavailable;
        var listed = (await Engine.FoldersAsync().ConfigureAwait(false)).FirstOrDefault(folder => RunnerWorkspaceId.Make(folder.Path) == workspaceId) ?? throw unavailable;
        RunnerEngineSession session;
        try
        {
            session = await Engine.SessionAsync(sessionId, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            if (IsNotFound(error)) throw unavailable;
            throw Classify(error);
        }
        if (session.ParentID is not null || !Inside(session.Directory, listed.Path)) throw unavailable;
        return new RunnerReceipt(sessionId, workspaceId);
    }

    public async Task<RunnerSendResult> SendAsync(RunnerReceipt receipt, string prompt, string messageId, RunnerModel? model, CancellationToken cancellationToken)
    {
        try
        {
            var recent = await Engine.MessagesAsync(receipt.SessionId, 50, cancellationToken).ConfigureAwait(false);
            if (recent.Any(message => message is EngineMessage.User user && user.Id == messageId)) return new RunnerSendResult(messageId, true);
            if (model is not null)
            {
                var wanted = EngineModel(model);
                var session = await Engine.SessionAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
                if (session.Model?.SameModel(wanted) != true) await Engine.SwitchModelAsync(receipt.SessionId, wanted, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (Exception error)
        {
            throw Classify(error, SessionGone);
        }
        try
        {
            await Engine.PromptAsync(receipt.SessionId, messageId, prompt, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            throw Classify(error, SessionGone);
        }
        return new RunnerSendResult(messageId, false);
    }

    /// <summary>Everything the session has open, permissions first, with the forms behind its questions.</summary>
    internal async Task<(List<RunnerPending> Items, Dictionary<string, RunnerTranscript.Form> Forms)> OpenRequestsAsync(string sessionId, CancellationToken cancellationToken)
    {
        var permissions = await Engine.PermissionsAsync(sessionId, cancellationToken).ConfigureAwait(false);
        var rows = await Engine.FormsAsync(sessionId, cancellationToken).ConfigureAwait(false);
        var items = permissions.Where(permission => permission.SessionID == sessionId).Select(RunnerTranscript.Pending).ToList();
        var forms = new Dictionary<string, RunnerTranscript.Form>();
        foreach (var row in rows)
        {
            if (row.Str("sessionID") is { } sessionOwner && sessionOwner != sessionId) continue;
            if (RunnerTranscript.FormOf(row) is not { } form) continue;
            forms[form.Pending.RequestId] = form;
            items.Add(form.Pending);
        }
        return (items, forms);
    }

    private async Task<RunnerReadResult> PageAsync(RunnerReceipt receipt, RunnerReadInput input, CancellationToken cancellationToken)
    {
        var session = await Engine.SessionAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
        var messages = await Engine.MessagesAsync(receipt.SessionId, MessageWindow, cancellationToken).ConfigureAwait(false);
        var running = await Engine.IsRunningAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
        List<RunnerPending>? items = null;
        try
        {
            items = (await OpenRequestsAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false)).Items.Take(RunnerTranscript.PendingItemsLimit).ToList();
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
        }
        var pending = running ? items?.FirstOrDefault() : null;
        var complete = RunnerTranscript.Visible(messages).Count < MessageWindow && messages.Count < MessageWindow;
        return RunnerTranscript.Page(messages, input, session.Title, running, pending, items, complete);
    }

    public async Task<RunnerReadResult> ReadAsync(RunnerReceipt receipt, RunnerReadInput input, CancellationToken cancellationToken)
    {
        try
        {
            return await PageAsync(receipt, input, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            throw Classify(error, SessionGone);
        }
    }

    public Task<RunnerReadResult> ReadTailAsync(RunnerReceipt receipt, int limit, CancellationToken cancellationToken) =>
        PageAsync(receipt, new RunnerReadInput("end", null, limit), cancellationToken);

    public async Task<RunnerStopResult> StopAsync(RunnerReceipt receipt, string messageId, CancellationToken cancellationToken)
    {
        try
        {
            var recent = await Engine.MessagesAsync(receipt.SessionId, 50, cancellationToken).ConfigureAwait(false);
            var lastUser = recent.LastOrDefault(message => message is EngineMessage.User)?.Id;
            if (lastUser != messageId) return new RunnerStopResult(false, "different_turn");
            var stopped = await Engine.InterruptAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
            return new RunnerStopResult(stopped, null);
        }
        catch (Exception error)
        {
            throw Classify(error, SessionGone);
        }
    }

    public async Task<RunnerObservation> ObserveAsync(RunnerReceipt receipt, CancellationToken cancellationToken)
    {
        RunnerEngineSession session;
        IReadOnlyList<EngineMessage> messages;
        bool running;
        try
        {
            session = await Engine.SessionAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
            messages = await Engine.MessagesAsync(receipt.SessionId, MessageWindow, cancellationToken).ConfigureAwait(false);
            running = await Engine.IsRunningAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (IsNotFound(error))
        {
            return new RunnerObservation(new RunnerProgress
            {
                Status = RunnerStatus.Error,
                Error = new RunnerError("session_not_found", "The local session is no longer available."),
                ObservedAt = clock(),
            });
        }
        RunnerPending? pending = null;
        if (running)
        {
            try
            {
                pending = (await OpenRequestsAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false)).Items.FirstOrDefault();
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
            }
        }
        var state = RunnerTranscript.StateOf(messages, running, pending?.Kind);
        var active = state.Status is RunnerStatus.Running or RunnerStatus.Waiting;
        var progress = new RunnerProgress
        {
            Status = state.Status,
            WaitingFor = state.WaitingFor,
            Engine = "v2",
            Model = ConsoleModel(session.Model),
            FinalText = state.FinalText,
            Error = state.Error,
            MessageCount = state.MessageCount,
            LatestStep = active ? RunnerTranscript.LatestStep(messages) : null,
            Pending = state.Status == RunnerStatus.Waiting ? pending : null,
            ObservedAt = clock(),
        };
        return new RunnerObservation(progress, state.LastUserMessageId, state.RepliedAfterLastUser);
    }

    /// <summary>Replies to one open permission or question, checked against the live request first. Never "always".</summary>
    public async Task AnswerAsync(RunnerReceipt receipt, RunnerAnswer answer, CancellationToken cancellationToken)
    {
        try
        {
            var open = await OpenRequestsAsync(receipt.SessionId, cancellationToken).ConfigureAwait(false);
            var named = open.Items.Where(item => item.RequestId == answer.RequestId).ToList();
            var wantsPermission = answer is RunnerAnswer.Permission;
            if (named.FirstOrDefault(item => (item.Kind == RunnerWaitingFor.Permission) == wantsPermission) is not { } item)
            {
                if (answer is RunnerAnswer.Dismiss && named.Count > 0)
                    throw new RunnerFailure("invalid_answer", "A permission can't be dismissed. Allow it once or reject it.");
                throw new RunnerFailure("stale_request", "That question or permission is no longer pending. Read the session again.");
            }
            switch (answer)
            {
                case RunnerAnswer.Permission permission:
                    var choice = permission.Decision switch
                    {
                        "once" => PermissionDecision.Once,
                        "reject" => PermissionDecision.Reject,
                        _ => throw new RunnerFailure("invalid_answer", "From another device a request can be allowed once or rejected."),
                    };
                    await Engine.ReplyPermissionAsync(receipt.SessionId, permission.RequestId, choice, cancellationToken).ConfigureAwait(false);
                    break;
                case RunnerAnswer.Dismiss dismiss:
                    await Engine.CancelFormAsync(receipt.SessionId, dismiss.RequestId, cancellationToken).ConfigureAwait(false);
                    break;
                case RunnerAnswer.Question question:
                    if (!open.Forms.TryGetValue(question.RequestId, out var form) || item is not RunnerPending.Question asked)
                        throw new RunnerFailure("stale_request", "That question is no longer pending.");
                    if (!form.Answerable) throw new RunnerFailure("invalid_answer", "This step can't be answered from here.");
                    var answers = question.Answers.Select(list => (IReadOnlyList<string>)list).ToList();
                    if (RunnerTranscript.AnswerRefusal(asked.Questions, answers) is { } refusal) throw new RunnerFailure("invalid_answer", refusal);
                    var values = RunnerTranscript.FormValues(form, answers);
                    await Engine.ReplyFormAsync(receipt.SessionId, question.RequestId, values, cancellationToken).ConfigureAwait(false);
                    break;
            }
        }
        catch (Exception error)
        {
            throw Classify(error, SessionGone);
        }
    }

    // What the console shows of this PC

    /// <summary>The PC's name and folders, each with the models the composer offers. Folders that are not on disk are left out.</summary>
    public async Task<RunnerInventory> InventoryAsync(string label, string appVersion)
    {
        var folders = (await Engine.FoldersAsync().ConfigureAwait(false)).Where(folder => IsFolder(folder.Path)).ToList();
        FolderBook.Remember(folders.Select(folder => folder.Path));
        var options = await Engine.ModelOptionsAsync().ConfigureAwait(false);
        var models = options.Take(200).Select(option =>
        {
            var name = option.Name.Trim();
            return new RunnerInventory.Model(option.AutomationRef.ProviderId, option.AutomationRef.ModelId, RunnerText.Prefix(name.Length == 0 ? option.AutomationRef.ModelId : name, 200));
        }).ToValueList();
        var preferred = options.FirstOrDefault(option => option.IsDefault) is { } chosen ? new RunnerModel(chosen.AutomationRef.ProviderId, chosen.AutomationRef.ModelId) : null;
        var workspaces = folders.Take(50).Select(folder => new RunnerInventory.Workspace(RunnerWorkspaceId.Make(folder.Path),
            RunnerText.Prefix(WorkspacePath.DisplayName(folder.Path), 120), folder.Active, "v2", preferred, models)).ToValueList();
        var trimmed = label.Trim();
        return new RunnerInventory(new RunnerInventory.ComputerInfo(RunnerText.Prefix(trimmed.Length == 0 ? "PC" : trimmed, 120), RunnerRegistration.Platform,
            RunnerText.Prefix(appVersion, 80)), workspaces);
    }

    /// <summary>The sessions of every folder, newest first, at most 100: what a phone may attach to while access is <c>all</c>.</summary>
    public async Task<ValueList<RunnerSessionReport.Session>> SessionListAsync(CancellationToken cancellationToken = default)
    {
        var listed = new List<RunnerSessionReport.Session>();
        foreach (var folder in await Engine.FoldersAsync().ConfigureAwait(false))
        {
            if (!IsFolder(folder.Path)) continue;
            var id = RunnerWorkspaceId.Make(folder.Path);
            try
            {
                foreach (var session in await Engine.SessionsAsync(folder.Path, 100, cancellationToken).ConfigureAwait(false))
                {
                    if (session.ParentID is not null || session.Archived) continue;
                    listed.Add(new RunnerSessionReport.Session(id, session.Id, RunnerText.Prefix(session.Title ?? "", 240), "v2",
                        Math.Max(0, (long)session.Updated), session.Busy));
                }
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                if (Classify(error) is RunnerFailure failure && failure.Code == RunnerFailure.Unreachable.Code) throw failure;
            }
        }
        var seen = new HashSet<string>();
        return listed.OrderByDescending(session => session.UpdatedAt).Where(session => seen.Add(session.SessionId)).Take(100).ToValueList();
    }
}
