using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Handoff;

/// <summary>
/// One file or symbolic link of a folder, as the file system reports it (no content read yet). <see cref="LinkTarget"/>
/// is set for a link. <see cref="Modified"/> (nanoseconds) and <see cref="Inode"/> let an unchanged file skip hashing;
/// .NET has no portable inode, so it is 0 and the size, time and mode decide.
/// </summary>
public sealed record HandoffScannedFile(string Path, string? LinkTarget, long Size, int Mode, long Modified, ulong Inode = 0)
{
    public bool IsLink => LinkTarget is not null;
}

/// <summary>Which files of a folder a checkpoint holds, and how they were chosen.</summary>
public sealed record HandoffScan(bool Git, ValueList<string> Ignores, ValueList<HandoffScannedFile> Files);

/// <summary>
/// The doc's file-set rules: git folders list what <c>git ls-files -co --exclude-standard</c> lists, other folders skip
/// the default ignore list. Never <c>.git</c>, never anything but regular files and links, links never followed. Paths
/// go to the console with <c>/</c>, as the file system names them; file bytes are hashed exactly as they are on disk, with
/// no line-ending conversion, so a file git checked out with CRLF stays CRLF in the cloud and compares equal when it
/// comes back unchanged.
/// </summary>
public static class HandoffFileSet
{
    public static readonly ValueList<string> DefaultIgnores = ["node_modules/", ".build/", "DerivedData/", "dist/", "build/", ".venv/", "__pycache__/", ".DS_Store"];

    /// <summary>
    /// Folders a checkpoint holds even when git ignores them: the agent's journal stays out of git by default
    /// (<c>.git/info/exclude</c>), yet entries written in the cloud must come back. Their ignore lines are not sent
    /// either, so the cloud's walk on return finds new journal files too.
    /// </summary>
    public static readonly ValueList<string> AlwaysIncluded = [AgentJournalFile.Directory];

    /// <summary>
    /// Lists the folder's files. <paramref name="git"/> null (or a folder outside any git work tree) walks the folder with
    /// <paramref name="defaultIgnores"/>. Paths the console would refuse stop the scan with a sentence naming them.
    /// </summary>
    public static HandoffScan Scan(string folder, IReadOnlyList<string>? defaultIgnores = null, HandoffGit? git = null)
    {
        var root = Path.GetFullPath(folder);
        if (git is not null && HandoffGit.IsInsideRepository(root) && git.TryListFiles(root) is { } listed)
        {
            var executable = OperatingSystem.IsWindows() ? git.ExecutableFiles(root) : [];
            var files = new List<HandoffScannedFile>();
            foreach (var path in listed)
            {
                if (HasGitSegment(path)) continue;
                if (Entry(root, path, executable.Contains(path)) is { } file) files.Add(file);
            }
            AddAlwaysIncluded(root, files);
            RequireSafe(files);
            var ignores = git.IgnorePatterns(root).Where(pattern => !AgentJournalFile.CoversJournal(pattern)).ToValueList();
            return new HandoffScan(true, ignores, files.OrderBy(file => file.Path, StringComparer.Ordinal).ToValueList());
        }
        var rules = (defaultIgnores ?? DefaultIgnores).Select(HandoffIgnoreRule.Parse).OfType<HandoffIgnoreRule>().ToList();
        var walked = new List<HandoffScannedFile>();
        Walk(root, "", rules, walked);
        RequireSafe(walked);
        return new HandoffScan(false, [], walked.OrderBy(file => file.Path, StringComparer.Ordinal).ToValueList());
    }

    /// <summary>
    /// The console's path rules: relative, <c>/</c>-separated, no <c>.</c> or <c>..</c>, no backslash or NUL, segments at most
    /// 255 bytes, the whole path at most 4096 characters.
    /// </summary>
    public static bool IsSafeRelativePath(string path)
    {
        if (path.Length == 0 || path.Length > 4096 || path.StartsWith('/') || path.Contains('\\') || path.Contains('\0')) return false;
        foreach (var segment in path.Split('/'))
            if (segment.Length == 0 || segment is "." or ".." || Encoding.UTF8.GetByteCount(segment) > 255) return false;
        return true;
    }

    private static readonly HashSet<string> ReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
    };

    /// <summary>
    /// Why a path the cloud sent cannot be a file on Windows, or null: a reserved device name (<c>CON</c>, <c>nul.txt</c>,
    /// <c>COM1</c>), a name ending in a dot or space, or a character Windows does not allow in names (<c>&lt;&gt;:"|?*</c> and
    /// control characters). Such a path is kept in the cloud's package and reported, never written.
    /// </summary>
    public static string? WindowsNameProblem(string path)
    {
        foreach (var segment in path.Split('/'))
        {
            if (segment.Length == 0) continue;
            if (segment.EndsWith('.') || segment.EndsWith(' ')) return $"{segment} ends with a dot or a space, which Windows does not allow in names.";
            if (segment.Any(character => character < 32 || "<>:\"|?*".Contains(character))) return $"{segment} has a character Windows does not allow in names.";
            var stem = segment.Split('.')[0].TrimEnd(' ');
            if (ReservedNames.Contains(stem)) return $"{segment} is a name Windows keeps for devices.";
        }
        return null;
    }

    /// <summary>Throws the console's own limits as a sentence before anything is sent.</summary>
    public static void CheckLimits(IReadOnlyList<HandoffScannedFile> files, long sessionBytes, HandoffLimits limits)
    {
        if (files.Count > limits.MaxFiles)
            throw HandoffFailure.TooLarge($"This folder has {files.Count} files to save; the most a checkpoint holds is {limits.MaxFiles}. Ignore folders you don't need in .gitignore.");
        var big = files.Where(file => !file.IsLink && file.Size > limits.MaxFileBytes).ToList();
        if (big.Count > 0)
        {
            var names = string.Join(", ", big.Take(5).Select(file => file.Path));
            var subject = big.Count == 1 ? "A file is" : $"{big.Count} files are";
            throw HandoffFailure.TooLarge($"{subject} over the {FormatBytes(limits.MaxFileBytes)} limit for one file: {names}. Ignore them in .gitignore or move them out of the folder.");
        }
        if (sessionBytes > limits.MaxSessionBytes)
            throw HandoffFailure.TooLarge($"This conversation is {FormatBytes(sessionBytes)}; the most that can move to the cloud is {FormatBytes(limits.MaxSessionBytes)}.");
        var total = files.Aggregate(sessionBytes, (sum, file) => sum + file.Size);
        if (total > limits.MaxFolderBytes)
            throw HandoffFailure.TooLarge($"This folder has {FormatBytes(total)} to save; the limit is {FormatBytes(limits.MaxFolderBytes)}. Ignore large folders in .gitignore, or move big files out of the folder.");
    }

    public static string FormatBytes(long value)
    {
        const double kb = 1024, mb = kb * 1024, gb = mb * 1024;
        double number = value;
        if (number >= gb) return (number / gb).ToString("0.0", CultureInfo.InvariantCulture) + " GB";
        if (number >= mb) return (number / mb).ToString("0.0", CultureInfo.InvariantCulture) + " MB";
        if (number >= kb) return (number / kb).ToString("0.0", CultureInfo.InvariantCulture) + " KB";
        return $"{value} bytes";
    }

    // Walking

    private static bool HasGitSegment(string path) => path.Split('/').Contains(".git", OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    private static void RequireSafe(List<HandoffScannedFile> files)
    {
        var unsafePaths = files.Where(file => !IsSafeRelativePath(file.Path)).ToList();
        if (unsafePaths.Count == 0) return;
        var names = string.Join(", ", unsafePaths.Take(3).Select(file => file.Path));
        throw HandoffFailure.UnsafePath($"These names can't be saved for the cloud: {names}. Rename them (no backslashes, names up to 255 bytes).");
    }

    /// <summary>The full path of <paramref name="relative"/> (with <c>/</c>) under <paramref name="root"/>.</summary>
    public static string Full(string root, string relative) => Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));

    /// <summary>Adds the files of <see cref="AlwaysIncluded"/> folders that git left out, without following links.</summary>
    private static void AddAlwaysIncluded(string root, List<HandoffScannedFile> files)
    {
        var listed = files.Select(file => file.Path).ToHashSet(StringComparer.Ordinal);
        foreach (var folder in AlwaysIncluded)
        {
            // Every folder on the way must be a real folder, so a link or junction can't pull in files from elsewhere.
            var current = root;
            var safe = true;
            foreach (var segment in folder.Split('/'))
            {
                current = Path.Combine(current, segment);
                var info = new DirectoryInfo(current);
                if (!info.Exists || info.LinkTarget is not null) { safe = false; break; }
            }
            if (!safe) continue;
            var found = new List<HandoffScannedFile>();
            Walk(root, folder, [], found);
            foreach (var file in found)
                if (listed.Add(file.Path)) files.Add(file);
        }
    }

    private static void Walk(string root, string relative, List<HandoffIgnoreRule> rules, List<HandoffScannedFile> files)
    {
        var directory = relative.Length == 0 ? root : Full(root, relative);
        List<string> names;
        try
        {
            names = Directory.EnumerateFileSystemEntries(directory).Select(entry => Path.GetFileName(entry)).OrderBy(name => name, StringComparer.Ordinal).ToList();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw HandoffFailure.Io($"{(relative.Length == 0 ? Path.GetFileName(root) : relative)} could not be read: {error.Message}");
        }
        foreach (var name in names)
        {
            if (string.Equals(name, ".git", OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)) continue;
            var path = relative.Length == 0 ? name : relative + "/" + name;
            FileSystemInfo info;
            try
            {
                var full = Full(root, path);
                var attributes = File.GetAttributes(full);
                info = attributes.HasFlag(FileAttributes.Directory) ? new DirectoryInfo(full) : new FileInfo(full);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                continue;
            }
            var isLink = info.LinkTarget is not null;
            if (info is DirectoryInfo && !isLink)
            {
                if (rules.Any(rule => rule.Matches(path, name, directory: true))) continue;
                Walk(root, path, rules, files);
            }
            else
            {
                if (rules.Any(rule => rule.Matches(path, name, directory: info is DirectoryInfo))) continue;
                if (Entry(root, path) is { } file) files.Add(file);
            }
        }
    }

    /// <summary>The file or link at <paramref name="path"/>, or null when it is gone or something else (a folder, a device).</summary>
    internal static HandoffScannedFile? Entry(string root, string path, bool executableInGit = false)
    {
        var full = Full(root, path);
        try
        {
            var attributes = File.GetAttributes(full);
            FileSystemInfo info = attributes.HasFlag(FileAttributes.Directory) ? new DirectoryInfo(full) : new FileInfo(full);
            var modified = (info.LastWriteTimeUtc.Ticks - DateTime.UnixEpoch.Ticks) * 100;
            if (info.LinkTarget is { Length: > 0 } target)
            {
                // Windows writes relative link targets with backslashes; the console and the cloud read them with slashes.
                var text = OperatingSystem.IsWindows() && !Path.IsPathRooted(target) ? target.Replace('\\', '/') : target;
                return new HandoffScannedFile(path, text, 0, 511, modified);
            }
            // A reparse point that is not a link (a Windows socket file, a cloud placeholder) and devices are not files.
            if (info is not FileInfo file || attributes.HasFlag(FileAttributes.Device) || attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
            return new HandoffScannedFile(path, null, file.Length, ModeOf(full, file, executableInGit), modified);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>
    /// The permission bits the console keeps (<c>st_mode &amp; 0o7777</c>). Windows has none: a file is 0o644, 0o755 when
    /// git records it as executable, and without its write bits when it is read-only.
    /// </summary>
    internal static int ModeOf(string full, FileInfo file, bool executableInGit)
    {
        if (!OperatingSystem.IsWindows()) return (int)File.GetUnixFileMode(full) & 0x0FFF;
        var mode = executableInGit ? 0b111_101_101 : 0b110_100_100;
        return file.IsReadOnly ? mode & ~0b010_010_010 : mode;
    }
}

/// <summary>
/// One ignore pattern with gitignore meaning, as far as the default list needs: a trailing <c>/</c> matches folders only, a
/// pattern without <c>/</c> matches a name at any depth, <c>*</c> and <c>?</c> are wildcards. On Windows names match
/// whatever their letter case, as git's <c>core.ignorecase</c> does there.
/// </summary>
public sealed class HandoffIgnoreRule
{
    private readonly Regex pattern;
    private readonly bool directoryOnly;
    private readonly bool anchored;

    private HandoffIgnoreRule(Regex pattern, bool directoryOnly, bool anchored)
    {
        this.pattern = pattern;
        this.directoryOnly = directoryOnly;
        this.anchored = anchored;
    }

    public static HandoffIgnoreRule? Parse(string raw)
    {
        var text = raw.Trim(' ', '\t');
        if (text.Length == 0 || text.StartsWith('#') || text.StartsWith('!')) return null;
        var directoryOnly = text.EndsWith('/');
        text = text.TrimEnd('/');
        var anchored = text.Contains('/');
        text = text.TrimStart('/');
        if (text.Length == 0) return null;
        var options = RegexOptions.CultureInvariant | (OperatingSystem.IsWindows() ? RegexOptions.IgnoreCase : RegexOptions.None);
        return new HandoffIgnoreRule(new Regex("^" + Glob(text, anchored) + "$", options), directoryOnly, anchored);
    }

    public bool Matches(string path, string name, bool directory) => (!directoryOnly || directory) && pattern.IsMatch(anchored ? path : name);

    /// <summary>fnmatch(3) as a regular expression; with <paramref name="pathname"/> a wildcard never crosses a <c>/</c>.</summary>
    private static string Glob(string glob, bool pathname)
    {
        var builder = new StringBuilder();
        for (var index = 0; index < glob.Length; index++)
        {
            var character = glob[index];
            switch (character)
            {
                case '*':
                    builder.Append(pathname ? "[^/]*" : ".*");
                    break;
                case '?':
                    builder.Append(pathname ? "[^/]" : ".");
                    break;
                case '[':
                    var close = glob.IndexOf(']', index + 2);
                    if (close < 0)
                    {
                        builder.Append(@"\[");
                        break;
                    }
                    var set = glob[(index + 1)..close];
                    if (set.StartsWith('!')) set = "^" + set[1..];
                    builder.Append('[').Append(set.Replace(@"\", @"\\", StringComparison.Ordinal)).Append(']');
                    index = close;
                    break;
                case '\\' when index + 1 < glob.Length:
                    builder.Append(Regex.Escape(glob[++index].ToString()));
                    break;
                default:
                    builder.Append(Regex.Escape(character.ToString()));
                    break;
            }
        }
        return builder.ToString();
    }
}

/// <summary>
/// The <c>git</c> command, run as a child process in the folder. On Windows it is <c>git.exe</c> from the <c>PATH</c> or
/// Git for Windows' usual place; when there is none, folders are walked with the default ignore list instead.
/// </summary>
public sealed class HandoffGit(string executable)
{
    public string Executable { get; } = executable;

    /// <summary>A git that runs without asking anything: the first <c>git</c> on the <c>PATH</c>, else the usual install places.</summary>
    public static HandoffGit? Find(IReadOnlyDictionary<string, string>? environment = null)
    {
        string? Variable(string name) => environment is not null ? environment.GetValueOrDefault(name) : Environment.GetEnvironmentVariable(name);
        var windows = OperatingSystem.IsWindows();
        var candidates = new List<string>();
        foreach (var directory in (Variable("PATH") ?? Variable("Path") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            candidates.Add(Path.Combine(directory.Trim('"'), windows ? "git.exe" : "git"));
        if (windows)
        {
            foreach (var root in new[] { Variable("ProgramFiles"), Variable("ProgramW6432"), Variable("ProgramFiles(x86)") })
                if (!string.IsNullOrEmpty(root)) candidates.Add(Path.Combine(root, "Git", "cmd", "git.exe"));
            if (Variable("LOCALAPPDATA") is { Length: > 0 } local) candidates.Add(Path.Combine(local, "Programs", "Git", "cmd", "git.exe"));
        }
        else
        {
            candidates.AddRange(["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"]);
        }
        return candidates.FirstOrDefault(File.Exists) is { } found ? new HandoffGit(found) : null;
    }

    /// <summary>True when the folder or a folder above it has a <c>.git</c> folder or file.</summary>
    public static bool IsInsideRepository(string folder)
    {
        for (var directory = new DirectoryInfo(Path.GetFullPath(folder)); directory is not null; directory = directory.Parent)
        {
            var marker = Path.Combine(directory.FullName, ".git");
            if (Directory.Exists(marker) || File.Exists(marker)) return true;
        }
        return false;
    }

    /// <summary>Tracked files and untracked files git does not ignore, relative to the folder; null when git fails.</summary>
    public List<string>? TryListFiles(string folder)
    {
        try
        {
            var output = Run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], folder);
            var seen = new HashSet<string>();
            return Encoding.UTF8.GetString(output).Split('\0').Where(path => path.Length > 0 && !path.EndsWith('/') && seen.Add(path)).ToList();
        }
        catch (HandoffFailure)
        {
            return null;
        }
    }

    /// <summary>Tracked files git records as executable (mode 100755): Windows has no executable bit of its own.</summary>
    public HashSet<string> ExecutableFiles(string folder)
    {
        try
        {
            var output = Encoding.UTF8.GetString(Run(["ls-files", "--stage", "-z"], folder));
            var executable = new HashSet<string>();
            foreach (var line in output.Split('\0'))
            {
                var tab = line.IndexOf('\t');
                if (tab > 0 && line.StartsWith("100755 ", StringComparison.Ordinal)) executable.Add(line[(tab + 1)..]);
            }
            return executable;
        }
        catch (HandoffFailure)
        {
            return [];
        }
    }

    /// <summary>The patterns of <c>.git/info/exclude</c> and of the global excludes file, for the cloud's walk on return.</summary>
    public ValueList<string> IgnorePatterns(string folder)
    {
        var files = new List<string>();
        try
        {
            var path = Encoding.UTF8.GetString(Run(["rev-parse", "--git-path", "info/exclude"], folder)).Trim();
            if (path.Length > 0) files.Add(Path.IsPathRooted(path) ? path : Path.Combine(folder, path));
        }
        catch (HandoffFailure)
        {
        }
        var configured = "";
        try
        {
            configured = Encoding.UTF8.GetString(Run(["config", "--path", "--get", "core.excludesFile"], folder)).Trim();
        }
        catch (HandoffFailure)
        {
        }
        if (configured.Length > 0)
        {
            files.Add(configured);
        }
        else
        {
            var config = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME") is { Length: > 0 } xdg ? xdg
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".config");
            files.Add(Path.Combine(config, "git", "ignore"));
        }
        var patterns = new List<string>();
        foreach (var file in files)
        {
            try
            {
                var info = new FileInfo(file);
                if (!info.Exists || info.Length >= 1_000_000) continue;
                foreach (var line in File.ReadAllLines(file))
                {
                    var pattern = line.Trim(' ', '\t');
                    if (pattern.Length == 0 || pattern.StartsWith('#') || pattern.Length > 1000 || patterns.Contains(pattern)) continue;
                    patterns.Add(pattern);
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
            }
        }
        return patterns.Take(1000).ToValueList();
    }

    public byte[] Run(IReadOnlyList<string> arguments, string folder)
    {
        var info = new ProcessStartInfo(Executable)
        {
            WorkingDirectory = folder,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments) info.ArgumentList.Add(argument);
        info.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        try
        {
            using var process = Process.Start(info) ?? throw HandoffFailure.Io("git could not start.");
            process.StandardInput.Close();
            var errors = process.StandardError.ReadToEndAsync();
            using var output = new MemoryStream();
            process.StandardOutput.BaseStream.CopyTo(output);
            process.WaitForExit();
            _ = errors.Result;
            if (process.ExitCode != 0) throw HandoffFailure.Io($"git {arguments.FirstOrDefault()} failed with status {process.ExitCode}.");
            return output.ToArray();
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
        {
            throw HandoffFailure.Io($"git could not run: {error.Message}");
        }
    }
}
