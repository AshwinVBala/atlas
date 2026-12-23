using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Microsoft.Win32;
using Microsoft.Windows.AppLifecycle;
using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;
using SeyaliCore.Engine;
using SeyaliCore.Platform;
using SeyaliCore.ViewModels;
using Windows.ApplicationModel.DataTransfer;
using Windows.Security.Credentials;
using Windows.Storage.Pickers;

namespace SeyaliAgent.Services;

/// <summary>Builds the view models' platform services for this window.</summary>
public static class WindowsEnvironment
{
    public static AppEnvironment Create(MainWindow window)
    {
        var paths = new WindowsPaths();
        var managed = PolicySettings.Read();
        var settings = new AppSettings(new JsonFileSettingsStore(Path.Combine(paths.SupportDirectory, "settings.json"), managed));
        return new AppEnvironment
        {
            Settings = settings,
            Secrets = new CredentialManagerSecretStore(),
            Paths = paths,
            Launcher = new SystemProcessLauncher(),
            Dispatcher = new ContextDispatcher(SynchronizationContext.Current ?? new SynchronizationContext()),
            Dialogs = new WindowsDialogs(window),
            Notifier = new WindowsNotifier(window),
            ImageCodec = new WindowsImageCodec(),
            EngineExecutable = EngineLocator.Find,
            Platform = EnginePlatform.Windows,
            ExtraCertificatesFile = RootCertificates.Export(Path.Combine(paths.SupportDirectory, "engine")),
            AppVersion = typeof(WindowsEnvironment).Assembly.GetName().Version?.ToString(3) ?? "0.1.0",
        };
    }
}

/// <summary>The bundled engine: <c>seyali.exe</c> next to <c>SeyaliAgent.exe</c>. A Debug build also reads <c>SEYALI_ENGINE_PATH</c>.</summary>
public static class EngineLocator
{
    public static string? Find()
    {
#if DEBUG
        if (Environment.GetEnvironmentVariable("SEYALI_ENGINE_PATH") is { Length: > 0 } overridden && File.Exists(overridden)) return overridden;
#endif
        var bundled = Path.Combine(AppContext.BaseDirectory, "seyali.exe");
        return File.Exists(bundled) ? bundled : null;
    }
}

/// <summary>
/// The member's personal key, one entry per console, in Windows Credential Manager (the Credential Locker behind
/// <see cref="PasswordVault"/>). Only this Windows user can read it.
/// </summary>
public sealed class CredentialManagerSecretStore : ISecretStore
{
    public const string Resource = "Seyali Agent sign-in";
    private readonly PasswordVault vault = new();

    public string? Read(string account)
    {
        try
        {
            var credential = vault.Retrieve(Resource, account);
            credential.RetrievePassword();
            return credential.Password;
        }
        catch (COMException)
        {
            return null;
        }
    }

    public void Save(string account, string secret)
    {
        Delete(account);
        vault.Add(new PasswordCredential(Resource, account, secret));
    }

    public void Delete(string account)
    {
        try
        {
            vault.Remove(vault.Retrieve(Resource, account));
        }
        catch (COMException)
        {
        }
    }
}

/// <summary><c>%LOCALAPPDATA%\Seyali Agent</c> for settings, the engine's data and the remote-session journal; logs in its <c>Logs</c> folder.</summary>
public sealed class WindowsPaths : IAppPaths
{
    public string SupportDirectory { get; } = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Seyali Agent");
    public string LogDirectory => Path.Combine(SupportDirectory, "Logs");
    public string HomeDirectory { get; } = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    public string TemporaryDirectory { get; } = Path.GetTempPath().TrimEnd('\\');

    public static void LogCrash(Exception error)
    {
        try
        {
            var paths = new WindowsPaths();
            Directory.CreateDirectory(paths.LogDirectory);
            File.AppendAllText(Path.Combine(paths.LogDirectory, "app.log"), $"[{DateTimeOffset.Now:O}] {error}\n");
        }
        catch (IOException)
        {
        }
    }
}

/// <summary>
/// Values IT sets with Group Policy or Intune under <c>Software\Policies\ParaFrames\Seyali Agent</c> (machine first, then
/// user). A value set there cannot be changed in the app, like a managed preference on a Mac.
/// </summary>
public static class PolicySettings
{
    public const string KeyPath = @"Software\Policies\ParaFrames\Seyali Agent";

    public static Dictionary<string, string> Read()
    {
        var values = new Dictionary<string, string>();
        foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
        {
            using var key = hive.OpenSubKey(KeyPath);
            if (key is null) continue;
            foreach (var name in key.GetValueNames())
                if (key.GetValue(name) is string value && value.Trim().Length > 0) values[name] = value.Trim();
        }
        return values;
    }
}

/// <summary>Registers <c>seyali-agent://</c> for this Windows user, so the console's sign-in page can hand the app its code.</summary>
public static class ProtocolRegistration
{
    public static void Register()
    {
        try
        {
            var exe = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "SeyaliAgent.exe");
            ActivationRegistrationManager.RegisterForProtocolActivation(SeyaliCore.Console.DesktopSignIn.CallbackScheme, $"{exe},0", "Seyali Agent", exe);
        }
        catch (COMException error)
        {
            WindowsPaths.LogCrash(error);
        }
    }

    public static void Unregister()
    {
        var exe = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "SeyaliAgent.exe");
        ActivationRegistrationManager.UnregisterForProtocolActivation(SeyaliCore.Console.DesktopSignIn.CallbackScheme, exe);
    }
}

/// <summary>
/// The computer's trusted root certificates as one PEM file, for the engine (<c>NODE_EXTRA_CA_CERTS</c>), so a company
/// proxy or console certificate Windows trusts is trusted by the engine too. The Electron app did the same.
/// </summary>
public static class RootCertificates
{
    public static string? Export(string directory)
    {
        try
        {
            Directory.CreateDirectory(directory);
            var builder = new StringBuilder();
            var seen = new HashSet<string>();
            foreach (var location in new[] { StoreLocation.LocalMachine, StoreLocation.CurrentUser })
            {
                using var store = new X509Store(StoreName.Root, location);
                store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                foreach (var certificate in store.Certificates)
                    if (seen.Add(certificate.Thumbprint)) builder.Append(certificate.ExportCertificatePem()).Append('\n');
            }
            var file = Path.Combine(directory, "trusted-roots.pem");
            File.WriteAllText(file, builder.ToString());
            return file;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Security.Cryptography.CryptographicException)
        {
            WindowsPaths.LogCrash(error);
            return null;
        }
    }
}

/// <summary>Pickers, Explorer, the browser and the clipboard.</summary>
public sealed class WindowsDialogs(MainWindow window) : IDialogs
{
    public async Task<string?> PickFolderAsync(string title, string? startIn)
    {
        var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary, CommitButtonText = "Use folder" };
        picker.FileTypeFilter.Add("*");
        WinRT.Interop.InitializeWithWindow.Initialize(picker, window.Handle);
        var folder = await picker.PickSingleFolderAsync();
        return folder?.Path;
    }

    public async Task<IReadOnlyList<string>> PickImagesAsync()
    {
        var picker = new FileOpenPicker { SuggestedStartLocation = PickerLocationId.PicturesLibrary, ViewMode = PickerViewMode.Thumbnail, CommitButtonText = "Attach" };
        foreach (var extension in SeyaliCore.Engine.ImageAttachments.FileExtensions) picker.FileTypeFilter.Add("." + extension);
        WinRT.Interop.InitializeWithWindow.Initialize(picker, window.Handle);
        var files = await picker.PickMultipleFilesAsync();
        return files.Select(file => file.Path).Where(path => !string.IsNullOrEmpty(path)).ToList();
    }

    /// <summary>Opens a folder in File Explorer, or the folder of a file with the file selected.</summary>
    public void ShowInExplorer(string path) => Process.Start(File.Exists(path)
        ? new ProcessStartInfo("explorer.exe") { Arguments = $"/select,\"{path}\"", UseShellExecute = false }
        : new ProcessStartInfo("explorer.exe") { ArgumentList = { path }, UseShellExecute = false });

    public void OpenUrl(Uri url) => _ = Windows.System.Launcher.LaunchUriAsync(url);

    public void CopyText(string text)
    {
        var package = new DataPackage();
        package.SetText(text);
        Clipboard.SetContent(package);
    }
}

/// <summary>Flashes the taskbar button and shows a Windows notification when a session in the background needs the person.</summary>
public sealed class WindowsNotifier : INotifier
{
    private readonly MainWindow window;
    private readonly bool notifications;

    public WindowsNotifier(MainWindow window)
    {
        this.window = window;
        try
        {
            AppNotificationManager.Default.Register();
            notifications = true;
        }
        catch (COMException)
        {
            notifications = false;
        }
    }

    public void RequestAttention(string title, string message)
    {
        window.Flash();
        if (!notifications || window.IsForeground) return;
        AppNotificationManager.Default.Show(new AppNotificationBuilder().AddText(title).AddText(message).BuildNotification());
    }
}
