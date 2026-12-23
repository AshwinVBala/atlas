namespace SeyaliCore.Engine;

public enum PathStyle
{
    Posix,
    Windows,
}

/// <summary>
/// The folders the person added to the sidebar, in the order they appear, which of them show their sessions, and the
/// one the agent works in. The list only names folders: removing one never touches its files or its sessions.
/// </summary>
public sealed record WorkspaceList
{
    private readonly List<string> paths;
    private readonly List<string> expanded;

    public PathStyle Style { get; }
    /// <summary>Absolute, normalized folder paths, in sidebar order. New folders go at the end.</summary>
    public IReadOnlyList<string> Paths => paths;
    /// <summary>Folders whose sessions show under them, in <see cref="Paths"/> order.</summary>
    public IReadOnlyList<string> Expanded => expanded;
    /// <summary>The folder the agent works in and new sessions start in. Always one of <see cref="Paths"/>, or null.</summary>
    public string? Active { get; private set; }

    public WorkspaceList(IEnumerable<string>? paths = null, IEnumerable<string>? expanded = null, string? active = null, string? home = null, PathStyle? style = null)
    {
        Style = style ?? WorkspacePath.CurrentStyle;
        home ??= WorkspacePath.Home;
        var unique = new List<string>();
        foreach (var path in paths ?? [])
        {
            var normalized = WorkspacePath.Normalize(path, home, style: Style);
            if (normalized.Length > 0 && !unique.Contains(normalized)) unique.Add(normalized);
        }
        var activePath = active is null ? null : WorkspacePath.Normalize(active, home, style: Style);
        if (activePath is { Length: 0 }) activePath = null;
        if (activePath is not null && !unique.Contains(activePath)) unique.Add(activePath);
        var open = (expanded ?? []).Select(path => WorkspacePath.Normalize(path, home, style: Style)).ToHashSet();
        this.paths = unique;
        this.expanded = unique.Where(open.Contains).ToList();
        Active = activePath;
    }

    private WorkspaceList(WorkspaceList other)
    {
        Style = other.Style;
        paths = [.. other.paths];
        expanded = [.. other.expanded];
        Active = other.Active;
    }

    /// <summary>A copy to change, so the list a view holds never changes under it.</summary>
    public WorkspaceList Copy() => new(this);

    /// <summary>The list for someone who used an older build: the current folder first, then the recent folders. Only the current folder starts expanded.</summary>
    public static WorkspaceList Migrated(IEnumerable<string> recentFolders, string? currentFolder, string? home = null, PathStyle? style = null)
    {
        var all = new List<string>();
        if (currentFolder is not null) all.Add(currentFolder);
        all.AddRange(recentFolders);
        return new WorkspaceList(all, currentFolder is null ? [] : [currentFolder], currentFolder, home, style);
    }

    public bool IsEmpty => paths.Count == 0;
    public bool Contains(string path) => paths.Contains(path);
    public bool IsExpanded(string path) => expanded.Contains(path);

    /// <summary>Adds a folder the person chose, or finds it when it is already listed, and makes it the active one. Returns the normalized path.</summary>
    public string Add(string path, string? home = null)
    {
        var normalized = WorkspacePath.Normalize(path, home ?? WorkspacePath.Home, style: Style);
        if (normalized.Length == 0) return normalized;
        if (!paths.Contains(normalized)) paths.Add(normalized);
        Activate(normalized);
        return normalized;
    }

    /// <summary>Makes a listed folder the active one and shows its sessions. Null leaves no folder active.</summary>
    public void Activate(string? path)
    {
        if (path is null)
        {
            Active = null;
            return;
        }
        if (!paths.Contains(path)) return;
        Active = path;
        SetExpanded(path, true);
    }

    public void ToggleExpanded(string path) => SetExpanded(path, !IsExpanded(path));

    public void SetExpanded(string path, bool open)
    {
        if (!paths.Contains(path)) return;
        var set = expanded.ToHashSet();
        if (open) set.Add(path);
        else set.Remove(path);
        expanded.Clear();
        expanded.AddRange(paths.Where(set.Contains));
    }

    /// <summary>Takes a folder off the list. When it was active, the next folder still on disk becomes active, else the one before it, else none.</summary>
    public void Remove(string path, Func<string, bool>? isAvailable = null)
    {
        isAvailable ??= _ => true;
        var index = paths.IndexOf(path);
        if (index < 0) return;
        paths.RemoveAt(index);
        expanded.Remove(path);
        if (Active != path) return;
        var after = paths.Skip(index).FirstOrDefault(isAvailable);
        var before = paths.Take(index).Reverse().FirstOrDefault(isAvailable);
        Active = null;
        if ((after ?? before) is { } next) Activate(next);
    }

    /// <summary>Points a folder that moved at its new place, keeping its position, expansion and whether it is active.</summary>
    public string Relocate(string old, string @new, string? home = null)
    {
        var normalized = WorkspacePath.Normalize(@new, home ?? WorkspacePath.Home, style: Style);
        var index = paths.IndexOf(old);
        if (index < 0 || normalized.Length == 0 || normalized == old) return normalized;
        var wasActive = Active == old;
        var wasExpanded = IsExpanded(old);
        if (paths.Contains(normalized))
        {
            paths.RemoveAt(index);
            expanded.Remove(old);
        }
        else
        {
            paths[index] = normalized;
            for (var i = 0; i < expanded.Count; i++)
                if (expanded[i] == old) expanded[i] = normalized;
        }
        if (wasExpanded) SetExpanded(normalized, true);
        if (wasActive) Activate(normalized);
        return normalized;
    }

    /// <summary>The listed folder a session or event in <paramref name="directory"/> belongs to: the folder itself, else the deepest listed folder containing it.</summary>
    public string? WorkspaceContaining(string? directory, string? home = null)
    {
        if (string.IsNullOrEmpty(directory)) return null;
        var target = WorkspacePath.Normalize(directory, home ?? WorkspacePath.Home, style: Style);
        if (paths.Contains(target)) return target;
        return paths.Where(path => WorkspacePath.IsAncestor(path, target, Style)).MaxBy(path => path.Length);
    }

    public bool Equals(WorkspaceList? other) =>
        other is not null && paths.SequenceEqual(other.paths) && expanded.SequenceEqual(other.expanded) && Active == other.Active;

    public override int GetHashCode() => HashCode.Combine(paths.Count, Active);
}

/// <summary>Folder paths as the sidebar keeps them, and the color of each folder's dot.</summary>
public static class WorkspacePath
{
    public static PathStyle CurrentStyle => OperatingSystem.IsWindows() ? PathStyle.Windows : PathStyle.Posix;

    public static string Home => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>
    /// Expands <c>~</c>, makes the path absolute, removes <c>.</c>, <c>..</c> and trailing separators, and resolves links
    /// (and on Windows the real letter case) when the folder exists, so the same folder is listed once however it was reached.
    /// </summary>
    public static string Normalize(string path, string? home = null, bool resolveLinks = true, PathStyle? style = null)
    {
        var kind = style ?? CurrentStyle;
        home ??= Home;
        var value = path.Trim();
        if (value.Length == 0) return "";
        if (value == "~") value = home;
        else if (value.StartsWith("~/", StringComparison.Ordinal) || value.StartsWith("~\\", StringComparison.Ordinal)) value = home + value[1..];
        if (kind == PathStyle.Windows)
        {
            value = value.Replace('/', '\\');
            if (!IsWindowsRooted(value)) value = home.TrimEnd('\\') + "\\" + value;
            value = StandardizedWindows(value);
            if (resolveLinks && OperatingSystem.IsWindows() && RealPath(value) is { } real) value = StandardizedWindows(real);
            return value;
        }
        if (!value.StartsWith('/')) value = home + "/" + value;
        value = StandardizedPosix(value);
        if (resolveLinks && !OperatingSystem.IsWindows() && RealPath(value) is { } resolved) value = StandardizedPosix(resolved);
        return value;
    }

    /// <summary>The last component, for the sidebar row.</summary>
    public static string DisplayName(string path)
    {
        var trimmed = path.TrimEnd('/', '\\');
        var cut = trimmed.LastIndexOfAny(['/', '\\']);
        var name = cut >= 0 ? trimmed[(cut + 1)..] : trimmed;
        return name.Length == 0 ? path : name;
    }

    /// <summary>True when <paramref name="child"/> is strictly inside <paramref name="parent"/>.</summary>
    public static bool IsAncestor(string parent, string child, PathStyle? style = null)
    {
        if ((style ?? CurrentStyle) == PathStyle.Windows)
        {
            var prefix = parent.EndsWith('\\') ? parent : parent + "\\";
            return child.Length > prefix.Length && child.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }
        if (parent == "/") return child != "/" && child.StartsWith('/');
        return child.StartsWith(parent + "/", StringComparison.Ordinal);
    }

    /// <summary>The React app's workspace avatar colors (<c>WORKSPACE_AVATAR_COLORS</c>).</summary>
    public static readonly IReadOnlyList<uint> Palette =
        [0xE23B4C, 0xD44A7A, 0xD9921A, 0x1F9A62, 0x3B6AE0, 0xE06A28, 0xA84FA0, 0x1A9A9C, 0x6B4FD4, 0x2A8FBF];

    /// <summary>The dot color for a folder: FNV-1a over UTF-16 code units, the same hash as the React app's <c>workspaceAvatarColor</c>.</summary>
    public static int ColorIndex(string path)
    {
        var trimmed = path.Trim();
        var seed = trimmed.Length == 0 ? "openwork" : trimmed;
        var hash = 2_166_136_261u;
        foreach (var unit in seed)
        {
            hash ^= unit;
            hash = unchecked(hash * 16_777_619u);
        }
        return (int)(hash % (uint)Palette.Count);
    }

    public static uint Color(string path) => Palette[ColorIndex(path)];

    private static bool IsWindowsRooted(string value) =>
        value.Length >= 3 && char.IsAsciiLetter(value[0]) && value[1] == ':' && value[2] == '\\' || value.StartsWith(@"\\", StringComparison.Ordinal);

    private static string StandardizedPosix(string path)
    {
        var parts = new List<string>();
        foreach (var part in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == ".") continue;
            if (part == "..")
            {
                if (parts.Count > 0) parts.RemoveAt(parts.Count - 1);
                continue;
            }
            parts.Add(part);
        }
        return "/" + string.Join('/', parts);
    }

    private static string StandardizedWindows(string path)
    {
        string root;
        string rest;
        if (path.StartsWith(@"\\", StringComparison.Ordinal))
        {
            var pieces = path[2..].Split('\\', 3, StringSplitOptions.RemoveEmptyEntries);
            if (pieces.Length < 2) return path;
            root = $@"\\{pieces[0]}\{pieces[1]}";
            rest = pieces.Length > 2 ? pieces[2] : "";
        }
        else
        {
            root = char.ToUpperInvariant(path[0]) + ":";
            rest = path.Length > 3 ? path[3..] : "";
        }
        var parts = new List<string>();
        foreach (var part in rest.Split('\\', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == ".") continue;
            if (part == "..")
            {
                if (parts.Count > 0) parts.RemoveAt(parts.Count - 1);
                continue;
            }
            parts.Add(part);
        }
        return parts.Count == 0 ? root + "\\" : root + "\\" + string.Join('\\', parts);
    }

    /// <summary>The path with every link resolved and, on Windows, each name in its real letter case. Null when it does not exist.</summary>
    private static string? RealPath(string path)
    {
        try
        {
            if (!Directory.Exists(path) && !File.Exists(path)) return null;
            var full = Path.GetFullPath(path);
            var root = Path.GetPathRoot(full) ?? "";
            var current = root;
            foreach (var name in full[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
            {
                var candidate = Path.Combine(current, name);
                if (OperatingSystem.IsWindows())
                {
                    var actual = new DirectoryInfo(current).EnumerateFileSystemInfos(name).FirstOrDefault();
                    if (actual is not null) candidate = Path.Combine(current, actual.Name);
                }
                var info = new DirectoryInfo(candidate);
                var target = info.Exists ? info.ResolveLinkTarget(returnFinalTarget: true) : new FileInfo(candidate).ResolveLinkTarget(returnFinalTarget: true);
                current = target is null ? candidate : RealPath(target.FullName) ?? target.FullName;
            }
            return current;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return null;
        }
    }
}
