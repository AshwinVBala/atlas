using System.ComponentModel;
using System.Globalization;
using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.Web.WebView2.Core;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

/// <summary>A page with a title row and a body, on the rounded panel like the chat page.</summary>
public abstract partial class PanelPage : UserControl
{
    protected PanelPage(AppViewModel model)
    {
        Model = model;
        var outer = new Grid { Padding = new Thickness(0, 0, 8, 8) };
        outer.RowDefinitions.Add(new RowDefinition { Height = new GridLength(40) });
        outer.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        Header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Padding = new Thickness(16, 0, 16, 0), VerticalAlignment = VerticalAlignment.Center };
        outer.Children.Add(Header);
        Body = new Border { Background = Ui.Brush("Surface"), BorderBrush = Ui.Brush("Hairline"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(16) };
        Grid.SetRow(Body, 1);
        outer.Children.Add(Body);
        Content = outer;
    }

    protected AppViewModel Model { get; }
    protected StackPanel Header { get; }
    protected Border Body { get; }

    /// <summary>An empty or failed state that says what happened and what to do next (C6).</summary>
    protected static FrameworkElement State(string glyph, string title, string message, string? action = null, Action? run = null)
    {
        var stack = new StackPanel { Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 420 };
        stack.Children.Add(Ui.Icon(glyph, 22));
        stack.Children.Add(new TextBlock { Text = title, Style = Ui.Style("SeyaliSectionText"), HorizontalAlignment = HorizontalAlignment.Center });
        stack.Children.Add(new TextBlock { Text = message, Style = Ui.Style("SeyaliMutedText"), TextAlignment = TextAlignment.Center });
        if (action is not null && run is not null)
        {
            var button = new Button { Content = action, Style = Ui.Style("SeyaliSecondaryButton"), HorizontalAlignment = HorizontalAlignment.Center };
            button.Click += (_, _) => run();
            stack.Children.Add(button);
        }
        return stack;
    }

    /// <summary>A placeholder in the shape of the list it loads, not a "Loading" sentence.</summary>
    protected static FrameworkElement Skeleton(int rows)
    {
        var stack = new StackPanel { Spacing = 8, Padding = new Thickness(16) };
        for (var i = 0; i < rows; i++) stack.Children.Add(new Border { Height = 44, CornerRadius = new CornerRadius(8), Background = Ui.Brush("Muted"), Opacity = 0.6 });
        return stack;
    }

    protected static FrameworkElement Row(string title, string? detail, FrameworkElement? trailing = null)
    {
        var grid = new Grid { MinHeight = 44, Padding = new Thickness(16, 10, 16, 10), ColumnSpacing = 12, BorderBrush = Ui.Brush("Hairline"), BorderThickness = new Thickness(0, 0, 0, 1) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var text = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        text.Children.Add(Ui.Text(title));
        if (!string.IsNullOrEmpty(detail)) text.Children.Add(new TextBlock { Text = detail, Style = Ui.Style("SeyaliSmallText"), MaxLines = 2, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true });
        grid.Children.Add(text);
        if (trailing is not null)
        {
            trailing.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(trailing, 1);
            grid.Children.Add(trailing);
        }
        return grid;
    }
}

/// <summary>
/// The organization's artifacts (C8): a list, and the open one in WebView2. The page runs in a sandboxed frame; its
/// JSON-RPC messages reach <see cref="ArtifactsViewModel.RelayAsync"/>, which asks before tools that change data (P9).
/// </summary>
public sealed partial class ArtifactsView : PanelPage
{
    private readonly WebView2 web = new();
    private readonly StackPanel list = new() { Spacing = 4, Padding = new Thickness(8) };
    private readonly Grid viewer = new();

    public ArtifactsView(AppViewModel model) : base(model)
    {
        Header.Children.Add(new TextBlock { Text = "Artifacts", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, FontSize = 13, VerticalAlignment = VerticalAlignment.Center });
        var split = new Grid();
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(300) });
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        split.Children.Add(new ScrollViewer { Content = list, BorderBrush = Ui.Brush("Hairline"), BorderThickness = new Thickness(0, 0, 1, 0) });
        Grid.SetColumn(viewer, 1);
        split.Children.Add(viewer);
        Body.Child = split;
        model.Artifacts.PropertyChanged += (_, _) => Render();
        web.WebMessageReceived += OnMessage;
        Loaded += async (_, _) =>
        {
            Render();
            await model.Artifacts.RefreshAsync();
        };
    }

    private ArtifactsViewModel Artifacts => Model.Artifacts;

    private async void Render()
    {
        list.Children.Clear();
        if (Artifacts.Loading && Artifacts.Items.Count == 0) list.Children.Add(Skeleton(4));
        else if (Artifacts.Error is { } error) list.Children.Add(State("\uE783", "Artifacts could not be loaded", error, "Try again", () => _ = Artifacts.RefreshAsync()));
        else if (Artifacts.IsEmpty) list.Children.Add(State("\uF0E2", "No artifacts yet", "Ask the agent to build one, such as a tracker or a dashboard. It shows up here for your organization."));
        foreach (var artifact in Artifacts.Items)
        {
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = artifact.Title, FontWeight = Microsoft.UI.Text.FontWeights.Medium, FontSize = 13, TextTrimming = TextTrimming.CharacterEllipsis });
            if (!string.IsNullOrEmpty(artifact.Description)) text.Children.Add(new TextBlock { Text = artifact.Description, Style = Ui.Style("SeyaliSmallText"), MaxLines = 2, TextTrimming = TextTrimming.CharacterEllipsis });
            var button = new Button { Content = text, Style = Ui.Style("SeyaliGhostButton"), Padding = new Thickness(10, 8, 10, 8) };
            if (artifact.Id == Artifacts.SelectedID) button.Background = Ui.Brush("Muted");
            button.Click += async (_, _) => await Artifacts.OpenAsync(artifact);
            list.Children.Add(button);
        }
        viewer.Children.Clear();
        if (Artifacts.Opening) viewer.Children.Add(new ProgressRing { IsActive = true, Width = 20, Height = 20 });
        else if (Artifacts.OpenError is { } failure) viewer.Children.Add(State("\uE783", "This artifact could not be opened", failure));
        else if (Artifacts.OpenedHtml is { } html)
        {
            viewer.Children.Add(web);
            await web.EnsureCoreWebView2Async();
            web.CoreWebView2.Settings.AreDevToolsEnabled = false;
            web.CoreWebView2.Settings.IsStatusBarEnabled = false;
            web.CoreWebView2.NavigateToString(html);
        }
        else viewer.Children.Add(State("\uF0E2", "Open an artifact", "Pick one on the left to use it here."));
    }

    private async void OnMessage(WebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        var context = new JsonObject
        {
            ["theme"] = ActualTheme == ElementTheme.Dark ? "dark" : "light",
            ["displayMode"] = "inline",
            ["locale"] = CultureInfo.CurrentUICulture.Name,
            ["containerDimensions"] = new JsonObject { ["width"] = (int)web.ActualWidth, ["height"] = (int)web.ActualHeight },
        };
        var answer = await Artifacts.RelayAsync(args.TryGetWebMessageAsString(), context, ConfirmAsync);
        sender.CoreWebView2.PostWebMessageAsString(answer);
    }

    private async Task<bool> ConfirmAsync(string tool)
    {
        var title = Artifacts.Selected?.Title ?? "This artifact";
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = $"Allow {title} to change its data?",
            Content = $"{title} wants to run \"{tool.Replace('_', ' ')}\", which can change or delete what it stores for your organization.",
            PrimaryButtonText = "Allow", CloseButtonText = "Don't allow", DefaultButton = ContentDialogButton.Close,
        };
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }
}

/// <summary>Cloud Automations: the list, the open one with its runs and the open run's result, and the form for a new one.</summary>
public sealed partial class AutomationsView : PanelPage
{
    private readonly StackPanel list = new() { Spacing = 2, Padding = new Thickness(8) };
    private readonly ScrollViewer detail = new() { Padding = new Thickness(24) };
    private readonly CancellationTokenSource following = new();

    public AutomationsView(AppViewModel model) : base(model)
    {
        Header.Children.Add(new TextBlock { Text = "Automations", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, FontSize = 13, VerticalAlignment = VerticalAlignment.Center });
        var create = new Button { Content = "Create Automation", Style = Ui.Style("SeyaliSecondaryButton"), MinHeight = 28 };
        create.Click += (_, _) => Automations.Creating = true;
        Header.Children.Add(create);
        var split = new Grid();
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(320) });
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        split.Children.Add(new ScrollViewer { Content = list, BorderBrush = Ui.Brush("Hairline"), BorderThickness = new Thickness(0, 0, 1, 0) });
        Grid.SetColumn(detail, 1);
        split.Children.Add(detail);
        Body.Child = split;
        model.Automations.PropertyChanged += (_, _) => Render();
        Loaded += async (_, _) =>
        {
            Render();
            await model.Automations.RefreshAsync();
            _ = model.Automations.FollowUnfinishedRunsAsync(following.Token);
        };
        Unloaded += (_, _) => following.Cancel();
    }

    private AutomationsViewModel Automations => Model.Automations;

    private void Render()
    {
        list.Children.Clear();
        if (!Automations.CloudEnabled)
            list.Children.Add(State("\uE72E", "Cloud Automations are off", "They stay off until the console's cloud worker checks in. Your administrator can turn it on."));
        else if (Automations.Loading && Automations.Items.Count == 0) list.Children.Add(Skeleton(4));
        else if (Automations.IsEmpty) list.Children.Add(State("\uE823", "No Automations yet", "An Automation runs instructions on a schedule in your organization's cloud.", "Create Automation", () => Automations.Creating = true));
        if (Automations.Error is { } error) list.Children.Add(new TextBlock { Text = error, Foreground = Ui.Brush("DestructiveText"), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(10) });
        foreach (var item in Automations.Items)
        {
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = item.Automation.Name, FontWeight = Microsoft.UI.Text.FontWeights.Medium, FontSize = 13, TextTrimming = TextTrimming.CharacterEllipsis });
            text.Children.Add(new TextBlock { Text = $"{AutomationsViewModel.StateLabel(item.Automation.State)} · {item.Revision.Schedule.Summary}", Style = Ui.Style("SeyaliSmallText"), TextTrimming = TextTrimming.CharacterEllipsis });
            var button = new Button { Content = text, Style = Ui.Style("SeyaliGhostButton"), Padding = new Thickness(10, 8, 10, 8) };
            if (item.Id == Automations.SelectedID && !Automations.Creating) button.Background = Ui.Brush("Muted");
            button.Click += async (_, _) => await Automations.SelectAsync(item.Id);
            list.Children.Add(button);
        }
        detail.Content = Automations.Creating ? new AutomationForm(Model) : Automations.Selected is { } selected ? Detail(selected) : State("\uE823", "Pick an Automation", "Its runs and results show here.");
    }

    private FrameworkElement Detail(AutomationDetail item)
    {
        var stack = new StackPanel { Spacing = 16, MaxWidth = 720, HorizontalAlignment = HorizontalAlignment.Left };
        stack.Children.Add(new TextBlock { Text = item.Automation.Name, Style = Ui.Style("SeyaliTitleText") });
        stack.Children.Add(new TextBlock { Text = $"{AutomationsViewModel.StateLabel(item.Automation.State)} · {item.Revision.Schedule.Summary} · {item.Revision.Model.ModelId}", Style = Ui.Style("SeyaliMutedText") });
        if (item.Automation.NeedsAttentionReason is { } reason) stack.Children.Add(new TextBlock { Text = reason.Message, Foreground = Ui.Brush("Warning"), TextWrapping = TextWrapping.Wrap });
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        Button Action(string text, string style, Func<Task> run)
        {
            var button = new Button { Content = text, Style = Ui.Style(style), IsEnabled = !Automations.Working };
            button.Click += async (_, _) => await run();
            actions.Children.Add(button);
            return button;
        }
        Action("Run now", "SeyaliPrimaryButton", Automations.RunNowAsync);
        var active = item.Automation.State == "active";
        Action(active ? "Pause" : "Turn on", "SeyaliSecondaryButton", () => Automations.SetActiveAsync(!active));
        Action("Archive", "SeyaliDangerButton", Automations.ArchiveAsync);
        stack.Children.Add(actions);
        stack.Children.Add(new TextBlock { Text = "Instructions", Style = Ui.Style("SeyaliSectionText") });
        stack.Children.Add(new TextBlock { Text = item.Revision.Instructions, Style = Ui.Style("SeyaliBodyText"), IsTextSelectionEnabled = true });
        stack.Children.Add(new TextBlock { Text = "Runs", Style = Ui.Style("SeyaliSectionText") });
        if (Automations.Runs.Count == 0) stack.Children.Add(new TextBlock { Text = "No runs yet. Run it now to see a result.", Style = Ui.Style("SeyaliMutedText") });
        foreach (var run in Automations.Runs)
        {
            var when = DateTimeOffset.FromUnixTimeMilliseconds(run.StartedAt ?? run.CreatedAt).ToLocalTime().ToString("g", CultureInfo.CurrentCulture);
            var open = new Button { Content = AutomationsViewModel.StatusLabel(run.Status), Style = Ui.Style("SeyaliSecondaryButton"), MinHeight = 28 };
            open.Click += async (_, _) => await Automations.OpenRunAsync(run.Id);
            stack.Children.Add(Row(when, run.Error?.Message ?? run.ResultSummary, open));
        }
        if (Automations.Receipt is { } receipt)
        {
            stack.Children.Add(new TextBlock { Text = "Result", Style = Ui.Style("SeyaliSectionText") });
            if (receipt.Retention is { Kept: false } retention)
                stack.Children.Add(new TextBlock { Text = retention.AvailableUntilDate is { } until ? $"Your organization does not store results. This one is here until {until.ToLocalTime():t}." : "Your organization does not store results, and this one is gone.", Style = Ui.Style("SeyaliMutedText") });
            foreach (var e in receipt.Events.Where(e => e.Text is not null))
                stack.Children.Add(new MarkdownView { Blocks = Markdown.Blocks(e.Text!), Muted = e.Type != "assistant" });
            if (!receipt.Run.IsFinished)
            {
                var cancel = new Button { Content = "Cancel run", Style = Ui.Style("SeyaliDangerButton") };
                cancel.Click += async (_, _) => await Automations.CancelRunAsync();
                stack.Children.Add(cancel);
            }
        }
        return stack;
    }
}

/// <summary>The form for a new cloud Automation: name, instructions, schedule and time, time zone and model.</summary>
public sealed partial class AutomationForm : UserControl
{
    public AutomationForm(AppViewModel model)
    {
        var draft = new AutomationDraftViewModel(model.ModelOptions, DateTimeOffset.Now);
        var stack = new StackPanel { Spacing = 14, MaxWidth = 640, HorizontalAlignment = HorizontalAlignment.Left };
        stack.Children.Add(new TextBlock { Text = "Create Automation", Style = Ui.Style("SeyaliTitleText") });
        stack.Children.Add(new TextBlock { Text = "Runs in your organization's cloud at the scheduled time.", Style = Ui.Style("SeyaliMutedText") });
        var name = new TextBox { Header = "Name", PlaceholderText = "Morning build check" };
        name.TextChanged += (_, _) => draft.Name = name.Text;
        stack.Children.Add(name);
        var instructions = new TextBox { Header = "Instructions", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 120, PlaceholderText = "Describe the outcome, sources to check, and what a useful result should include." };
        instructions.TextChanged += (_, _) => draft.Instructions = instructions.Text;
        stack.Children.Add(instructions);
        var kind = new ComboBox { Header = "Schedule", ItemsSource = new[] { "Once", "Daily", "Weekly" }, SelectedIndex = 1 };
        kind.SelectionChanged += (_, _) => draft.Kind = (ScheduleKind)kind.SelectedIndex;
        stack.Children.Add(kind);
        var time = new TimePicker { Header = "Time", Time = draft.Time };
        time.TimeChanged += (_, e) => draft.Time = e.NewTime;
        var date = new CalendarDatePicker { Header = "Date", Date = draft.RunAt, Visibility = Visibility.Collapsed };
        date.DateChanged += (_, e) => { if (e.NewDate is { } day) draft.RunAt = day.Date.Add(draft.Time); };
        var timeRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        timeRow.Children.Add(date);
        timeRow.Children.Add(time);
        stack.Children.Add(timeRow);
        var days = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        for (var day = 0; day < 7; day++)
        {
            var index = day;
            var toggle = new ToggleButton { Content = AutomationDraftViewModel.DayNames[day], IsChecked = draft.Days.Contains(day), MinWidth = 40 };
            toggle.Click += (_, _) => draft.ToggleDay(index);
            days.Children.Add(toggle);
        }
        stack.Children.Add(days);
        var zone = new TextBox { Header = "Time zone", Text = draft.TimeZone };
        zone.TextChanged += (_, _) => draft.TimeZone = zone.Text.Trim();
        stack.Children.Add(zone);
        var models = new ComboBox { Header = "Model", ItemsSource = draft.Models.Select(option => option.ShortName).ToList(), SelectedIndex = Math.Max(0, draft.Models.ToList().FindIndex(option => option.Id == draft.ModelID)) };
        models.SelectionChanged += (_, _) => draft.ModelID = models.SelectedIndex >= 0 ? draft.Models[models.SelectedIndex].Id : null;
        stack.Children.Add(models);
        stack.Children.Add(new TextBlock { Text = "Each run starts a new task in the cloud. It cannot answer approval questions, so anything your rules mark for approval is refused there.", Style = Ui.Style("SeyaliSmallText") });
        var problem = new TextBlock { Foreground = Ui.Brush("Warning"), TextWrapping = TextWrapping.Wrap };
        stack.Children.Add(problem);
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var cancel = new Button { Content = "Cancel", Style = Ui.Style("SeyaliSecondaryButton") };
        cancel.Click += (_, _) => model.Automations.Creating = false;
        var create = new Button { Content = "Create Automation", Style = Ui.Style("SeyaliPrimaryButton"), IsEnabled = false };
        create.Click += async (_, _) =>
        {
            if (draft.Draft is { } ready)
            {
                create.IsEnabled = false;
                await model.Automations.CreateAsync(ready);
            }
        };
        buttons.Children.Add(cancel);
        buttons.Children.Add(create);
        stack.Children.Add(buttons);
        draft.PropertyChanged += (_, _) =>
        {
            problem.Text = draft.Problem ?? "";
            create.IsEnabled = draft.CanCreate;
            days.Visibility = draft.ShowsDays ? Visibility.Visible : Visibility.Collapsed;
            date.Visibility = draft.Kind == ScheduleKind.Once ? Visibility.Visible : Visibility.Collapsed;
        };
        days.Visibility = Visibility.Collapsed;
        Content = stack;
    }
}

/// <summary>Settings: its own navigation in place of the sidebar, with Preferences, Account, Usage, iPhone, Cloud and Imported setup (S2 rows).</summary>
public sealed partial class SettingsView : PanelPage
{
    private readonly ScrollViewer page = new() { Padding = new Thickness(24) };

    public SettingsView(AppViewModel model) : base(model)
    {
        var back = Ui.IconButton("\uE72B", "Back to the app", (_, _) => model.Route = AppRoute.Chat);
        Header.Children.Add(back);
        Header.Children.Add(new TextBlock { Text = "Settings", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, FontSize = 13, VerticalAlignment = VerticalAlignment.Center });
        var split = new Grid();
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(220) });
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var nav = new StackPanel { Spacing = 2, Padding = new Thickness(8) };
        foreach (var (target, title, glyph) in Pages)
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            row.Children.Add(Ui.Icon(glyph));
            row.Children.Add(Ui.Text(title));
            var button = new Button { Content = row, Style = Ui.Style("SeyaliGhostButton") };
            if (model.SettingsPage == target) button.Background = Ui.Brush("Muted");
            button.Click += (_, _) => model.ShowSettings(target);
            nav.Children.Add(button);
        }
        split.Children.Add(nav);
        Grid.SetColumn(page, 1);
        split.Children.Add(page);
        Body.Child = split;
        model.Usage.PropertyChanged += (_, _) => Render();
        WatchRemote();
        model.PropertyChanged += (_, e) => { if (e.PropertyName is nameof(AppViewModel.EngineState) or nameof(AppViewModel.Account)) Render(); };
        Loaded += async (_, _) =>
        {
            Render();
            if (model.SettingsPage == SettingsPage.Usage) await model.Usage.RefreshAsync();
        };
    }

    private void Render()
    {
        var stack = new StackPanel { MaxWidth = 720, HorizontalAlignment = HorizontalAlignment.Left, Spacing = 16 };
        switch (Model.SettingsPage)
        {
            case SettingsPage.Preferences:
                stack.Children.Add(new TextBlock { Text = "Preferences", Style = Ui.Style("SeyaliTitleText") });
                var card = new StackPanel();
                FrameworkElement? lockIcon = Model.ConsoleIsManaged ? Ui.Icon("\uE72E") : null;
                if (lockIcon is not null) ToolTipService.SetToolTip(lockIcon, "Your organization set this address");
                card.Children.Add(Row("Console", Model.Console is { } console ? ConsoleAddress.Origin(console.Console) : Model.ConsoleHost, lockIcon));
                var restart = new Button { Content = "Restart", Style = Ui.Style("SeyaliSecondaryButton") };
                restart.Click += (_, _) => Model.Engine.Restart();
                card.Children.Add(Row("Agent", Model.EngineState switch
                {
                    EngineState.Running running => $"Running, version {running.Version}",
                    EngineState.Starting => "Starting",
                    EngineState.Failed failed => failed.Message,
                    _ => "Off",
                }, restart));
                var logs = new Button { Content = "Open log folder", Style = Ui.Style("SeyaliSecondaryButton") };
                logs.Click += (_, _) => Model.Environment.Dialogs.ShowInExplorer(Model.Environment.Paths.LogDirectory);
                card.Children.Add(Row("Logs", "The agent's log, for your administrator if something goes wrong.", logs));
                stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = card });
                break;
            case SettingsPage.Account:
                stack.Children.Add(new TextBlock { Text = "Account", Style = Ui.Style("SeyaliTitleText") });
                var account = new StackPanel();
                account.Children.Add(Row(Model.AccountName, Model.Account?.User.Email));
                account.Children.Add(Row("Organization", Model.OrganizationName));
                var signOut = new Button { Content = "Sign out", Style = Ui.Style("SeyaliDangerButton") };
                signOut.Click += async (_, _) => await Model.SignOutAsync();
                account.Children.Add(Row("Sign out of Seyali Agent", "The agent stops and this PC's key is revoked. Your sessions stay on this PC.", signOut));
                stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = account });
                break;
            case SettingsPage.Usage:
                stack.Children.Add(new TextBlock { Text = "Usage", Style = Ui.Style("SeyaliTitleText") });
                var usage = Model.Usage;
                if (usage.Loading && usage.Usage is null) stack.Children.Add(Skeleton(3));
                else if (usage.Error is { } error) stack.Children.Add(State("\uE783", "Usage could not be loaded", error, "Try again", () => _ = usage.RefreshAsync()));
                else if (usage.Usage is { } summary)
                {
                    var totals = new StackPanel();
                    totals.Children.Add(Row("Last 30 days", $"{usage.Requests} requests, {usage.TotalTokens} tokens", Ui.Text(usage.TotalCost, "SeyaliSectionText")));
                    if (usage.Limits?.Credits is { } credits)
                    {
                        var meter = new ProgressBar { Value = Math.Clamp(credits.Percent, 0, 100), Width = 160 };
                        var used = credits.OrganizationUsed.ToString("N0", CultureInfo.CurrentCulture);
                        var allowance = credits.Allowance.ToString("N0", CultureInfo.CurrentCulture);
                        var mine = credits.UsedByYou.ToString("N2", CultureInfo.CurrentCulture);
                        totals.Children.Add(Row("Organization credits this month", $"{used} of {allowance}. You used {mine}. Resets {ConsoleUsageLimits.CreditsInfo.ResetDay(credits.ResetAt)}.", meter));
                        if (credits.Warning is { } warning) totals.Children.Add(Ui.Text(warning, "SeyaliMutedText"));
                    }
                    foreach (var bucket in usage.Limits?.Buckets ?? [])
                    {
                        var bar = new ProgressBar { Value = bucket.FractionUsed * 100, Width = 160 };
                        totals.Children.Add(Row(bucket.PolicyName, $"{Money.FormatMicroUsd(bucket.UsedMicroUsd)} of {Money.FormatMicroUsd(bucket.AllowanceMicroUsd)}, resets {bucket.ResetAt[..Math.Min(10, bucket.ResetAt.Length)]}", bar));
                    }
                    foreach (var total in summary.TotalsByModel)
                        totals.Children.Add(Row(total.ModelId, $"{total.Tokens.ToString("N0", CultureInfo.CurrentCulture)} tokens", Ui.Text(total.CostMicroUsd is { } cost ? Money.FormatMicroUsd(cost) : "No price", "SeyaliMutedText")));
                    stack.Children.Add(new Border { Style = Ui.Style("SeyaliCard"), Child = totals });
                }
                break;
            case SettingsPage.Phone:
                RenderPhone(stack);
                break;
            case SettingsPage.Cloud:
                RenderCloud(stack);
                break;
            case SettingsPage.ImportedSetup:
                RenderImportedSetup(stack);
                break;
            case SettingsPage.Journal:
                RenderJournal(stack);
                break;
        }
        page.Content = stack;
    }
}
