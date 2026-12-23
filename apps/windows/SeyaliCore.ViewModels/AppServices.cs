using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;

namespace SeyaliCore.ViewModels;

/// <summary>Windows the view models open: pickers and the shell. The WinUI app implements them; tests script them.</summary>
public interface IDialogs
{
    /// <summary>A folder the person chose, or null when they cancelled.</summary>
    Task<string?> PickFolderAsync(string title, string? startIn);

    /// <summary>Image files the person chose; empty when they cancelled.</summary>
    Task<IReadOnlyList<string>> PickImagesAsync();

    void ShowInExplorer(string path);
    void OpenUrl(Uri url);
    void CopyText(string text);
}

/// <summary>Everything the view models need from the platform, in one place so the app and the tests build it the same way.</summary>
public sealed record AppEnvironment
{
    public required AppSettings Settings { get; init; }
    public required ISecretStore Secrets { get; init; }
    public required IAppPaths Paths { get; init; }
    public required IProcessLauncher Launcher { get; init; }
    public required IUiDispatcher Dispatcher { get; init; }
    public required IDialogs Dialogs { get; init; }
    public required INotifier Notifier { get; init; }
    public required IImageCodec ImageCodec { get; init; }
    /// <summary>The bundled engine, next to the app's exe; null when the build has none.</summary>
    public required Func<string?> EngineExecutable { get; init; }
    public EnginePlatform Platform { get; init; } = OperatingSystem.IsWindows() ? EnginePlatform.Windows : EnginePlatform.Unix;
    public IReadOnlyDictionary<string, string> InheritedEnvironment { get; init; } = CurrentEnvironment();
    public string? ExtraCertificatesFile { get; init; }
    public string AppVersion { get; init; } = "0.1.0";
    public string UserName { get; init; } = Environment.UserName;
    /// <summary>The PC's name, as Windows shows it, for the phone's list of computers.</summary>
    public string ComputerName { get; init; } = Environment.MachineName;
    /// <summary>The console's transport; tests inject one, the app sends over HTTPS with retries.</summary>
    public Func<IHttpTransport>? ConsoleTransport { get; init; }
    /// <summary>The handler for the engine's event stream: no proxy and no cookies.</summary>
    public Func<HttpMessageHandler> LoopbackHandler { get; init; } = HttpClientTransport.LoopbackHandler;
    /// <summary>Only for tests: point the engine at a model server instead of the console's Seyali Guard.</summary>
    public string? ModelBaseUrlOverride { get; init; }
    public Func<string, bool> DirectoryExists { get; init; } = Directory.Exists;

    public string UserAgent => $"SeyaliAgent-windows/{AppVersion}";

    public static Dictionary<string, string> CurrentEnvironment()
    {
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
            if (entry.Key is string key && entry.Value is string value) values[key] = value;
        return values;
    }
}
