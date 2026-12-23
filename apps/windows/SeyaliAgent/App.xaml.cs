using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using SeyaliAgent.Services;
using SeyaliCore.ViewModels;
using Windows.ApplicationModel.Activation;

namespace SeyaliAgent;

/// <summary>
/// One Seyali Agent per person: a second launch (or the browser opening a <c>seyali-agent://</c> sign-in link) hands its
/// arguments to the running window and exits.
/// </summary>
public static class Program
{
    private const string InstanceKey = "SeyaliAgent.Main";

    [STAThread]
    public static int Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        if (RedirectedToRunningApp()) return 0;
        Application.Start(callback =>
        {
            var context = new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread());
            SynchronizationContext.SetSynchronizationContext(context);
            _ = new App();
        });
        return 0;
    }

    private static bool RedirectedToRunningApp()
    {
        var activation = AppInstance.GetCurrent().GetActivatedEventArgs();
        var main = AppInstance.FindOrRegisterForKey(InstanceKey);
        if (main.IsCurrent)
        {
            main.Activated += (_, e) => App.Current?.Activated(e);
            return false;
        }
        using var done = new ManualResetEventSlim();
        _ = Task.Run(async () =>
        {
            await main.RedirectActivationToAsync(activation);
            done.Set();
        });
        done.Wait(TimeSpan.FromSeconds(10));
        return true;
    }
}

public partial class App : Application
{
    private MainWindow? window;
    private string? pendingLink;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) =>
        {
            WindowsPaths.LogCrash(e.Exception);
            e.Handled = true;
        };
    }

    public static new App? Current => Application.Current as App;

    public AppViewModel? Model { get; private set; }

    protected override void OnLaunched(Microsoft.UI.Xaml.LaunchActivatedEventArgs args)
    {
        ProtocolRegistration.Register();
        window = new MainWindow();
        var environment = WindowsEnvironment.Create(window);
        Model = new AppViewModel(environment);
        SystemWatcher.Watch(Model, window.DispatcherQueue);
        window.Attach(Model);
        window.Activate();
        pendingLink = LinkFrom(AppInstance.GetCurrent().GetActivatedEventArgs());
        _ = StartAsync();
    }

    private async Task StartAsync()
    {
        if (Model is null) return;
        await Model.LaunchAsync();
        if (pendingLink is { } link)
        {
            pendingLink = null;
            await Model.HandleCallbackAsync(link);
        }
    }

    /// <summary>Another launch was redirected here: bring the window forward and take its sign-in link.</summary>
    public void Activated(AppActivationArguments e)
    {
        window?.DispatcherQueue.TryEnqueue(() =>
        {
            window.BringToFront();
            if (LinkFrom(e) is { } link && Model is { } model) _ = model.HandleCallbackAsync(link);
        });
    }

    private static string? LinkFrom(AppActivationArguments e) =>
        e.Kind == ExtendedActivationKind.Protocol && e.Data is IProtocolActivatedEventArgs protocol ? protocol.Uri.OriginalString : null;
}
