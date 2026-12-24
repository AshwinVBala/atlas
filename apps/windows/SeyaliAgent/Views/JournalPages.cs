using System.ComponentModel;
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using SeyaliCore.Engine;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

/// <summary>
/// The Journal page of a workspace: what the agent decided, dropped, assumed, asked and checked, by day. Search and the
/// type filter on top; each entry opens its session and can be edited in place. Ported from the Mac app's <c>JournalView</c>.
/// </summary>
public sealed partial class JournalView : PanelPage
{
    private readonly StackPanel filters = new() { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
    private readonly StackPanel days = new() { Spacing = 24, Padding = new Thickness(24, 8, 24, 32), MaxWidth = 760 };
    private readonly TextBox search = new() { PlaceholderText = "Search the journal", Width = 260 };

    public JournalView(AppViewModel model) : base(model)
    {
        Header.Children.Add(new TextBlock { Text = "Journal", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, FontSize = 13, VerticalAlignment = VerticalAlignment.Center });
        if (model.Journal.Folder is { } folder) Header.Children.Add(new TextBlock { Text = WorkspacePath.DisplayName(folder), Style = Ui.Style("SeyaliMutedText"), VerticalAlignment = VerticalAlignment.Center });
        Header.Children.Add(Ui.IconButton("\uE713", "Journal settings", (_, _) => model.ShowSettings(SettingsPage.Journal)));
        Header.Children.Add(Ui.IconButton("\uE72C", "Refresh", async (_, _) => await model.Journal.LoadAsync(model.Journal.Folder)));
        var grid = new Grid();
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        var bar = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Padding = new Thickness(24, 12, 24, 12) };
        search.TextChanged += (_, _) => model.Journal.Search = search.Text;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(search, "Search the journal");
        bar.Children.Add(search);
        bar.Children.Add(filters);
        grid.Children.Add(bar);
        var scroll = new ScrollViewer { Content = days };
        Grid.SetRow(scroll, 1);
        grid.Children.Add(scroll);
        Body.Child = grid;
        void Redraw(object? sender, PropertyChangedEventArgs e) => DispatcherQueue.TryEnqueue(Render);
        model.Journal.PropertyChanged += Redraw;
        Unloaded += (_, _) => model.Journal.PropertyChanged -= Redraw;
        Loaded += (_, _) => Render();
    }

    private JournalViewModel Journal => Model.Journal;

    private void Render()
    {
        filters.Children.Clear();
        foreach (var type in AgentJournalText.AllTypes)
        {
            var on = Journal.Types.Contains(type);
            var chip = new ToggleButton { Content = type.FilterLabel(), IsChecked = on, Style = Ui.Style("SeyaliGhostButton"), Padding = new Thickness(10, 2, 10, 2) };
            chip.Click += (_, _) => Journal.ToggleType(type);
            filters.Children.Add(chip);
        }
        days.Children.Clear();
        if (Journal.Problem is { } problem) days.Children.Add(Ui.Text(problem, "SeyaliMutedText"));
        if (Journal.Settings is { Enabled: false } settings)
        {
            days.Children.Add(settings.Blocked
                ? State("\uE72E", "Turned off by your organization", "Ask your administrator to allow the journal.")
                : State("\uE82D", "The journal is off for this folder", "The agent keeps no journal here, and new sessions start without one.", "Turn on the journal",
                    () => _ = Journal.SetEnabledAsync(true)));
            return;
        }
        if (Journal.Loading && Journal.Entries.Count == 0)
        {
            days.Children.Add(Skeleton(4));
            return;
        }
        var shown = Journal.Days;
        if (shown.Count == 0)
        {
            days.Children.Add(Journal.Entries.Count == 0
                ? State("\uE82D", "No entries yet", "The agent writes here as it works: decisions and why, dead ends, assumptions, questions for you and the checks it ran.")
                : State("\uE721", "No entries match", "Change the search or the filter."));
            return;
        }
        foreach (var day in shown)
        {
            var section = new StackPanel { Spacing = 8 };
            section.Children.Add(Ui.Text(day.Date.ToString("D", CultureInfo.CurrentCulture), "SeyaliSmallText"));
            var card = new StackPanel();
            foreach (var entry in day.Entries) card.Children.Add(EntryRow(entry));
            section.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = card });
            days.Children.Add(section);
        }
    }

    private FrameworkElement EntryRow(AgentJournalEntry entry)
    {
        var row = new StackPanel { Spacing = 6, Padding = new Thickness(16, 12, 16, 12), BorderBrush = Ui.Brush("Hairline"), BorderThickness = new Thickness(0, 0, 0, 1) };
        var heading = new Grid { ColumnSpacing = 8 };
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var label = entry.Type == AgentJournalType.Question && entry.Resolved == true ? "Answered" : entry.Type.Label();
        heading.Children.Add(new Border
        {
            Background = Ui.Brush("Muted"), CornerRadius = new CornerRadius(8), Padding = new Thickness(6, 1, 6, 1), VerticalAlignment = VerticalAlignment.Center,
            Child = new TextBlock { Text = label, Style = Ui.Style("SeyaliSmallText"), Foreground = entry.IsOpenQuestion ? Ui.Brush("Warning") : Ui.Brush("MutedForeground") },
        });
        var editing = Journal.Editing == entry.Id;
        var title = new TextBox { Text = entry.Title, Visibility = editing ? Visibility.Visible : Visibility.Collapsed };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(title, "Title");
        FrameworkElement titleView = editing ? title : new TextBlock { Text = entry.Title, Style = Ui.Style("SeyaliBodyText"), FontWeight = Microsoft.UI.Text.FontWeights.Medium, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        Grid.SetColumn(titleView, 1);
        heading.Children.Add(titleView);
        if (entry.Date is { } date)
        {
            var time = Ui.Text(date.ToLocalTime().ToString("t", CultureInfo.CurrentCulture), "SeyaliSmallText");
            Grid.SetColumn(time, 2);
            heading.Children.Add(time);
        }
        row.Children.Add(heading);
        if (entry.Proof is { } proof)
        {
            var outcome = proof.Exit is { } exit ? exit == 0 ? "passed" : $"failed with exit {exit}" : "no exit code";
            row.Children.Add(new TextBlock { Text = $"Ran {proof.Command}, {outcome}", Style = Ui.Style("SeyaliSmallText"), Foreground = proof.Passed ? Ui.Brush("SuccessText") : Ui.Brush("DestructiveText"), TextWrapping = TextWrapping.Wrap });
            if (proof.Excerpt.Length > 0) row.Children.Add(new TextBlock { Text = proof.Excerpt, FontFamily = Ui.Mono, FontSize = 12, Style = Ui.Style("SeyaliMutedText"), MaxLines = 3, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        }
        if (editing)
        {
            var body = new TextBox { Text = entry.Body, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 60 };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(body, "Entry");
            row.Children.Add(body);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
            var cancel = new Button { Content = "Cancel", Style = Ui.Style("SeyaliSecondaryButton") };
            cancel.Click += (_, _) => Journal.Editing = null;
            var save = new Button { Content = "Save entry", Style = Ui.Style("SeyaliPrimaryButton") };
            save.Click += async (_, _) => await Journal.SaveAsync(entry, title.Text, body.Text);
            actions.Children.Add(cancel);
            actions.Children.Add(save);
            row.Children.Add(actions);
            return row;
        }
        if (entry.Body.Length > 0) row.Children.Add(new TextBlock { Text = entry.Body, Style = Ui.Style("SeyaliMutedText"), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        if (entry.Refs.Count > 0) row.Children.Add(new TextBlock { Text = string.Join(", ", entry.Refs), FontFamily = Ui.Mono, FontSize = 12, Style = Ui.Style("SeyaliMutedText"), TextTrimming = TextTrimming.CharacterEllipsis });
        var links = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        if (entry.Session is { } session && Journal.Folder is { } folder)
        {
            var name = Model.Chat.SessionsIn(folder).FirstOrDefault(item => item.Id == session)?.DisplayTitle ?? "session";
            links.Children.Add(Link($"Open {name}", async () => await Model.OpenSessionAsync(session, folder)));
        }
        if (entry.Type == AgentJournalType.Question)
            links.Children.Add(Link(entry.Resolved == true ? "Mark open" : "Mark answered", async () => await Journal.SetAnsweredAsync(entry, entry.Resolved != true)));
        links.Children.Add(Link("Edit", () =>
        {
            Journal.Editing = entry.Id;
            return Task.CompletedTask;
        }));
        row.Children.Add(links);
        return row;
    }

    private static HyperlinkButton Link(string text, Func<Task> run)
    {
        var link = new HyperlinkButton { Content = text, Padding = new Thickness(0) };
        link.Click += async (_, _) => await run();
        return link;
    }
}

/// <summary>At the top of a session the agent worked on while the person was away: what it did, decided and needs, from its journal.</summary>
public sealed partial class JournalCatchUpCard : UserControl
{
    public static readonly DependencyProperty AppProperty =
        DependencyProperty.Register(nameof(App), typeof(AppViewModel), typeof(JournalCatchUpCard), new PropertyMetadata(null, (d, _) => ((JournalCatchUpCard)d).Attach()));

    public AppViewModel? App
    {
        get => (AppViewModel?)GetValue(AppProperty);
        set => SetValue(AppProperty, value);
    }

    private void Attach()
    {
        if (App is not { } app) return;
        app.Journal.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(JournalViewModel.CatchUp)) DispatcherQueue.TryEnqueue(Render);
        };
        app.Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(ChatViewModel.SelectedSessionID)) DispatcherQueue.TryEnqueue(Render);
        };
        Render();
    }

    private void Render()
    {
        if (App is not { } app || app.Journal.CatchUp is not { } shown || shown.Session != app.Chat.SelectedSessionID)
        {
            Visibility = Visibility.Collapsed;
            Content = null;
            return;
        }
        var card = shown.Card;
        Visibility = Visibility.Visible;
        var stack = new StackPanel { Spacing = 10 };
        var heading = new Grid { ColumnSpacing = 8 };
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        heading.Children.Add(new TextBlock { Text = "While you were away", Style = Ui.Style("SeyaliBodyText"), FontWeight = Microsoft.UI.Text.FontWeights.SemiBold });
        var headline = Ui.Text(card.Headline, "SeyaliSmallText");
        Grid.SetColumn(headline, 1);
        headline.VerticalAlignment = VerticalAlignment.Center;
        heading.Children.Add(headline);
        var close = Ui.IconButton("\uE711", "Close", (_, _) => app.Journal.DismissCatchUp(), 24);
        Grid.SetColumn(close, 2);
        heading.Children.Add(close);
        stack.Children.Add(heading);
        Section(stack, "Needs you", card.Needs, "\uE9CE");
        Section(stack, "Decided", card.Decided, "\uE8AB");
        Section(stack, "Did", card.Did, "\uE73E");
        if (app.Chat.Folder is { } folder)
        {
            var open = new HyperlinkButton { Content = "Open the journal", Padding = new Thickness(0) };
            open.Click += async (_, _) => await app.ShowJournalAsync(folder);
            stack.Children.Add(open);
        }
        Content = new Border { Style = Ui.Style("SeyaliCard"), Padding = new Thickness(16), Margin = new Thickness(24, 12, 24, 0), MaxWidth = 760, Child = stack };
    }

    private static void Section(StackPanel stack, string title, IReadOnlyList<AgentJournalCatchUp.Line> lines, string glyph)
    {
        if (lines.Count == 0) return;
        var section = new StackPanel { Spacing = 4 };
        section.Children.Add(Ui.Text(title, "SeyaliSmallText"));
        foreach (var line in lines)
        {
            var row = new Grid { ColumnSpacing = 6 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var icon = Ui.Icon(line.Passed == false ? "\uE711" : glyph, 12);
            if (line.Passed == false) icon.Foreground = Ui.Brush("DestructiveText");
            row.Children.Add(icon);
            var text = new StackPanel { Spacing = 1 };
            text.Children.Add(new TextBlock { Text = line.Text.Replace("`", "", StringComparison.Ordinal), Style = Ui.Style("SeyaliBodyText"), TextWrapping = TextWrapping.Wrap });
            if (line.Detail is { } detail) text.Children.Add(new TextBlock { Text = detail, Style = Ui.Style("SeyaliSmallText"), TextWrapping = TextWrapping.Wrap });
            Grid.SetColumn(text, 1);
            row.Children.Add(text);
            section.Children.Add(row);
        }
        stack.Children.Add(section);
    }
}

public sealed partial class SettingsView
{
    /// <summary>Settings, Journal: whether the agent keeps a journal in the open folder, and whether it goes into git (S2, P4).</summary>
    private void RenderJournal(StackPanel stack)
    {
        var journal = Model.Journal;
        stack.Children.Add(new TextBlock { Text = "Journal", Style = Ui.Style("SeyaliTitleText") });
        if (Model.Chat.Folder is not { } folder)
        {
            stack.Children.Add(State("\uE8B7", "No folder is open", "Open a folder to set its journal.", "Open a folder", () => _ = Model.Chat.AddWorkspaceAsync()));
            return;
        }
        if (journal.Problem is { } problem) stack.Children.Add(Ui.Text(problem, "SeyaliMutedText"));
        if (journal.Settings is not { } settings || journal.Folder != folder)
        {
            stack.Children.Add(Skeleton(2));
            return;
        }
        var card = new StackPanel();
        var keep = new ToggleSwitch { IsOn = settings.Enabled, IsEnabled = !settings.Blocked && !journal.ChangingSettings, OnContent = "", OffContent = "", MinWidth = 0 };
        keep.Toggled += async (_, _) =>
        {
            if (keep.IsOn != settings.Enabled) await journal.SetEnabledAsync(keep.IsOn);
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(keep, "Keep a journal");
        card.Children.Add(Row("Keep a journal", settings.Blocked ? "Off" : settings.Enabled ? "On for this folder" : "Off for this folder", keep));
        var git = new ToggleSwitch { IsOn = settings.Git, IsEnabled = !journal.ChangingSettings, OnContent = "", OffContent = "", MinWidth = 0 };
        git.Toggled += async (_, _) =>
        {
            if (git.IsOn != settings.Git) await journal.SetIncludedInGitAsync(git.IsOn);
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(git, "Include in git");
        card.Children.Add(Row("Include in git", settings.Git ? "Committed with the project" : "Kept out of git in .git/info/exclude", git));
        if (settings.Blocked)
        {
            var lockIcon = Ui.Icon("\uE72E");
            card.Children.Add(Row("Set by your organization", "Your organization turned the journal off.", lockIcon));
        }
        var open = new Button { Content = "Open journal", Style = Ui.Style("SeyaliSecondaryButton") };
        open.Click += async (_, _) => await Model.ShowJournalAsync(folder);
        card.Children.Add(Row("Entries", folder + "\\.seyali\\journal", open));
        stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = card });
    }
}
