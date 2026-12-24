using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Handoff;

/// <summary>What a return did, for the note in the session.</summary>
/// <remarks>
/// <see cref="Changed"/> counts files the cloud changed that are now changed on the PC too; <see cref="Skipped"/> lists paths
/// the cloud changed but did not send (too large, a link pointing outside, over the folder limit); <see cref="Resumed"/>
/// is true when the PC sent the continue prompt, so the task goes on here; <see cref="KeptExport"/> is where the PC's own
/// copy of the session was kept, when on disk.
/// </remarks>
public sealed record HandoffReturnOutcome(string HandoffId, string WorkspaceId, string SessionId, int Changed, ValueList<HandoffConflict> Conflicts,
    ValueList<string> Skipped, bool Resumed, string? KeptExport);

/// <summary>
/// Brings one session back from the cloud: downloads the return package and checks every hash, applies the files,
/// replaces the PC's copy of the session with the cloud's (keeping the PC's own export for 7 days), sends the continue
/// prompt when the cloud was mid-task, and acknowledges so the console deletes the cloud copy. Each step is recorded;
/// after a failure nothing is acknowledged, and running it again goes on from the step that failed. Ported from the Mac
/// app's <c>HandoffReturner.swift</c>.
/// </summary>
public sealed class HandoffReturner(HandoffConsole console, IHandoffEngine engine, HandoffStore store, string? scratch = null, PathStyle? style = null)
{
    private readonly string scratch = scratch ?? Path.GetTempPath();

    private static string LettersAndDigits(string text, bool underscore = false) =>
        new(text.Where(character => char.IsLetterOrDigit(character) || (underscore && character == '_')).ToArray());

    /// <summary><paramref name="folder"/> is the PC's folder of the handoff's workspace.</summary>
    public async Task<HandoffReturnOutcome> BringBackAsync(string handoffId, string folder, CancellationToken cancellationToken = default)
    {
        var package = await console.ReturnPackageAsync(handoffId, cancellationToken).ConfigureAwait(false);
        var progress = store.Progress(handoffId);
        var blobs = Path.Combine(scratch, $"seyali-return-{LettersAndDigits(handoffId, underscore: true)}");
        Remote.PrivateFile.CreateDirectory(blobs);
        async Task<string> FetchAsync(string hash)
        {
            var file = Path.Combine(blobs, hash);
            if (File.Exists(file)) return file;
            var data = await console.DownloadAsync(hash, cancellationToken).ConfigureAwait(false);
            var temporary = file + ".part";
            await File.WriteAllBytesAsync(temporary, data, cancellationToken).ConfigureAwait(false);
            File.Move(temporary, file, overwrite: true);
            return file;
        }
        if (!progress.FilesApplied)
        {
            var wanted = package.Changes.Where(change => change.Action == HandoffChangeAction.Write && change.Kind == HandoffKind.File && change.Sha256 is not null)
                .Select(change => change.Sha256!).Distinct().OrderBy(hash => hash, StringComparer.Ordinal);
            foreach (var hash in wanted) await FetchAsync(hash).ConfigureAwait(false);
            var applied = new HandoffApplier(folder, style).Apply(package.Changes, hash => File.ReadAllBytes(Path.Combine(blobs, hash)));
            progress = progress with { FilesApplied = true, Changed = applied.Applied.Count + applied.Merged.Count, Conflicts = applied.Conflicts.ToValueList() };
            store.SetProgress(progress, handoffId);
        }
        string? kept = null;
        if (!progress.SessionReplaced)
        {
            var session = await File.ReadAllBytesAsync(await FetchAsync(package.Session.Sha256).ConfigureAwait(false), cancellationToken).ConfigureAwait(false);
            if (HandoffExport.Info(session)?.Id != package.SessionId) throw HandoffFailure.Corrupt("The cloud sent another session.");
            kept = await ReplaceAsync(package.SessionId, session, folder, cancellationToken).ConfigureAwait(false);
            progress = progress with { SessionReplaced = true };
            store.SetProgress(progress, handoffId);
        }
        if (package.Resume && !progress.Resumed && package.ContinuePrompt is { } prompt)
        {
            var names = progress.Conflicts.Select(conflict => conflict.CloudCopy ?? conflict.Path).ToList();
            var listed = names.Count == 0 ? "" : $" Files both changed: {string.Join(", ", names)}.";
            await engine.PromptAsync(package.SessionId, $"msg_handoffback{LettersAndDigits(handoffId)}", prompt + listed, cancellationToken).ConfigureAwait(false);
            progress = progress with { Resumed = true };
            store.SetProgress(progress, handoffId);
        }
        await console.AcknowledgeAsync(handoffId, progress.Conflicts.Count, cancellationToken).ConfigureAwait(false);
        store.SetProgress(null, handoffId);
        store.SetCommitted(null, package.WorkspaceId, package.SessionId);
        try
        {
            Directory.Delete(blobs, recursive: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
        }
        return new HandoffReturnOutcome(handoffId, package.WorkspaceId, package.SessionId, progress.Changed, progress.Conflicts,
            package.SkippedPaths.Select(item => item.Path).ToValueList(), progress.Resumed, kept);
    }

    /// <summary>
    /// Stops the PC's copy if it somehow runs, keeps its export, deletes it and imports the cloud's under the same id. If
    /// the import fails, the PC's copy is imported back.
    /// </summary>
    private async Task<string?> ReplaceAsync(string sessionId, byte[] cloud, string folder, CancellationToken cancellationToken)
    {
        if (await RunningAsync(sessionId, cancellationToken).ConfigureAwait(false))
        {
            try
            {
                await engine.InterruptAsync(sessionId, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
            }
            for (var attempt = 0; attempt < 40; attempt++)
            {
                if (!await RunningAsync(sessionId, cancellationToken).ConfigureAwait(false)) break;
                await Task.Delay(250, cancellationToken).ConfigureAwait(false);
            }
        }
        byte[]? mine;
        try
        {
            mine = await engine.ExportSessionAsync(sessionId, cancellationToken).ConfigureAwait(false);
        }
        catch (SeyaliException error) when (error.Kind == SeyaliErrorKind.Http && error.Status == 404)
        {
            mine = null;
        }
        var kept = mine is null ? null : store.KeepExport(mine, sessionId);
        await engine.DeleteSessionAsync(sessionId, cancellationToken).ConfigureAwait(false);
        try
        {
            await engine.ImportSessionAsync(cloud, folder, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            if (mine is not null)
            {
                try
                {
                    await engine.ImportSessionAsync(mine, folder, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception restore) when (restore is not OperationCanceledException)
                {
                }
            }
            throw HandoffFailure.Engine($"The cloud's conversation could not be loaded: {error.Message}. This PC's copy was kept.");
        }
        return kept;
    }

    private async Task<bool> RunningAsync(string sessionId, CancellationToken cancellationToken)
    {
        try
        {
            return await engine.IsRunningAsync(sessionId, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return false;
        }
    }
}

/// <summary>
/// The person quits Seyali Agent while sessions work: save a last checkpoint of each, then ask the console to move them
/// now rather than after two minutes offline. Bounded by a deadline and never throws, so quitting never hangs: whatever
/// did not finish in time falls back to the two-minute rule with the newest checkpoint.
/// </summary>
public static class HandoffQuit
{
    public sealed record Result(ValueList<string> Saved, HandoffLeaveAnswer? Answer, bool TimedOut)
    {
        /// <summary>Sessions the console is moving.</summary>
        public ValueList<string> Moving => Answer?.Items.Where(item => item.Moving).Select(item => item.SessionId).ToValueList() ?? [];
    }

    public static async Task<Result> LeaveAsync(IReadOnlyList<HandoffCheckpointInput> sessions, HandoffCheckpointer checkpointer, HandoffConsole console,
        HandoffSettings settings, TimeSpan timeout)
    {
        if (sessions.Count == 0) return new Result([], null, false);
        var started = DateTimeOffset.UtcNow;
        var saved = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var saving = TimeSpan.FromSeconds(Math.Max(0.5, timeout.TotalSeconds - 2));
        var finished = await HandoffDeadline.RunAsync(saving, async token =>
        {
            foreach (var session in sessions)
            {
                if (token.IsCancellationRequested) return false;
                try
                {
                    await checkpointer.CheckpointAsync(session, settings, token).ConfigureAwait(false);
                    saved.Enqueue(session.SessionId);
                }
                catch (Exception)
                {
                }
            }
            return true;
        }).ConfigureAwait(false);
        var remaining = TimeSpan.FromSeconds(Math.Max(0.5, timeout.TotalSeconds - (DateTimeOffset.UtcNow - started).TotalSeconds));
        var request = new HandoffLeaveRequest(sessions.Select(session => new HandoffLeaveRequest.Session(session.WorkspaceId, session.SessionId, session.StepAt)).ToValueList());
        HandoffLeaveAnswer? answer = null;
        var answered = await HandoffDeadline.RunAsync(remaining, async token =>
        {
            try
            {
                answer = await console.LeaveAsync(request, token).ConfigureAwait(false);
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }).ConfigureAwait(false);
        return new Result(saved.ToValueList(), answer, finished is null || answered is null);
    }
}

/// <summary>Runs work for at most a given time. Returns null when the time ran out first; the work is cancelled then, and its result is dropped if it finishes later.</summary>
public static class HandoffDeadline
{
    public static async Task<T?> RunAsync<T>(TimeSpan limit, Func<CancellationToken, Task<T>> work) where T : struct
    {
        using var cancel = new CancellationTokenSource();
        var task = Task.Run(() => work(cancel.Token));
        var winner = await Task.WhenAny(task, Task.Delay(limit)).ConfigureAwait(false);
        if (winner == task && task.IsCompletedSuccessfully) return task.Result;
        await cancel.CancelAsync().ConfigureAwait(false);
        _ = task.ContinueWith(finished => finished.Exception, TaskScheduler.Default);
        return null;
    }
}
