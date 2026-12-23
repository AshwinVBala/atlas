using System.Security.Cryptography;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Handoff;

/// <summary>One session to save: its folder, where it stands, and when its newest step finished.</summary>
public sealed record HandoffCheckpointInput
{
    public HandoffCheckpointInput(string workspaceId, string sessionId, string folder, string folderName, HandoffSessionStatus status, long stepAt)
    {
        WorkspaceId = workspaceId;
        SessionId = sessionId;
        Folder = folder;
        FolderName = RunnerError.Prefix(folderName, 120);
        Status = status;
        StepAt = stepAt;
    }

    public string WorkspaceId { get; }
    public string SessionId { get; }
    /// <summary>The folder's absolute path.</summary>
    public string Folder { get; }
    public string FolderName { get; }
    public HandoffSessionStatus Status { get; }
    public long StepAt { get; }
}

public abstract record HandoffCheckpointOutcome(HandoffStore.Committed Committed)
{
    /// <summary>Committed. <see cref="Uploaded"/> blobs of <see cref="UploadedBytes"/> went to the console; the rest it already had.</summary>
    public sealed record Saved(HandoffStore.Committed Committed, int Uploaded, long UploadedBytes) : HandoffCheckpointOutcome(Committed);
    /// <summary>Neither the conversation nor a file changed since the last checkpoint: nothing was sent.</summary>
    public sealed record Unchanged(HandoffStore.Committed Committed) : HandoffCheckpointOutcome(Committed);
}

/// <summary>
/// Saves a checkpoint: the session export and the folder's files, as a delta against the session's newest committed
/// checkpoint when there is one. Only blobs the console lacks are uploaded, and files whose size, modification time,
/// inode and mode are unchanged are not read again. Ported from the Mac app's <c>HandoffCheckpointer.swift</c>.
/// </summary>
public sealed class HandoffCheckpointer(HandoffConsole console, IHandoffEngine engine, HandoffStore store, HandoffGit? git, Func<long>? clock = null)
{
    private readonly Func<long> clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public async Task<HandoffCheckpointOutcome> CheckpointAsync(HandoffCheckpointInput input, HandoffSettings settings, CancellationToken cancellationToken = default)
    {
        var export = await engine.ExportSessionAsync(input.SessionId, cancellationToken).ConfigureAwait(false);
        if (HandoffExport.Info(export) is not { } info || info.Id != input.SessionId) throw HandoffFailure.Engine("The engine exported another session.");
        if (!info.TopLevel) throw HandoffFailure.Engine("Only top-level sessions can move to the cloud.");
        var scan = await Task.Run(() => HandoffFileSet.Scan(input.Folder, settings.DefaultIgnores, git), cancellationToken).ConfigureAwait(false);
        HandoffFileSet.CheckLimits(scan.Files, export.Length, settings.Limits);
        var entries = await Task.Run(() => HashEntries(scan.Files, input.Folder), cancellationToken).ConfigureAwait(false);
        var sessionSha = Convert.ToHexStringLower(SHA256.HashData(export));
        var previous = store.CommittedFor(input.WorkspaceId, input.SessionId);
        if (previous is not null && previous.SessionSha256 == sessionSha && previous.Entries == entries && previous.Git == scan.Git && previous.Ignores == scan.Ignores)
            return new HandoffCheckpointOutcome.Unchanged(previous);
        var sources = new Sources(export, sessionSha, input.Folder, entries);
        HandoffBeginAnswer begun;
        try
        {
            begun = await console.BeginAsync(Request(input, scan, entries, sources.SessionRef, previous), cancellationToken).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status == 409 && error.Code == "base_mismatch")
        {
            begun = await console.BeginAsync(Request(input, scan, entries, sources.SessionRef, null), cancellationToken).ConfigureAwait(false);
        }
        var uploaded = 0;
        long uploadedBytes = 0;
        foreach (var hash in begun.Missing.Distinct().OrderBy(hash => hash, StringComparer.Ordinal))
        {
            uploadedBytes += await UploadAsync(hash, sources, cancellationToken).ConfigureAwait(false);
            uploaded++;
        }
        HandoffCommitAnswer answer;
        try
        {
            answer = await console.CommitAsync(begun.CheckpointId, cancellationToken).ConfigureAwait(false);
        }
        catch (RunnerHttpException error) when (error.Status == 409 && error.Code == "blobs_missing")
        {
            foreach (var hash in WireJson.StringList(error.Details, "missing"))
            {
                uploadedBytes += await UploadAsync(hash, sources, cancellationToken).ConfigureAwait(false);
                uploaded++;
            }
            answer = await console.CommitAsync(begun.CheckpointId, cancellationToken).ConfigureAwait(false);
        }
        var committed = new HandoffStore.Committed(begun.HandoffId, answer.CheckpointId, sessionSha, input.StepAt, answer.Handoff.Checkpoint?.CommittedAt ?? clock(),
            begun.Bytes + export.Length, scan.Git, scan.Ignores, entries);
        store.SetCommitted(committed, input.WorkspaceId, input.SessionId);
        return new HandoffCheckpointOutcome.Saved(committed, uploaded, uploadedBytes);
    }

    // Manifest

    private static HandoffBeginRequest Request(HandoffCheckpointInput input, HandoffScan scan, ValueList<HandoffEntry> entries, HandoffBlobRef session, HandoffStore.Committed? basis)
    {
        var files = entries;
        ValueList<string> deleted = [];
        if (basis is not null)
        {
            var before = new Dictionary<string, HandoffEntry>();
            foreach (var entry in basis.Entries) before.TryAdd(entry.Path, entry);
            var now = entries.Select(entry => entry.Path).ToHashSet();
            files = entries.Where(entry => !before.TryGetValue(entry.Path, out var old) || old != entry).ToValueList();
            deleted = basis.Entries.Select(entry => entry.Path).Where(path => !now.Contains(path)).ToValueList();
        }
        return new HandoffBeginRequest(input.WorkspaceId, input.SessionId, input.FolderName, input.Status, input.StepAt, basis?.CheckpointId, scan.Git, scan.Ignores,
            session, files, deleted);
    }

    /// <summary>The manifest entries, hashing only files that changed since the last look.</summary>
    private ValueList<HandoffEntry> HashEntries(IReadOnlyList<HandoffScannedFile> files, string folder)
    {
        var cache = store.Hashes(folder);
        var next = new Dictionary<string, HandoffStore.CachedHash>();
        var entries = new List<HandoffEntry>();
        foreach (var file in files)
        {
            if (file.LinkTarget is { } target)
            {
                entries.Add(new HandoffEntry.Symlink(file.Path, target));
                continue;
            }
            if (cache.TryGetValue(file.Path, out var known) && known.Size == file.Size && known.Modified == file.Modified && known.Inode == file.Inode && known.Mode == file.Mode)
            {
                next[file.Path] = known;
                entries.Add(new HandoffEntry.File(file.Path, known.Sha256, known.Size, file.Mode));
                continue;
            }
            var (sha, size) = HashFile(HandoffFileSet.Full(folder, file.Path));
            if (size == file.Size) next[file.Path] = new HandoffStore.CachedHash(file.Size, file.Modified, file.Inode, file.Mode, sha);
            entries.Add(new HandoffEntry.File(file.Path, sha, size, file.Mode));
        }
        store.SaveHashes(next, folder);
        return entries.ToValueList();
    }

    /// <summary>Hashes a file as it is on disk, in 1 MB reads. Returns the digest and the number of bytes read.</summary>
    public static (string Sha256, long Size) HashFile(string file)
    {
        try
        {
            using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 20);
            using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[1 << 20];
            long size = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                hasher.AppendData(buffer, 0, read);
                size += read;
            }
            return (Convert.ToHexStringLower(hasher.GetHashAndReset()), size);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{Path.GetFileName(file)} could not be read: {error.Message}");
        }
    }

    // Uploads

    private sealed class Sources
    {
        public byte[] Session { get; }
        public string SessionSha { get; }
        public string Folder { get; }
        public Dictionary<string, (string Path, long Size)> ByHash { get; } = [];

        public Sources(byte[] session, string sessionSha, string folder, IEnumerable<HandoffEntry> entries)
        {
            Session = session;
            SessionSha = sessionSha;
            Folder = folder;
            foreach (var entry in entries)
                if (entry is HandoffEntry.File file) ByHash.TryAdd(file.Sha256, (file.Path, file.Size));
        }

        public HandoffBlobRef SessionRef => new(SessionSha, Session.Length);
    }

    /// <summary>Uploads one missing blob and returns its size. A file that no longer has the content it was listed with stops the checkpoint; the next step saves a new one.</summary>
    private async Task<long> UploadAsync(string hash, Sources sources, CancellationToken cancellationToken)
    {
        if (hash == sources.SessionSha)
        {
            await console.UploadAsync(hash, sources.Session, cancellationToken).ConfigureAwait(false);
            return sources.Session.Length;
        }
        if (!sources.ByHash.TryGetValue(hash, out var source)) throw HandoffFailure.Changed("The console asked for content this checkpoint does not have.");
        var file = HandoffFileSet.Full(sources.Folder, source.Path);
        try
        {
            if (source.Size > HandoffConsole.StreamThreshold)
            {
                if (HashFile(file).Sha256 != hash) throw HandoffFailure.Changed($"{source.Path} changed while it was being saved.");
                await console.UploadAsync(hash, file, source.Size, cancellationToken).ConfigureAwait(false);
            }
            else
            {
                byte[] data;
                try
                {
                    data = await File.ReadAllBytesAsync(file, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    throw HandoffFailure.Changed($"{source.Path} changed while it was being saved.");
                }
                if (Convert.ToHexStringLower(SHA256.HashData(data)) != hash) throw HandoffFailure.Changed($"{source.Path} changed while it was being saved.");
                await console.UploadAsync(hash, data, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (RunnerHttpException error) when (error.Code is "hash_mismatch" or "size_mismatch")
        {
            throw HandoffFailure.Changed($"{source.Path} changed while it was being saved.");
        }
        return source.Size;
    }
}
