using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Remote;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

/// <summary>Settings pages for iPhone access, cloud handoff and the setup imported from other coding agents (S2 rows).</summary>
public sealed partial class SettingsView
{
    private static readonly (SettingsPage Page, string Title, string Glyph)[] Pages =
    [
        (SettingsPage.Preferences, "Preferences", "\uE9E9"),
        (SettingsPage.Account, "Account", "\uE77B"),
        (SettingsPage.Usage, "Usage", "\uE9D9"),
        (SettingsPage.Phone, "iPhone", "\uE8EA"),
        (SettingsPage.Cloud, "Cloud", "\uE753"),
        (SettingsPage.ImportedSetup, "Imported setup", "\uEA86"),
        (SettingsPage.Journal, "Journal", "\uE82D"),
    ];

    /// <summary>Redraws when what a page shows changes, and loads what it needs when it opens.</summary>
    private void WatchRemote()
    {
        void Redraw(object? sender, PropertyChangedEventArgs e) => DispatcherQueue.TryEnqueue(Render);
        Model.Remote.PropertyChanged += Redraw;
        Model.Handoff.PropertyChanged += Redraw;
        Model.Imports.PropertyChanged += Redraw;
        Model.Journal.PropertyChanged += Redraw;
        Unloaded += (_, _) =>
        {
            Model.Remote.PropertyChanged -= Redraw;
            Model.Handoff.PropertyChanged -= Redraw;
            Model.Imports.PropertyChanged -= Redraw;
            Model.Journal.PropertyChanged -= Redraw;
        };
        Loaded += async (_, _) =>
        {
            if (Model.SettingsPage == SettingsPage.Cloud) await Model.Handoff.RefreshSettingsAsync();
            if (Model.SettingsPage == SettingsPage.ImportedSetup) await Model.Imports.RefreshAsync(Model.Chat.Folder, force: true);
            if (Model.SettingsPage == SettingsPage.Journal) await Model.Journal.LoadSettingsAsync(Model.Chat.Folder);
        };
    }

    /// <summary>What the person's iPhone may reach on this PC, and whether the PC is connected (P4 and C5: the organization's limit in neutral ink, with a lock).</summary>
    private void RenderPhone(StackPanel stack)
    {
        var remote = Model.Remote;
        stack.Children.Add(new TextBlock { Text = "iPhone", Style = Ui.Style("SeyaliTitleText") });
        var card = new StackPanel();
        var choices = new ComboBox { MinWidth = 220 };
        foreach (var access in Enum.GetValues<RunnerAccess>())
            choices.Items.Add(new ComboBoxItem { Content = RemoteAccessText.Name(access), Tag = access, IsEnabled = remote.Allowed(access) });
        choices.SelectedIndex = (int)remote.ShownChoice;
        choices.SelectionChanged += (_, _) =>
        {
            if (choices.SelectedItem is ComboBoxItem { Tag: RunnerAccess access } && access != remote.ShownChoice) remote.Choose(access);
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(choices, "iPhone access");
        card.Children.Add(Row("iPhone access", RemoteAccessText.Explanation(remote.ShownChoice), choices));
        if (remote.LimitText is { } limit)
        {
            var lockIcon = Ui.Icon("\uE72E");
            ToolTipService.SetToolTip(lockIcon, "Set by your organization");
            card.Children.Add(Row("Set by your organization", limit, lockIcon));
        }
        FrameworkElement? retry = null;
        if (remote.CanRetry)
        {
            var button = new Button { Content = "Try again", Style = Ui.Style("SeyaliSecondaryButton") };
            button.Click += (_, _) => remote.Reconnect();
            retry = button;
        }
        card.Children.Add(Row("Connection", remote.ConnectionText, retry));
        stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = card });
        stack.Children.Add(Ui.Text("Your iPhone reaches this PC through your organization's console. Prompts and answers stay between them; nothing opens a port on this PC.", "SeyaliMutedText"));
    }

    /// <summary>Cloud handoff: the switch, what the organization allows, and the newest checkpoint of each working session.</summary>
    private void RenderCloud(StackPanel stack)
    {
        var handoff = Model.Handoff;
        stack.Children.Add(new TextBlock { Text = "Cloud", Style = Ui.Style("SeyaliTitleText") });
        var card = new StackPanel();
        var toggle = new ToggleSwitch { IsOn = handoff.IsEnabled, IsEnabled = handoff.SwitchAllowed && !handoff.ChangingSetting, OnContent = "", OffContent = "", MinWidth = 0 };
        toggle.Toggled += async (_, _) =>
        {
            if (toggle.IsOn != handoff.IsEnabled) await handoff.SetEnabledAsync(toggle.IsOn);
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(toggle, "Continue in the cloud");
        card.Children.Add(Row("Continue in the cloud when this PC is away or Seyali Agent quits", handoff.SwitchDetail, toggle));
        if (handoff.LockText is { } locked)
        {
            var lockIcon = Ui.Icon("\uE72E");
            ToolTipService.SetToolTip(lockIcon, "Set by your organization");
            card.Children.Add(Row("Set by your organization", locked, lockIcon));
        }
        if (handoff.LimitsText is { } limits) card.Children.Add(Row("Limits", limits));
        foreach (var (id, session) in handoff.WorkingSessions.OrderBy(pair => pair.Key, StringComparer.Ordinal))
        {
            var folder = WorkspacePath.DisplayName(session.Workspace);
            var title = Model.Chat.SessionsIn(session.Workspace).FirstOrDefault(item => item.Id == id)?.DisplayTitle;
            var detail = handoff.Problems.TryGetValue(id, out var problem) ? problem
                : handoff.Saved.TryGetValue(id, out var saved) ? $"Saved {RemoteAccessText.Relative(saved.At, DateTimeOffset.UtcNow)}, {HandoffFileSet.FormatBytes(saved.Bytes)}"
                : "Saved after its next step.";
            card.Children.Add(Row(title is null ? folder : $"{title} in {folder}", detail));
        }
        stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = card });
        stack.Children.Add(Ui.Text("Files are copied exactly as they are on this PC, line endings included, and the files git ignores are left out. Git for Windows decides what git ignores; without it, folders such as node_modules and build are left out.", "SeyaliMutedText"));
    }

    /// <summary>What the open folder brings from other coding agents, with a switch per tool (S2). Blocked items stay visible with the reason (P4, C5).</summary>
    private void RenderImportedSetup(StackPanel stack)
    {
        var imports = Model.Imports;
        stack.Children.Add(new TextBlock { Text = "Imported setup", Style = Ui.Style("SeyaliTitleText") });
        if (Model.Chat.Folder is not { } folder)
        {
            stack.Children.Add(State("\uE8B7", "No folder is open", "Open a folder to see what it brings from Claude Code, Codex, Cursor and GitHub Copilot.", "Open a folder",
                () => _ = Model.Chat.AddWorkspaceAsync()));
            return;
        }
        if (imports.Problem is { } problem) stack.Children.Add(Ui.Text(problem, "SeyaliMutedText"));
        if (imports.Summary is not { } summary)
        {
            stack.Children.Add(Skeleton(3));
            return;
        }
        if (summary.IsEmpty)
        {
            stack.Children.Add(State("\uEA86", "Nothing to bring in", $"{WorkspacePath.DisplayName(folder)} has no setup from Claude Code, Codex, Cursor or GitHub Copilot."));
            return;
        }
        stack.Children.Add(Ui.Text("Imported from", "SeyaliSectionText"));
        var sources = new StackPanel();
        foreach (var source in summary.Sources)
            foreach (var line in source.Lines)
                sources.Children.Add(Row($"{source.Label}: {line.Title}", line.Detail));
        stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = sources });

        if (summary.Servers.Count > 0)
        {
            stack.Children.Add(Ui.Text("Tools", "SeyaliSectionText"));
            var tools = new StackPanel();
            foreach (var server in summary.Servers)
            {
                FrameworkElement trailing;
                if (server.CanToggle)
                {
                    var toggle = new ToggleSwitch { IsOn = server.Status == ImportedServerStatus.On, IsEnabled = !imports.IsChanging(server.Id), OnContent = "", OffContent = "", MinWidth = 0 };
                    toggle.Toggled += async (_, _) =>
                    {
                        if (toggle.IsOn != (server.Status == ImportedServerStatus.On)) await imports.SetAsync(server, toggle.IsOn);
                    };
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(toggle, server.DisplayName);
                    trailing = toggle;
                }
                else
                {
                    trailing = Ui.Text(server.Status == ImportedServerStatus.Blocked ? "Blocked" : "Can't run here", "SeyaliMutedText");
                }
                var row = Row(server.DisplayName, ImportedSetupText.ServerDetail(server), trailing);
                ToolTipService.SetToolTip(row, server.Summary);
                tools.Children.Add(row);
            }
            stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = tools });
        }

        if (summary.Instructions.Count > 0)
        {
            stack.Children.Add(Ui.Text("Instructions", "SeyaliSectionText"));
            var instructions = new StackPanel();
            foreach (var item in summary.Instructions)
                instructions.Children.Add(Row(ImportedSetupText.File(item.Path, summary.Directory), ImportedSetupText.InstructionDetail(item),
                    Ui.Text(ImportedSetupText.InstructionState(item), "SeyaliMutedText")));
            stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = instructions });
        }

        if (summary.Permissions.Count > 0)
        {
            stack.Children.Add(Ui.Text("File limits", "SeyaliSectionText"));
            var rules = new StackPanel();
            foreach (var rule in summary.Permissions)
                rules.Children.Add(Row(rule.Rule, rule.Reason ?? $"{rule.Tool.Label()}. Keeps {string.Join(", ", rule.Denies)} away from the agent.",
                    Ui.Text(rule.Active ? "In use" : "Not used", "SeyaliMutedText")));
            stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = rules });
        }
    }
}

/// <summary>
/// The question about tools found in the folder's Claude Code, Codex, Cursor or VS Code setup, above the conversation
/// while it waits for an answer. Each tool has its own switch; nothing runs until the person says yes (P9, P11, T4).
/// </summary>
public sealed partial class ImportedToolsPrompt : UserControl
{
    public static readonly DependencyProperty AppProperty =
        DependencyProperty.Register(nameof(App), typeof(AppViewModel), typeof(ImportedToolsPrompt), new PropertyMetadata(null, (d, _) => ((ImportedToolsPrompt)d).Attach()));

    public AppViewModel? App
    {
        get => (AppViewModel?)GetValue(AppProperty);
        set => SetValue(AppProperty, value);
    }

    private void Attach()
    {
        if (App is not { } app) return;
        app.Imports.PropertyChanged += (_, _) => DispatcherQueue.TryEnqueue(Render);
        app.Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(ChatViewModel.Folder)) DispatcherQueue.TryEnqueue(Render);
        };
        Render();
    }

    private void Render()
    {
        if (App is not { } app || app.Imports.Prompt(app.Chat.Folder) is not { } question)
        {
            Visibility = Visibility.Collapsed;
            Content = null;
            return;
        }
        Visibility = Visibility.Visible;
        var imports = app.Imports;
        var stack = new StackPanel { Spacing = 8, Padding = new Thickness(16, 10, 16, 10), Background = Ui.Brush("Muted") };
        var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        header.Children.Add(Ui.Icon("\uEA86"));
        header.Children.Add(new TextBlock { Text = question, Style = Ui.Style("SeyaliBodyText"), TextWrapping = TextWrapping.Wrap });
        stack.Children.Add(header);
        var list = new StackPanel { Spacing = 2, Margin = new Thickness(22, 0, 0, 0) };
        foreach (var server in imports.NewServers)
        {
            var row = new Grid { ColumnSpacing = 12 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 1 };
            text.Children.Add(Ui.Text(server.DisplayName));
            var risk = new TextBlock { Text = ImportedSetupText.Risk(server), Style = Ui.Style("SeyaliSmallText"), TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 1 };
            ToolTipService.SetToolTip(risk, server.Summary);
            text.Children.Add(risk);
            row.Children.Add(text);
            var toggle = new ToggleSwitch { IsOn = imports.Choice(server), OnContent = "", OffContent = "", MinWidth = 0 };
            toggle.Toggled += (_, _) => imports.SetChoice(server, toggle.IsOn);
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(toggle, server.DisplayName);
            Grid.SetColumn(toggle, 1);
            row.Children.Add(toggle);
            list.Children.Add(row);
        }
        stack.Children.Add(list);
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        var notNow = new Button { Content = "Not now", Style = Ui.Style("SeyaliSecondaryButton") };
        notNow.Click += async (_, _) => await imports.AnswerPromptAsync(turnOn: false);
        var turnOn = new Button { Content = "Turn on", Style = Ui.Style("SeyaliPrimaryButton"), IsEnabled = imports.CanTurnOn };
        turnOn.Click += async (_, _) => await imports.AnswerPromptAsync(turnOn: true);
        buttons.Children.Add(notNow);
        buttons.Children.Add(turnOn);
        stack.Children.Add(buttons);
        Content = stack;
    }
}

/// <summary>In place of the composer while the open session belongs to the cloud: where it is, and one action (T5, P1).</summary>
public sealed partial class CloudSessionCard : UserControl
{
    public static readonly DependencyProperty AppProperty =
        DependencyProperty.Register(nameof(App), typeof(AppViewModel), typeof(CloudSessionCard), new PropertyMetadata(null, (d, _) => ((CloudSessionCard)d).Attach()));

    public AppViewModel? App
    {
        get => (AppViewModel?)GetValue(AppProperty);
        set => SetValue(AppProperty, value);
    }

    private void Attach()
    {
        if (App is not { } app) return;
        app.Handoff.PropertyChanged += (_, _) => DispatcherQueue.TryEnqueue(Render);
        app.Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(ChatViewModel.SelectedSessionID) or nameof(ChatViewModel.SelectedHeldInCloud)) DispatcherQueue.TryEnqueue(Render);
        };
        Render();
    }

    private void Render()
    {
        if (App is not { } app || app.Chat.SelectedSessionID is not { } id || app.Handoff.Label(id) is not { } title)
        {
            Visibility = Visibility.Collapsed;
            Content = null;
            return;
        }
        Visibility = Visibility.Visible;
        var handoff = app.Handoff;
        var place = handoff.Places.GetValueOrDefault(id);
        var grid = new Grid { ColumnSpacing = 12, Padding = new Thickness(16) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(place is HandoffPlace.Moving or HandoffPlace.Returning
            ? new ProgressRing { IsActive = true, Width = 16, Height = 16 }
            : Ui.Icon("\uE753", 16));
        var text = new StackPanel { Spacing = 2 };
        text.Children.Add(Ui.Text(title, "SeyaliSectionText"));
        text.Children.Add(new TextBlock { Text = handoff.Detail(id), Style = Ui.Style("SeyaliSmallText"), TextWrapping = TextWrapping.Wrap });
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        if (place is HandoffPlace.Failed)
        {
            var discard = new Button { Content = "Discard the cloud's work", Style = Ui.Style("SeyaliGhostButton") };
            discard.Click += async (_, _) => await handoff.DiscardCloudWorkAsync(id);
            var retry = new Button { Content = "Try again", Style = Ui.Style("SeyaliSecondaryButton") };
            retry.Click += async (_, _) => await handoff.BringBackNowAsync(id);
            actions.Children.Add(discard);
            actions.Children.Add(retry);
        }
        else if (place is HandoffPlace.Cloud)
        {
            var bring = new Button { Content = "Bring back now", Style = Ui.Style("SeyaliSecondaryButton") };
            bring.Click += async (_, _) => await handoff.BringBackNowAsync(id);
            actions.Children.Add(bring);
        }
        Grid.SetColumn(actions, 2);
        grid.Children.Add(actions);
        Content = new Border { Style = Ui.Style("SeyaliCard"), Child = grid };
    }
}

/// <summary>After a session came back: what changed while the PC was away, and the files both sides changed (P11).</summary>
public sealed partial class HandoffReturnBanner : UserControl
{
    public static readonly DependencyProperty AppProperty =
        DependencyProperty.Register(nameof(App), typeof(AppViewModel), typeof(HandoffReturnBanner), new PropertyMetadata(null, (d, _) => ((HandoffReturnBanner)d).Attach()));

    public AppViewModel? App
    {
        get => (AppViewModel?)GetValue(AppProperty);
        set => SetValue(AppProperty, value);
    }

    private void Attach()
    {
        if (App is not { } app) return;
        app.Handoff.PropertyChanged += (_, _) => DispatcherQueue.TryEnqueue(Render);
        app.Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(ChatViewModel.SelectedSessionID)) DispatcherQueue.TryEnqueue(Render);
        };
        Render();
    }

    private void Render()
    {
        if (App is not { } app || app.Chat.SelectedSessionID is not { } id || !app.Handoff.Returned.TryGetValue(id, out var outcome))
        {
            Visibility = Visibility.Collapsed;
            Content = null;
            return;
        }
        Visibility = Visibility.Visible;
        var grid = new Grid { Background = Ui.Brush("Muted"), Padding = new Thickness(16, 8, 16, 8), ColumnSpacing = 8 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(Ui.Icon("\uE753"));
        var text = new TextBlock { Text = HandoffWords.Returned(outcome), Style = Ui.Style("SeyaliBodyText"), TextWrapping = TextWrapping.Wrap, MaxLines = 3, IsTextSelectionEnabled = true };
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (outcome.Conflicts.Count > 0)
        {
            var show = new Button { Content = "Show in File Explorer", Style = Ui.Style("SeyaliSecondaryButton") };
            show.Click += (_, _) =>
            {
                if (app.Handoff.ConflictFiles(id).FirstOrDefault() is { } file) app.Environment.Dialogs.ShowInExplorer(file);
            };
            actions.Children.Add(show);
        }
        actions.Children.Add(Ui.IconButton("\uE711", "Dismiss", (_, _) => app.Handoff.DismissReturned(id), 24));
        Grid.SetColumn(actions, 2);
        grid.Children.Add(actions);
        Content = grid;
    }
}
