using System.Security.Cryptography;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

public enum EnginePlatform
{
    Unix,
    Windows,
}

/// <summary>
/// How the app starts the bundled <c>seyali</c> engine: its arguments and a minimal environment.
///
/// The engine runs <c>seyali serve --stdio</c> on a free loopback port. In stdio mode it prints <c>{"url": "..."}</c>
/// once it listens, removes the server password from the environment its tools inherit, and exits when its standard
/// input closes, so it never outlives the app. The model provider is the compiled-in <c>paraframes</c> provider,
/// pointed at the console's Seyali Guard (<c>&lt;console&gt;/v1</c>) with the member's own key.
/// </summary>
public sealed record EngineProcessConfiguration
{
    public required string Executable { get; init; }
    public required Uri Console { get; init; }
    public required string ApiKey { get; init; }
    public required string Password { get; init; }
    /// <summary>The engine's config, data, cache and state, e.g. <c>%LOCALAPPDATA%\Seyali Agent\engine</c>.</summary>
    public required string SupportDirectory { get; init; }
    public required string HomeDirectory { get; init; }
    public required string TemporaryDirectory { get; init; }
    /// <summary>Folder the engine starts in. Sessions name their own folder, so this is only the default.</summary>
    public required string WorkingDirectory { get; init; }
    public string? UserName { get; init; }
    public string? Shell { get; init; }
    public EnginePlatform Platform { get; init; } = EnginePlatform.Unix;
    /// <summary>The app's own environment. On Windows the system variables the engine and its tools need come from here.</summary>
    public IReadOnlyDictionary<string, string> Inherited { get; init; } = new Dictionary<string, string>();
    /// <summary>A PEM file with the computer's trusted root certificates, so the engine trusts what the system trusts.</summary>
    public string? ExtraCertificatesFile { get; init; }
    /// <summary>Overrides <see cref="ModelBaseUrl"/>. Only tests point the engine at a model server directly.</summary>
    public string? ModelBaseUrlOverride { get; init; }

    /// <summary>Where command-line tools live on a Mac, since apps started from Finder get a bare PATH.</summary>
    public const string DefaultUnixPath = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

    /// <summary>Windows variables passed on as they are: without them sockets, shells and Git do not work.</summary>
    public static readonly IReadOnlyList<string> WindowsPassThrough =
    [
        "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
        "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "APPDATA", "LOCALAPPDATA", "ALLUSERSPROFILE", "PUBLIC",
        "HOMEDRIVE", "HOMEPATH", "USERDOMAIN", "COMPUTERNAME", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS",
        "OS", "PSModulePath", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    ];

    public IReadOnlyList<string> Arguments => ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"];

    /// <summary>Seyali Guard's OpenAI-compatible endpoint.</summary>
    public string ModelBaseUrl => ModelBaseUrlOverride ?? ConsoleAddress.Origin(Console) + "/v1";

    public string ConfigDirectory => Join(SupportDirectory, "config");
    public string DataDirectory => Join(SupportDirectory, "data");
    public string CacheDirectory => Join(SupportDirectory, "cache");
    public string StateDirectory => Join(SupportDirectory, "state");

    /// <summary>Directories to create (private to the user) before launch.</summary>
    public IReadOnlyList<string> Directories => [SupportDirectory, ConfigDirectory, DataDirectory, CacheDirectory, StateDirectory];

    public IReadOnlyDictionary<string, string> Environment
    {
        get
        {
            var environment = new Dictionary<string, string>(Platform == EnginePlatform.Windows ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal)
            {
                ["HOME"] = HomeDirectory,
                ["LANG"] = "en_US.UTF-8",
                ["XDG_CONFIG_HOME"] = ConfigDirectory,
                ["XDG_DATA_HOME"] = DataDirectory,
                ["XDG_CACHE_HOME"] = CacheDirectory,
                ["XDG_STATE_HOME"] = StateDirectory,
                ["PARAFRAMES_MODEL_BASE_URL"] = ModelBaseUrl,
                ["PARAFRAMES_MODEL_API_KEY"] = ApiKey,
                ["OPENCODE_SERVER_PASSWORD"] = Password,
            };
            if (Platform == EnginePlatform.Windows)
            {
                var inherited = new Dictionary<string, string>(Inherited, StringComparer.OrdinalIgnoreCase);
                foreach (var name in WindowsPassThrough)
                    if (inherited.TryGetValue(name, out var value) && value.Length > 0) environment[name] = value;
                environment["PATH"] = inherited.TryGetValue("PATH", out var path) && path.Length > 0
                    ? path
                    : @"C:\Windows\system32;C:\Windows;C:\Windows\System32\Wbem;C:\Windows\System32\WindowsPowerShell\v1.0\";
                environment["USERPROFILE"] = HomeDirectory;
                environment["TEMP"] = TemporaryDirectory;
                environment["TMP"] = TemporaryDirectory;
                environment["BUN_CONFIG_DNS_RESULT_ORDER"] = "verbatim";
                if (!string.IsNullOrEmpty(UserName)) environment["USERNAME"] = UserName;
            }
            else
            {
                environment["PATH"] = DefaultUnixPath;
                environment["TMPDIR"] = TemporaryDirectory;
                if (!string.IsNullOrEmpty(UserName))
                {
                    environment["USER"] = UserName;
                    environment["LOGNAME"] = UserName;
                }
                if (!string.IsNullOrEmpty(Shell)) environment["SHELL"] = Shell;
            }
            if (!string.IsNullOrEmpty(ExtraCertificatesFile)) environment["NODE_EXTRA_CA_CERTS"] = ExtraCertificatesFile;
            return environment;
        }
    }

    private string Join(string directory, string name)
    {
        var separator = Platform == EnginePlatform.Windows ? '\\' : '/';
        return directory.TrimEnd('/', '\\') + separator + name;
    }

    /// <summary>
    /// The server address from the engine's first line of output: <c>{"url":"http://127.0.0.1:PORT"}</c> in stdio mode,
    /// or <c>server listening on http://...</c> otherwise. Only loopback addresses are accepted.
    /// </summary>
    public static Uri? ListeningUrl(string line)
    {
        var trimmed = line.Trim();
        string? candidate = null;
        if (trimmed.StartsWith('{'))
        {
            candidate = Json.Parse(trimmed).Str("url");
        }
        else
        {
            var marker = trimmed.IndexOf("server listening on ", StringComparison.Ordinal);
            if (marker >= 0) candidate = trimmed[(marker + "server listening on ".Length)..].Split(' ')[0];
        }
        if (candidate is null || !Uri.TryCreate(candidate, UriKind.Absolute, out var url)) return null;
        if (url.Scheme != "http" || url.IsDefaultPort && !candidate.Contains($":{url.Port}", StringComparison.Ordinal)) return null;
        return url.Host is "127.0.0.1" or "localhost" or "[::1]" or "::1" ? url : null;
    }

    /// <summary>A random password for the engine's HTTP Basic auth.</summary>
    public static string RandomPassword()
    {
        const string alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        return new string(Enumerable.Range(0, 40).Select(_ => alphabet[RandomNumberGenerator.GetInt32(alphabet.Length)]).ToArray());
    }
}
