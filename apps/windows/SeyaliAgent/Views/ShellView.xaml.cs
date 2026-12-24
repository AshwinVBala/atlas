using System.ComponentModel;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SeyaliCore.ViewModels;
using Windows.UI.Text;

namespace SeyaliAgent.Views;

public sealed partial class ShellView : UserControl, INotifyPropertyChanged
{
    public ShellView(AppViewModel model)
    {
        Model = model;
        InitializeComponent();
        model.PropertyChanged += OnModelChanged;
        model.Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(ChatViewModel.SelectedSessionID) or nameof(ChatViewModel.Folder)) RaiseFills();
        };
        ShowRoute();
        ApplySidebar();
    }

    public AppViewModel Model { get; }
    public event PropertyChangedEventHandler? PropertyChanged;

    public Brush NewSessionFill => Fill(Model.Route == AppRoute.Chat && Model.Chat.SelectedSessionID is null);
    public Brush ArtifactsFill => Fill(Model.Route == AppRoute.Artifacts);
    public Brush AutomationsFill => Fill(Model.Route == AppRoute.Automations);
    public Brush JournalFill => Fill(Model.Route == AppRoute.Journal);
    /// <summary>The journal belongs to a folder, so it opens once one is.</summary>
    public bool HasFolder => Model.Chat.Folder is not null;

    public static double MissingOpacity(bool missing) => missing ? 0.55 : 1;
    public static FontWeight Weight(bool strong) => strong ? FontWeights.Medium : FontWeights.Normal;
    public static string Chevron(bool expanded, bool missing) => missing ? "\uE9CE" : expanded ? "\uE70D" : "\uE76C";

    private static Brush Fill(bool selected) =>
        selected ? (Brush)Application.Current.Resources["SeyaliMutedBrush"] : new SolidColorBrush(Microsoft.UI.Colors.Transparent);

    public void ShowLeaving() => Leaving.Visibility = Visibility.Visible;

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppViewModel.Route) or nameof(AppViewModel.SettingsPage)) ShowRoute();
        if (e.PropertyName is nameof(AppViewModel.SidebarVisible)) ApplySidebar();
    }

    private void ApplySidebar()
    {
        var visible = Model.SidebarVisible && Model.Route != AppRoute.Settings;
        Sidebar.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        SidebarColumn.Width = visible ? new GridLength(280) : new GridLength(0);
    }

    private void ShowRoute()
    {
        Page.Content = Model.Route switch
        {
            AppRoute.Artifacts => new ArtifactsView(Model),
            AppRoute.Automations => new AutomationsView(Model),
            AppRoute.Journal => new JournalView(Model),
            AppRoute.Settings => new SettingsView(Model),
            _ => Page.Content as ChatView ?? new ChatView(Model),
        };
        ApplySidebar();
        RaiseFills();
    }

    private void RaiseFills()
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(NewSessionFill)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(ArtifactsFill)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(AutomationsFill)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(JournalFill)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(HasFolder)));
    }

    private void NewSession(object sender, RoutedEventArgs e) => Model.StartNewSession();
    private void ShowArtifacts(object sender, RoutedEventArgs e) => Model.Route = AppRoute.Artifacts;
    private void ShowAutomations(object sender, RoutedEventArgs e) => Model.Route = AppRoute.Automations;
    private async void ShowJournal(object sender, RoutedEventArgs e)
    {
        if (Model.Chat.Folder is { } folder) await Model.ShowJournalAsync(folder);
    }
    private void ShowPreferences(object sender, RoutedEventArgs e) => Model.ShowSettings(SettingsPage.Preferences);
    private void ShowUsage(object sender, RoutedEventArgs e) => Model.ShowSettings(SettingsPage.Usage);
    private void ShowAccount(object sender, RoutedEventArgs e) => Model.ShowSettings(SettingsPage.Account);

    private async void AddFolder(object sender, RoutedEventArgs e)
    {
        Model.Route = AppRoute.Chat;
        await Model.Chat.AddWorkspaceAsync();
    }

    private void NewSessionShortcut(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        Model.StartNewSession();
        args.Handled = true;
    }

    private void AddFolderShortcut(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        AddFolder(sender, new RoutedEventArgs());
        args.Handled = true;
    }

    private void ToggleSidebarShortcut(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        Model.SidebarVisible = !Model.SidebarVisible;
        args.Handled = true;
    }

    private async void RowClicked(object sender, ItemClickEventArgs e)
    {
        switch (e.ClickedItem)
        {
            case SidebarWorkspace workspace when workspace.IsMissing:
                await Model.Chat.LocateAsync(workspace.Path);
                break;
            case SidebarWorkspace workspace when workspace.IsActive:
                await Model.Chat.ToggleExpandedAsync(workspace.Path);
                break;
            case SidebarWorkspace workspace:
                Model.Route = AppRoute.Chat;
                await Model.Chat.ActivateAsync(workspace.Path);
                break;
            case SidebarSession session:
                await Model.OpenSessionAsync(session.Value.Id, session.WorkspacePath);
                break;
            case SidebarAddFolder:
                AddFolder(sender, new RoutedEventArgs());
                break;
        }
    }

    private void RowRightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if ((e.OriginalSource as FrameworkElement)?.DataContext is not SidebarItem item) return;
        var menu = new MenuFlyout();
        void Add(string text, Action action)
        {
            var entry = new MenuFlyoutItem { Text = text };
            entry.Click += (_, _) => action();
            menu.Items.Add(entry);
        }
        switch (item)
        {
            case SidebarWorkspace workspace:
                if (workspace.IsMissing) Add("Locate...", () => _ = Model.Chat.LocateAsync(workspace.Path));
                else
                {
                    Add("New session", () => _ = Model.StartNewSessionInAsync(workspace.Path));
                    Add(workspace.IsExpanded ? "Hide sessions" : "Show sessions", () => _ = Model.Chat.ToggleExpandedAsync(workspace.Path));
                    Add("Show in File Explorer", () => Model.Chat.ShowInExplorer(workspace.Path));
                }
                menu.Items.Add(new MenuFlyoutSeparator());
                Add("Remove from sidebar", () => _ = Model.Chat.RemoveWorkspaceAsync(workspace.Path));
                break;
            case SidebarSession session:
                Add("Rename...", () => _ = RenameAsync(session));
                Add("Delete...", () => _ = DeleteAsync(session));
                break;
            default:
                return;
        }
        menu.ShowAt((FrameworkElement)e.OriginalSource, e.GetPosition((UIElement)e.OriginalSource));
        e.Handled = true;
    }

    private async Task RenameAsync(SidebarSession session)
    {
        var box = new TextBox { Text = session.Title };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(box, "Session name");
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "Rename session", Content = box, PrimaryButtonText = "Rename", CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        if (await dialog.ShowAsync() == ContentDialogResult.Primary) await Model.Chat.RenameAsync(session.Value, box.Text);
    }

    private async Task DeleteAsync(SidebarSession session)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "Delete this session?",
            Content = "The conversation is removed from this PC. Changes the agent made to your files stay.",
            PrimaryButtonText = $"Delete {session.Title}", CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Close,
        };
        if (await dialog.ShowAsync() == ContentDialogResult.Primary) await Model.Chat.DeleteAsync(session.Value);
    }

    private async void SignOut(object sender, RoutedEventArgs e)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "Sign out of Seyali Agent?",
            Content = "The agent stops and this PC's key is revoked. Your sessions stay on this PC.",
            PrimaryButtonText = "Sign out", CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Close,
        };
        if (await dialog.ShowAsync() == ContentDialogResult.Primary) await Model.SignOutAsync();
    }
}

/// <summary>Picks the sidebar row template by the row's type.</summary>
public sealed partial class SidebarTemplateSelector : DataTemplateSelector
{
    public DataTemplate? Workspace { get; set; }
    public DataTemplate? Session { get; set; }
    public DataTemplate? Empty { get; set; }
    public DataTemplate? Add { get; set; }

    protected override DataTemplate? SelectTemplateCore(object item) => item switch
    {
        SidebarWorkspace => Workspace,
        SidebarSession => Session,
        SidebarEmpty => Empty,
        _ => Add,
    };

    protected override DataTemplate? SelectTemplateCore(object item, DependencyObject container) => SelectTemplateCore(item);
}
