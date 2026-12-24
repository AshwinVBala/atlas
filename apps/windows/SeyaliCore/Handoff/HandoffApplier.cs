using System.Security.Cryptography;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Handoff;

/// <summary>
/// A path both the PC and the cloud changed. The PC's version stays; the cloud's is saved at <see cref="CloudCopy"/>
/// (relative to the folder), or nowhere when the cloud deleted the file or the path could not be written safely, in
/// which case <see cref="Reason"/> may say why (a name Windows does not allow, a link Windows would not create).
/// </summary>
public sealed record HandoffConflict(string Path, string? CloudCopy, string? Reason = null);

public sealed class HandoffApplyResult
{
    /// <summary>Paths the cloud's change was applied to.</summary>
    public List<string> Applied { get; } = [];
    /// <summary>Paths that already had the cloud's version.</summary>
    public List<string> Unchanged { get; } = [];
    public List<HandoffConflict> Conflicts { get; } = [];
    /// <summary>Journal files both sides wrote to, merged entry by entry instead of saved as a cloud copy.</summary>
    public List<string> Merged { get; } = [];
}

/// <summary>
/// Applies a return package's file changes to the folder, three ways per path against the checkpoint the cloud started
/// from: a path the PC left as it was takes the cloud's change; a path the PC changed too keeps the PC's version and
/// gets the cloud's next to it as <c>name.cloud.ext</c>, except a journal file, whose entries from both sides are merged;
/// a delete happens only when the PC's file still matches the checkpoint. Every write goes to a temporary file in the
/// same folder and is renamed over the path, and nothing is written outside the folder or through a link (a symbolic
/// link or a Windows junction). Running it again after a failure skips what was applied.
///
/// Windows rules: the folder's names compare without regard to letter case, so two cloud paths that differ only in case
/// meet the same file and the second is kept as a cloud copy; a name Windows does not allow (<c>CON</c>, <c>aux.txt</c>, a
/// trailing dot, <c>:</c>) is reported and not written; a link Windows refuses to create (without Developer Mode) is
/// reported and not written. Bytes are written exactly as the cloud sent them, line endings included.
/// </summary>
public sealed class HandoffApplier(string folder, PathStyle? style = null)
{
    private const int DefaultMode = 0b110_100_100;
    private const int PermissionMask = 0b111_111_111;

    public string Folder { get; } = Path.GetFullPath(folder);
    private readonly bool windows = (style ?? WorkspacePath.CurrentStyle) == PathStyle.Windows;

    /// <summary><paramref name="blob"/> returns the verified bytes of a written file's sha256.</summary>
    public HandoffApplyResult Apply(IReadOnlyList<HandoffChange> changes, Func<string, byte[]> blob)
    {
        foreach (var change in changes) Validate(change);
        var result = new HandoffApplyResult();
        foreach (var change in changes) Apply(change, blob, result);
        return result;
    }

    // One change

    private abstract record Local
    {
        public sealed record Missing : Local;
        public sealed record File(string Sha256, int Mode) : Local;
        public sealed record Symlink(string Target) : Local;
        public sealed record Other : Local;
    }

    private sealed class LinkRefused(string message) : Exception(message);

    private static void Validate(HandoffChange change)
    {
        if (!HandoffFileSet.IsSafeRelativePath(change.Path))
            throw HandoffFailure.UnsafePath($"The cloud named a path outside this folder ({change.Path}). Nothing was changed for it.");
        if (change.Action != HandoffChangeAction.Write) return;
        switch (change.Kind)
        {
            case HandoffKind.File:
                if (change.Sha256 is not { Length: 64 }) throw HandoffFailure.Corrupt($"The cloud's change to {change.Path} has no content.");
                break;
            case HandoffKind.Symlink:
                if (change.Target is not { } target || !IsSafeLink(change.Path, target)) throw HandoffFailure.UnsafePath($"The cloud's link {change.Path} points outside this folder.");
                break;
            default:
                throw HandoffFailure.Corrupt($"The cloud's change to {change.Path} has no kind.");
        }
    }

    private void Apply(HandoffChange change, Func<string, byte[]> blob, HandoffApplyResult result)
    {
        if (windows && HandoffFileSet.WindowsNameProblem(change.Path) is { } problem)
        {
            result.Conflicts.Add(new HandoffConflict(change.Path, null, problem));
            return;
        }
        if (!ParentIsSafe(change.Path, create: false))
        {
            result.Conflicts.Add(new HandoffConflict(change.Path, null));
            return;
        }
        var local = State(change.Path);
        var basis = BaseState(change.Base);
        if (change.Action == HandoffChangeAction.Delete)
        {
            if (local is Local.Missing) result.Unchanged.Add(change.Path);
            else if (SameContent(local, basis))
            {
                Remove(change.Path);
                result.Applied.Add(change.Path);
            }
            else result.Conflicts.Add(new HandoffConflict(change.Path, null));
            return;
        }
        var mode = (change.Mode ?? DefaultMode) & PermissionMask;
        if (local is Local.File file && change.Kind == HandoffKind.File && file.Sha256 == change.Sha256)
        {
            if (file.Mode != mode && SameContent(local, basis)) SetMode(change.Path, mode);
            result.Unchanged.Add(change.Path);
            return;
        }
        if (local is Local.Symlink link && change.Kind == HandoffKind.Symlink && link.Target == change.Target)
        {
            result.Unchanged.Add(change.Path);
            return;
        }
        if (SameContent(local, basis))
        {
            ParentIsSafe(change.Path, create: true);
            try
            {
                Write(change, change.Path, mode, blob);
                result.Applied.Add(change.Path);
            }
            catch (LinkRefused refused)
            {
                result.Conflicts.Add(new HandoffConflict(change.Path, null, refused.Message));
            }
            return;
        }
        if (AgentJournalFile.IsJournal(change.Path) && change.Kind == HandoffKind.File && local is Local.File
            && AgentJournalFile.Merge(System.IO.File.ReadAllBytes(Full(change.Path)), blob(change.Sha256 ?? "")) is { } merged)
        {
            Write(change, change.Path, mode, _ => merged);
            result.Merged.Add(change.Path);
            return;
        }
        try
        {
            result.Conflicts.Add(new HandoffConflict(change.Path, SaveCloudCopy(change, mode, blob)));
        }
        catch (LinkRefused refused)
        {
            result.Conflicts.Add(new HandoffConflict(change.Path, null, refused.Message));
        }
    }

    private static Local BaseState(HandoffChange.BaseEntry? basis) => basis switch
    {
        null => new Local.Missing(),
        { Kind: HandoffKind.File } => new Local.File(basis.Sha256 ?? "", -1),
        _ => new Local.Symlink(basis.Target ?? ""),
    };

    /// <summary>Same kind and content; permission bits are not compared.</summary>
    private static bool SameContent(Local local, Local basis) => (local, basis) switch
    {
        (Local.Missing, Local.Missing) => true,
        (Local.File left, Local.File right) => left.Sha256 == right.Sha256,
        (Local.Symlink left, Local.Symlink right) => left.Target == right.Target,
        _ => false,
    };

    /// <summary>
    /// Saves the cloud's version as <c>name.cloud.ext</c>, or <c>name.cloud-2.ext</c> and so on when the name is taken by
    /// something else. A copy already holding the cloud's version (from an earlier try) is used again.
    /// </summary>
    private string? SaveCloudCopy(HandoffChange change, int mode, Func<string, byte[]> blob)
    {
        for (var number = 1; number <= 1000; number++)
        {
            var name = CloudName(change.Path, number);
            if (!HandoffFileSet.IsSafeRelativePath(name) || (windows && HandoffFileSet.WindowsNameProblem(name) is not null) || !ParentIsSafe(name, create: true)) return null;
            switch (State(name))
            {
                case Local.Missing:
                    Write(change, name, mode, blob);
                    return name;
                case Local.File existing when change.Kind == HandoffKind.File && existing.Sha256 == change.Sha256:
                    return name;
                case Local.Symlink existing when change.Kind == HandoffKind.Symlink && existing.Target == change.Target:
                    return name;
            }
        }
        return null;
    }

    /// <summary><c>src/app.ts</c> becomes <c>src/app.cloud.ts</c>, <c>Makefile</c> becomes <c>Makefile.cloud</c>, <c>.env</c> becomes <c>.env.cloud</c>; from the second on, <c>app.cloud-2.ts</c>.</summary>
    public static string CloudName(string path, int number = 1)
    {
        var parts = path.Split('/');
        var name = parts[^1];
        var marker = number <= 1 ? "cloud" : $"cloud-{number}";
        var dot = name.LastIndexOf('.');
        parts[^1] = dot > 0 ? $"{name[..dot]}.{marker}{name[dot..]}" : $"{name}.{marker}";
        return string.Join('/', parts);
    }

    /// <summary>A relative link target that stays inside the folder from the link's own place.</summary>
    public static bool IsSafeLink(string path, string target)
    {
        if (target.Length == 0 || target.StartsWith('/') || target.Contains('\0') || target.Contains('\\') || (target.Length >= 2 && target[1] == ':')) return false;
        var stack = path.Split('/', StringSplitOptions.RemoveEmptyEntries).SkipLast(1).ToList();
        foreach (var segment in target.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (segment == ".") continue;
            if (segment == "..")
            {
                if (stack.Count == 0) return false;
                stack.RemoveAt(stack.Count - 1);
            }
            else
            {
                stack.Add(segment);
            }
        }
        return true;
    }

    // The file system

    private string Full(string path) => HandoffFileSet.Full(Folder, path);

    private Local State(string path)
    {
        var full = Full(path);
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(full);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return new Local.Missing();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{path} could not be read: {error.Message}");
        }
        FileSystemInfo info = attributes.HasFlag(FileAttributes.Directory) ? new DirectoryInfo(full) : new FileInfo(full);
        if (info.LinkTarget is { } target) return new Local.Symlink(windows && !Path.IsPathRooted(target) ? target.Replace('\\', '/') : target);
        if (info is DirectoryInfo || attributes.HasFlag(FileAttributes.ReparsePoint)) return new Local.Other();
        try
        {
            using var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 20);
            var sha = Convert.ToHexStringLower(SHA256.HashData(stream));
            return new Local.File(sha, LocalMode(full, attributes));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{path} could not be read: {error.Message}");
        }
    }

    private static int LocalMode(string full, FileAttributes attributes)
    {
        if (!OperatingSystem.IsWindows()) return (int)File.GetUnixFileMode(full) & PermissionMask;
        return attributes.HasFlag(FileAttributes.ReadOnly) ? 0b100_100_100 : DefaultMode;
    }

    /// <summary>True when every folder above <paramref name="path"/> inside the folder is a real folder (not a link, a junction or a file). With <paramref name="create"/>, missing folders are made.</summary>
    private bool ParentIsSafe(string path, bool create)
    {
        var current = Folder;
        foreach (var segment in path.Split('/').SkipLast(1))
        {
            current = Path.Combine(current, segment);
            FileAttributes attributes;
            try
            {
                attributes = File.GetAttributes(current);
            }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
            {
                if (!create) return true;
                try
                {
                    Directory.CreateDirectory(current);
                }
                catch (Exception failure) when (failure is IOException or UnauthorizedAccessException)
                {
                    throw HandoffFailure.Io($"The folder {segment} could not be made: {failure.Message}");
                }
                continue;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                return false;
            }
            if (!attributes.HasFlag(FileAttributes.Directory) || attributes.HasFlag(FileAttributes.ReparsePoint) || new DirectoryInfo(current).LinkTarget is not null) return false;
        }
        return true;
    }

    private void Write(HandoffChange change, string path, int mode, Func<string, byte[]> blob)
    {
        var destination = Full(path);
        var temporary = Path.Combine(Path.GetDirectoryName(destination) ?? Folder, $".{Path.GetFileName(destination)}.seyali-{Guid.NewGuid().ToString("N")[..8]}.tmp");
        if (change.Kind == HandoffKind.Symlink)
        {
            var target = change.Target ?? "";
            try
            {
                File.CreateSymbolicLink(temporary, windows ? target.Replace('/', '\\') : target);
            }
            catch (Exception error) when (windows && error is IOException or UnauthorizedAccessException)
            {
                throw new LinkRefused($"Windows did not allow creating the link {path} ({error.Message}). Turn on Developer Mode to keep links from the cloud.");
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                throw HandoffFailure.Io($"{path} could not be written: {error.Message}");
            }
        }
        else
        {
            var data = blob(change.Sha256 ?? "");
            try
            {
                var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
                if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
                using (var stream = new FileStream(temporary, options))
                {
                    stream.Write(data);
                    stream.Flush(flushToDisk: true);
                }
                ApplyMode(temporary, mode);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                TryDelete(temporary);
                throw HandoffFailure.Io($"{path} could not be written: {error.Message}");
            }
        }
        try
        {
            if (OperatingSystem.IsWindows() && File.Exists(destination) && File.GetAttributes(destination).HasFlag(FileAttributes.ReadOnly))
                File.SetAttributes(destination, File.GetAttributes(destination) & ~FileAttributes.ReadOnly);
            File.Move(temporary, destination, overwrite: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            TryDelete(temporary);
            throw HandoffFailure.Io($"{path} could not be replaced: {error.Message}");
        }
    }

    private static void TryDelete(string file)
    {
        try
        {
            File.Delete(file);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
        }
    }

    private void Remove(string path)
    {
        var full = Full(path);
        try
        {
            var attributes = File.GetAttributes(full);
            if (attributes.HasFlag(FileAttributes.Directory))
            {
                Directory.Delete(full);
                return;
            }
            if (attributes.HasFlag(FileAttributes.ReadOnly)) File.SetAttributes(full, attributes & ~FileAttributes.ReadOnly);
            File.Delete(full);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{path} could not be deleted: {error.Message}");
        }
    }

    private void SetMode(string path, int mode)
    {
        try
        {
            ApplyMode(Full(path), mode);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{path} could not be changed: {error.Message}");
        }
    }

    /// <summary>The permission bits on Linux and macOS; on Windows only whether the file can be written.</summary>
    private static void ApplyMode(string full, int mode)
    {
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(full, (UnixFileMode)mode);
            return;
        }
        var attributes = File.GetAttributes(full);
        var readOnly = (mode & 0b010_000_000) == 0;
        File.SetAttributes(full, readOnly ? attributes | FileAttributes.ReadOnly : attributes & ~FileAttributes.ReadOnly);
    }
}
