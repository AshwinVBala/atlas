using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using SeyaliAgent.Views;
using SeyaliCore.ViewModels;

namespace SeyaliAgent;

/// <summary>The app's one window: sign-in, or the sidebar and the page, like the Mac app's window.</summary>
public sealed partial class MainWindow : Window
{
    private AppViewModel? model;
    private bool closingAfterHandoff;

    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(TitleBar);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "AppIcon.ico"));
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1280, 840));
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.PreferredMinimumWidth = 900;
            presenter.PreferredMinimumHeight = 600;
        }
        AppWindow.Closing += OnClosing;
        Activated += (_, e) =>
        {
            IsForeground = e.WindowActivationState != WindowActivationState.Deactivated;
            if (IsForeground && model is { Phase: AppPhase.Ready }) _ = model.Chat.CheckWorkspacesOnDiskAsync();
        };
    }

    public nint Handle => WinRT.Interop.WindowNative.GetWindowHandle(this);
    public bool IsForeground { get; private set; } = true;

    public void Attach(AppViewModel model)
    {
        this.model = model;
        model.PropertyChanged += OnModelChanged;
        ShowPhase();
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppViewModel.Phase)) ShowPhase();
        if (e.PropertyName is nameof(AppViewModel.SidebarVisible) or nameof(AppViewModel.Phase))
            SidebarToggle.Visibility = model?.Phase == AppPhase.Ready ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ShowPhase()
    {
        if (model is null) return;
        Launching.IsActive = model.Phase == AppPhase.Launching;
        Launching.Visibility = model.Phase == AppPhase.Launching ? Visibility.Visible : Visibility.Collapsed;
        Page.Content = model.Phase switch
        {
            AppPhase.SignedOut => new SignInView(model),
            AppPhase.Ready => new ShellView(model),
            _ => null,
        };
        SidebarToggle.Visibility = model.Phase == AppPhase.Ready ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ToggleSidebar(object sender, RoutedEventArgs e)
    {
        if (model is not null) model.SidebarVisible = !model.SidebarVisible;
    }

    /// <summary>Closing the window quits the app: sessions that keep going move to the cloud first, then the engine stops.</summary>
    private async void OnClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (model is null || closingAfterHandoff) return;
        args.Cancel = true;
        closingAfterHandoff = true;
        if (model.Handoff.ShouldMoveOnQuit && Page.Content is ShellView shell) shell.ShowLeaving();
        await model.QuitAsync();
        model.Shutdown();
        Close();
    }

    public void BringToFront()
    {
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter) presenter.Restore();
        Activate();
        SetForegroundWindow(Handle);
    }

    /// <summary>Flashes the taskbar button until the window comes to the front.</summary>
    public void Flash()
    {
        var info = new FlashInfo { Size = (uint)Marshal.SizeOf<FlashInfo>(), Window = Handle, Flags = 0x3 | 0xC, Count = 0, Timeout = 0 };
        FlashWindowEx(ref info);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FlashInfo
    {
        public uint Size;
        public nint Window;
        public uint Flags;
        public uint Count;
        public uint Timeout;
    }

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool FlashWindowEx(ref FlashInfo info);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetForegroundWindow(nint window);
}
