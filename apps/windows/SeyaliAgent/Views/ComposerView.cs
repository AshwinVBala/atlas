using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SeyaliAgent.Services;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.ViewModels;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Windows.Storage.Streams;
using Windows.System;

namespace SeyaliAgent.Views;

/// <summary>
/// The composer (T5): a rounded card with attached images, the text, the <c>+</c> menu, the model pill and one round
/// send or stop button. Enter sends; Shift+Enter starts a new line. Images come from the <c>+</c> menu, a drop on the
/// card, or Ctrl+V. <c>/</c> typed first opens the commands and skills menu, <c>@</c> the files, folders, agents and
/// references menu (S7): a popup anchored to the card that keeps the keyboard in the text box.
/// </summary>
public sealed partial class ComposerView : UserControl
{
    public static readonly DependencyProperty ChatProperty =
        DependencyProperty.Register(nameof(Chat), typeof(ChatViewModel), typeof(ComposerView), new PropertyMetadata(null, (d, _) => ((ComposerView)d).Attach()));

    private readonly Border card = new() { CornerRadius = new CornerRadius(18), BorderThickness = new Thickness(1), AllowDrop = true };
    private readonly TextBox editor = new()
    {
        PlaceholderText = ComposerSuggestions.Placeholder, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, FontSize = 14,
        BorderThickness = new Thickness(0), Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent), Padding = new Thickness(16, 14, 16, 8),
        MaxHeight = 12 * 20 + 24,
    };
    private readonly StackPanel strip = new() { Orientation = Orientation.Horizontal, Spacing = 8, Padding = new Thickness(16, 12, 6, 0) };
    private readonly StackPanel notes = new() { Spacing = 4, Padding = new Thickness(16, 0, 16, 8) };
    private readonly Button modelPill = new() { Style = Ui.Style("SeyaliGhostButton"), MinHeight = 28, HorizontalAlignment = HorizontalAlignment.Left };
    private readonly Button send = new() { Width = 32, Height = 32, CornerRadius = new CornerRadius(16), Padding = new Thickness(0), BorderThickness = new Thickness(0) };
    private bool syncing;
    private readonly Microsoft.UI.Xaml.Controls.Primitives.Popup menuPopup = new()
    {
        IsLightDismissEnabled = false, ShouldConstrainToRootBounds = true,
        DesiredPlacement = Microsoft.UI.Xaml.Controls.Primitives.PopupPlacementMode.Top,
    };
    private readonly StackPanel menuRows = new() { Spacing = 0, Padding = new Thickness(4) };
    private readonly ScrollViewer menuScroll = new() { MaxHeight = 300, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };

    public ComposerView()
    {
        var grid = new Grid();
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.Children.Add(new ScrollViewer { Content = strip, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled });
        Grid.SetRow(editor, 1);
        grid.Children.Add(editor);
        Grid.SetRow(notes, 2);
        grid.Children.Add(notes);
        var bar = new Grid { Padding = new Thickness(10, 0, 10, 10), ColumnSpacing = 4 };
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var plus = Ui.IconButton("\uE710", "Attach images, or choose the folder the agent works in", (_, _) => { }, 32);
        plus.Flyout = PlusMenu();
        bar.Children.Add(plus);
        modelPill.Flyout = new Flyout { Placement = Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.BottomEdgeAlignedLeft };
        ((Flyout)modelPill.Flyout).Opening += (_, _) => ((Flyout)modelPill.Flyout).Content = ModelPicker();
        Grid.SetColumn(modelPill, 1);
        bar.Children.Add(modelPill);
        send.Click += async (_, _) => { if (Chat is { } chat) await chat.SubmitAsync(); };
        send.KeyboardAccelerators.Add(new KeyboardAccelerator { Key = (VirtualKey)190, Modifiers = VirtualKeyModifiers.Control });
        Grid.SetColumn(send, 2);
        bar.Children.Add(send);
        Grid.SetRow(bar, 3);
        grid.Children.Add(bar);
        card.Child = grid;
        Content = card;

        editor.TextChanged += (_, _) =>
        {
            if (syncing || Chat is not { } chat) return;
            chat.Draft = editor.Text;
            ReportCaret();
        };
        editor.SelectionChanged += (_, _) => ReportCaret();
        editor.PreviewKeyDown += OnKeyDown;
        editor.Paste += OnPaste;
        editor.GotFocus += (_, _) => Paint();
        editor.LostFocus += (_, _) =>
        {
            Paint();
            Chat?.CloseMenu();
        };
        menuScroll.Content = menuRows;
        menuPopup.Child = new Border
        {
            Child = menuScroll, CornerRadius = new CornerRadius(12), BorderThickness = new Thickness(1),
            Background = Ui.Brush("Surface"), BorderBrush = Ui.Brush("Border"),
        };
        menuPopup.PlacementTarget = card;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(menuRows, "Suggestions");
        card.DragOver += OnDragOver;
        card.DragLeave += (_, _) => Paint();
        card.Drop += OnDrop;
        Loaded += (_, _) => editor.Focus(FocusState.Programmatic);
    }

    public ChatViewModel? Chat
    {
        get => (ChatViewModel?)GetValue(ChatProperty);
        set => SetValue(ChatProperty, value);
    }

    public static readonly DependencyProperty AppProperty =
        DependencyProperty.Register(nameof(App), typeof(AppViewModel), typeof(ComposerView), new PropertyMetadata(null));

    public AppViewModel? App
    {
        get => (AppViewModel?)GetValue(AppProperty);
        set => SetValue(AppProperty, value);
    }

    public int MinLines
    {
        get => (int)Math.Round((editor.MinHeight - 24) / 20);
        set => editor.MinHeight = value * 20 + 24;
    }

    private void Attach()
    {
        if (Chat is not { } chat) return;
        chat.PropertyChanged += OnChatChanged;
        chat.Attachments.CollectionChanged += (_, _) => RenderAttachments();
        SyncText();
        RenderAttachments();
        RenderNotes();
        RenderBar();
        Paint();
    }

    private void OnChatChanged(object? sender, PropertyChangedEventArgs e)
    {
        switch (e.PropertyName)
        {
            case nameof(ChatViewModel.Draft): SyncText(); break;
            case nameof(ChatViewModel.PreparingImages): RenderAttachments(); break;
            case nameof(ChatViewModel.AttachmentProblem) or nameof(ChatViewModel.ImageNote): RenderNotes(); break;
            case nameof(ChatViewModel.FocusRequest): editor.Focus(FocusState.Programmatic); break;
            case nameof(ChatViewModel.Menu): RenderMenu(); break;
            case nameof(ChatViewModel.DraftCommand): RenderNotes(); break;
            case nameof(ChatViewModel.CaretRequest):
                editor.Select(Math.Min(Chat!.CaretPosition, editor.Text.Length), 0);
                break;
            case nameof(ChatViewModel.ModelPickerRequest):
                if (modelPill.IsEnabled) modelPill.Flyout?.ShowAt(modelPill);
                break;
        }
        if (e.PropertyName is nameof(ChatViewModel.CanSend) or nameof(ChatViewModel.SendMode) or nameof(ChatViewModel.ModelPillLabel) or nameof(ChatViewModel.SendHelp)) RenderBar();
        // A session the cloud holds shows the cloud card here instead (T5).
        if (e.PropertyName == nameof(ChatViewModel.SelectedHeldInCloud)) Visibility = Chat?.SelectedHeldInCloud == true ? Visibility.Collapsed : Visibility.Visible;
    }

    private void SyncText()
    {
        if (Chat is null || editor.Text == Chat.Draft) return;
        syncing = true;
        editor.Text = Chat.Draft;
        editor.SelectionStart = editor.Text.Length;
        syncing = false;
    }

    private void Paint()
    {
        var focused = editor.FocusState != FocusState.Unfocused;
        card.Background = Ui.Brush("Surface");
        card.BorderBrush = Ui.Brush(focused ? "Border" : "Hairline");
        card.BorderThickness = new Thickness(1);
    }

    private void RenderBar()
    {
        if (Chat is not { } chat) return;
        var stopping = chat.SendMode == SendButtonMode.Stop;
        var enabled = stopping || chat.CanSend;
        send.IsEnabled = enabled;
        send.Background = Ui.Brush(enabled ? "Primary" : "Subtle");
        var glyph = Ui.Icon(stopping ? "\uE71A" : "\uE74A", stopping ? 11 : 14);
        glyph.Foreground = Ui.Brush(enabled ? "PrimaryForeground" : "Faint");
        send.Content = glyph;
        ToolTipService.SetToolTip(send, chat.SendHelp);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(send, stopping ? "Stop" : "Send");
        var label = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        label.Children.Add(new TextBlock { Text = chat.ModelPillLabel, Style = Ui.Style("SeyaliMutedText"), TextTrimming = TextTrimming.CharacterEllipsis, MaxWidth = 220 });
        label.Children.Add(Ui.Icon("\uE70D", 9));
        modelPill.Content = label;
        modelPill.IsEnabled = chat.ModelOptions.Count > 0;
        ToolTipService.SetToolTip(modelPill, chat.ModelOptions.Count == 0 ? "Your organization has not given you a model yet, or the console cannot be reached." : "Choose a model");
    }

    private void RenderNotes()
    {
        notes.Children.Clear();
        if (Chat is not { } chat) return;
        if (chat.AttachmentProblem is { } problem)
        {
            var row = Note(problem, "\uE783", "DestructiveText");
            var dismiss = Ui.IconButton("\uE711", "Dismiss", (_, _) => chat.AttachmentProblem = null, 20);
            row.Children.Add(dismiss);
            notes.Children.Add(row);
        }
        if (chat.ImageNote is { } note) notes.Children.Add(Note(note, "\uED1A", "Warning"));
        if (chat.DraftCommand is { } command) notes.Children.Add(CommandHint(command, chat.Catalog.SourceOfCommand(command.Name)));
        notes.Visibility = notes.Children.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private static StackPanel Note(string text, string glyph, string brush)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        var icon = Ui.Icon(glyph, 12);
        icon.Foreground = Ui.Brush(brush);
        row.Children.Add(icon);
        row.Children.Add(new TextBlock { Text = text, FontSize = 12, Foreground = Ui.Brush(brush), TextWrapping = TextWrapping.Wrap });
        return row;
    }

    private async void RenderAttachments()
    {
        strip.Children.Clear();
        if (Chat is not { } chat) return;
        strip.Visibility = chat.Attachments.Count > 0 || chat.PreparingImages > 0 ? Visibility.Visible : Visibility.Collapsed;
        foreach (var image in chat.Attachments.ToList())
        {
            var tile = new Grid { Width = 62, Height = 62 };
            var frame = new Border { Width = 56, Height = 56, CornerRadius = new CornerRadius(8), BorderBrush = Ui.Brush("Border"), BorderThickness = new Thickness(1), Background = Ui.Brush("Muted"), VerticalAlignment = VerticalAlignment.Bottom, HorizontalAlignment = HorizontalAlignment.Left };
            ToolTipService.SetToolTip(frame, $"{image.Name}, {image.Width} × {image.Height}, {ImageAttachments.ByteLabel(image.Data.Length)}");
            if (await WindowsImageCodec.ThumbnailAsync(image.Data, 160) is { } picture) frame.Child = new Image { Source = picture, Stretch = Stretch.UniformToFill };
            tile.Children.Add(frame);
            var remove = new Button { Width = 18, Height = 18, Padding = new Thickness(0), CornerRadius = new CornerRadius(9), Background = Ui.Brush("Primary"), BorderThickness = new Thickness(0), HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top };
            var x = Ui.Icon("\uE711", 8);
            x.Foreground = Ui.Brush("PrimaryForeground");
            remove.Content = x;
            ToolTipService.SetToolTip(remove, $"Remove {image.Name}");
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(remove, $"Remove {image.Name}");
            remove.Click += (_, _) => chat.RemoveAttachment(image.Id);
            tile.Children.Add(remove);
            strip.Children.Add(tile);
        }
        for (var i = 0; i < chat.PreparingImages; i++)
            strip.Children.Add(new Border { Width = 56, Height = 56, CornerRadius = new CornerRadius(8), Background = Ui.Brush("Muted"), Child = new ProgressRing { Width = 16, Height = 16, IsActive = true } });
    }

    /// <summary>
    /// With a menu open: Up and Down move, Enter or Tab chooses, Esc closes. Otherwise Enter sends. Shift+Enter always
    /// keeps the new line the text box adds. Backspace or Delete next to a token selects all of it first, so it goes as
    /// a whole.
    /// </summary>
    private async void OnKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (Chat is not { } chat) return;
        var shift = Down(VirtualKey.Shift);
        var plain = !shift && !Down(VirtualKey.Control) && !Down(VirtualKey.Menu);
        if (chat.Menu.IsOpen && plain)
        {
            switch (e.Key)
            {
                case VirtualKey.Down:
                    chat.MoveMenuHighlight(1);
                    e.Handled = true;
                    return;
                case VirtualKey.Up:
                    chat.MoveMenuHighlight(-1);
                    e.Handled = true;
                    return;
                case VirtualKey.Enter or VirtualKey.Tab:
                    chat.AcceptMenuSelection();
                    e.Handled = true;
                    return;
                case VirtualKey.Escape:
                    chat.CloseMenu();
                    e.Handled = true;
                    return;
            }
        }
        if (e.Key is VirtualKey.Back or VirtualKey.Delete && !Down(VirtualKey.Control))
        {
            if (chat.ComposerDeletionRange(editor.SelectionStart, editor.SelectionLength, e.Key == VirtualKey.Delete) is { } range)
                editor.Select(range.Start, range.Length);
            return;
        }
        if (e.Key != VirtualKey.Enter || shift) return;
        e.Handled = true;
        if (chat.CanSend) await chat.SubmitAsync();
    }

    private static bool Down(VirtualKey key) =>
        Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(key).HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);

    /// <summary>Tells the view model where the caret is, with the box's own text so a caret reported before the text reached the view model is ignored.</summary>
    private void ReportCaret()
    {
        if (syncing || Chat is not { } chat || editor.FocusState == FocusState.Unfocused) return;
        chat.ComposerCaretMoved(editor.SelectionStart + editor.SelectionLength, editor.Text);
    }

    /// <summary>The <c>/</c> or <c>@</c> menu: a row per command, skill, file, folder, agent or reference, with what it is and where it came from. Rows never take focus, so typing goes on filtering.</summary>
    private void RenderMenu()
    {
        if (Chat is not { } chat || !chat.Menu.IsOpen)
        {
            menuPopup.IsOpen = false;
            menuRows.Children.Clear();
            return;
        }
        var menu = chat.Menu;
        menuRows.Children.Clear();
        if (menu.EmptyText is { } empty)
        {
            var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Padding = new Thickness(8, 10, 8, 10) };
            if (menu.Searching) line.Children.Add(new ProgressRing { Width = 14, Height = 14, IsActive = true });
            line.Children.Add(new TextBlock { Text = empty, Style = Ui.Style("SeyaliMutedText") });
            menuRows.Children.Add(line);
        }
        for (var index = 0; index < menu.Items.Count; index++) menuRows.Children.Add(MenuRow(chat, menu.Items[index], index == menu.Highlighted));
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(menuRows, menu.Trigger == ComposerTrigger.Command ? "Commands" : "Files, folders and agents");
        menuPopup.XamlRoot = XamlRoot;
        ((Border)menuPopup.Child).Width = card.ActualWidth;
        menuPopup.IsOpen = true;
        if (menu.Highlighted < menuRows.Children.Count && menuRows.Children[menu.Highlighted] is FrameworkElement highlighted)
            highlighted.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
    }

    private static Button MenuRow(ChatViewModel chat, ComposerSuggestion item, bool highlighted)
    {
        var row = new Grid { ColumnSpacing = 8, Height = 32 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(16) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var icon = Ui.Icon(item.Kind switch
        {
            ComposerSuggestionKind.Command => "\uE76C",
            ComposerSuggestionKind.Skill => "\uE82D",
            ComposerSuggestionKind.Action => "\uE751",
            ComposerSuggestionKind.Agent => "\uE77B",
            ComposerSuggestionKind.Reference => "\uE8F1",
            ComposerSuggestionKind.Folder => "\uE8B7",
            _ => "\uE8A5",
        }, 12);
        icon.Foreground = Ui.Brush("MutedForeground");
        row.Children.Add(icon);
        var path = item.Kind is ComposerSuggestionKind.File or ComposerSuggestionKind.Folder;
        var title = new TextBlock { Text = item.Title, Style = Ui.Style(path ? "SeyaliMonoText" : "SeyaliBodyText"), FontWeight = path ? Microsoft.UI.Text.FontWeights.Normal : Microsoft.UI.Text.FontWeights.Medium, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis, MaxWidth = 320 };
        Grid.SetColumn(title, 1);
        row.Children.Add(title);
        if (item.Detail is { } detail)
        {
            var text = new TextBlock { Text = detail, FontSize = 12, Foreground = Ui.Brush("MutedForeground"), VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
            Grid.SetColumn(text, 2);
            row.Children.Add(text);
        }
        if (item.Source is { } source)
        {
            var text = new TextBlock { Text = source, FontSize = 11, Foreground = Ui.Brush("Faint"), VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(text, 3);
            row.Children.Add(text);
        }
        var button = new Button
        {
            Content = row, Style = Ui.Style("SeyaliGhostButton"), HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            IsTabStop = false, AllowFocusOnInteraction = false, Padding = new Thickness(8, 0, 8, 0),
            Background = highlighted ? Ui.Brush("Muted") : new SolidColorBrush(Microsoft.UI.Colors.Transparent),
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, item.AccessibilityLabel);
        button.PointerEntered += (_, _) => { if (!highlighted) chat.HighlightMenuRow(item.Id); };
        button.Click += (_, _) => chat.Choose(item);
        return button;
    }

    /// <summary>Under the text while it starts with a command: the command and what it does, so the person knows what to add before Enter runs it.</summary>
    private static StackPanel CommandHint(EngineCommandInfo command, string? source)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        row.Children.Add(new TextBlock { Text = "/" + command.Name, Style = Ui.Style("SeyaliMonoText"), FontSize = 12 });
        if (command.Description is { } description) row.Children.Add(new TextBlock { Text = description, FontSize = 12, Foreground = Ui.Brush("MutedForeground"), TextTrimming = TextTrimming.CharacterEllipsis });
        if (source is not null) row.Children.Add(new TextBlock { Text = source, FontSize = 12, Foreground = Ui.Brush("Faint") });
        row.Children.Add(new TextBlock { Text = "Enter", FontSize = 11, Foreground = Ui.Brush("Faint") });
        return row;
    }

    /// <summary>Ctrl+V attaches copied image files, or a copied picture when the text beside it is only a name or link.</summary>
    private async void OnPaste(object sender, TextControlPasteEventArgs e)
    {
        if (Chat is not { } chat) return;
        var view = Clipboard.GetContent();
        if (view.Contains(StandardDataFormats.StorageItems))
        {
            e.Handled = true;
            var files = ImageFiles(await view.GetStorageItemsAsync());
            if (files.Count > 0) chat.AttachFiles(files);
            return;
        }
        var hasImage = view.Contains(StandardDataFormats.Bitmap);
        var text = view.Contains(StandardDataFormats.Text) ? await view.GetTextAsync() : null;
        if (!ImageAttachments.PastesAsImage(hasImage, text)) return;
        e.Handled = true;
        chat.AttachData(await BytesOf(await view.GetBitmapAsync()), "Pasted image.png");
    }

    private void OnDragOver(object sender, DragEventArgs e)
    {
        if (e.DataView.Contains(StandardDataFormats.StorageItems) || e.DataView.Contains(StandardDataFormats.Bitmap))
        {
            e.AcceptedOperation = DataPackageOperation.Copy;
            e.DragUIOverride.Caption = "Attach";
            card.BorderBrush = Ui.Brush("Ring");
            card.BorderThickness = new Thickness(2);
        }
    }

    private async void OnDrop(object sender, DragEventArgs e)
    {
        Paint();
        if (Chat is not { } chat) return;
        if (e.DataView.Contains(StandardDataFormats.StorageItems))
        {
            var files = ImageFiles(await e.DataView.GetStorageItemsAsync());
            if (files.Count > 0) chat.AttachFiles(files);
            else chat.AttachmentProblem = "Only PNG, JPEG, GIF, WebP and HEIC images can be attached.";
        }
        else if (e.DataView.Contains(StandardDataFormats.Bitmap))
        {
            chat.AttachData(await BytesOf(await e.DataView.GetBitmapAsync()), "Dropped image.png");
        }
    }

    private static List<string> ImageFiles(IReadOnlyList<IStorageItem> items) =>
        items.OfType<StorageFile>().Select(file => file.Path).Where(path => ImageAttachments.MimeForExtension(Path.GetExtension(path)) is not null).ToList();

    private static async Task<byte[]> BytesOf(RandomAccessStreamReference reference)
    {
        using var stream = await reference.OpenReadAsync();
        var bytes = new byte[stream.Size];
        using var reader = new DataReader(stream);
        await reader.LoadAsync((uint)stream.Size);
        reader.ReadBytes(bytes);
        return bytes;
    }

    /// <summary>The <c>+</c> button: images to attach, and the folder the agent works in.</summary>
    private MenuFlyout PlusMenu()
    {
        var menu = new MenuFlyout { Placement = Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.TopEdgeAlignedLeft };
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            if (Chat is not { } chat) return;
            var attach = new MenuFlyoutItem { Text = "Attach images..." };
            attach.Click += async (_, _) => await chat.ChooseImagesAsync();
            menu.Items.Add(attach);
            menu.Items.Add(new MenuFlyoutSeparator());
            var add = new MenuFlyoutItem { Text = "Add folder..." };
            add.Click += async (_, _) => await chat.AddWorkspaceAsync();
            menu.Items.Add(add);
            var others = chat.Workspaces.Where(path => path != chat.Folder && !chat.IsMissing(path)).ToList();
            if (others.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
            foreach (var path in others)
            {
                var item = new MenuFlyoutItem { Text = path };
                item.Click += async (_, _) => await chat.ActivateAsync(path);
                menu.Items.Add(item);
            }
        };
        return menu;
    }

    /// <summary>The model picker: a search field and the models grouped by who makes them, with a check on the selected one and an eye on models that see images.</summary>
    private FrameworkElement ModelPicker()
    {
        var search = new TextBox { PlaceholderText = "Search models...", BorderThickness = new Thickness(0), Margin = new Thickness(4) };
        var list = new StackPanel { Spacing = 2, Padding = new Thickness(6) };
        void Fill()
        {
            list.Children.Clear();
            if (Chat is not { } chat) return;
            var groups = chat.ModelGroups(search.Text, App?.OrganizationName);
            if (groups.Count == 0) list.Children.Add(new TextBlock { Text = $"No models match \"{search.Text}\".", Style = Ui.Style("SeyaliMutedText"), Margin = new Thickness(10) });
            foreach (var group in groups)
            {
                list.Children.Add(new TextBlock { Text = group.Title, Style = Ui.Style("SeyaliSmallText"), FontWeight = Microsoft.UI.Text.FontWeights.Medium, Margin = new Thickness(10, 8, 10, 4) });
                foreach (var option in group.Options) list.Children.Add(ModelRow(option, ModelOption.Badge(group.Title), option.Id == chat.SelectedModelID));
            }
        }
        search.TextChanged += (_, _) => Fill();
        search.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter && Chat?.ModelGroups(search.Text, App?.OrganizationName).FirstOrDefault()?.Options.FirstOrDefault() is { } first) Choose(first.Id);
        };
        Fill();
        var stack = new StackPanel { Width = 320 };
        stack.Children.Add(search);
        stack.Children.Add(new Border { Height = 1, Background = Ui.Brush("Hairline") });
        stack.Children.Add(new ScrollViewer { Content = list, MaxHeight = 380 });
        search.Loaded += (_, _) => search.Focus(FocusState.Programmatic);
        return stack;
    }

    private Button ModelRow(ModelOption option, string badge, bool selected)
    {
        var row = new Grid { ColumnSpacing = 10, Height = option.Retention is null ? 32 : 42 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(20) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(new Border { Width = 20, Height = 18, CornerRadius = new CornerRadius(4), Background = Ui.Brush("Muted"), Child = new TextBlock { Text = badge, FontSize = 8, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Foreground = Ui.Brush("MutedForeground") } });
        var name = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        name.Children.Add(new TextBlock { Text = option.ShortName, FontSize = 13, Foreground = Ui.Brush("Foreground"), TextTrimming = TextTrimming.CharacterEllipsis });
        if (option.IsDefault) name.Children.Add(new TextBlock { Text = "Default", FontSize = 11, Foreground = Ui.Brush("Faint"), VerticalAlignment = VerticalAlignment.Center });
        var label = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        label.Children.Add(name);
        if (option.Retention is { } retention)
            label.Children.Add(new TextBlock { Text = retention.Label, FontSize = 11, Foreground = Ui.Brush("MutedForeground"), TextTrimming = TextTrimming.CharacterEllipsis });
        Grid.SetColumn(label, 1);
        row.Children.Add(label);
        var trailing = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (option.AcceptsImages)
        {
            var eye = Ui.Icon("\uE7B3", 12);
            ToolTipService.SetToolTip(eye, "Can see images");
            trailing.Children.Add(eye);
        }
        if (selected) trailing.Children.Add(Ui.Icon("\uE73E", 12));
        Grid.SetColumn(trailing, 2);
        row.Children.Add(trailing);
        var button = new Button { Content = row, Style = Ui.Style("SeyaliGhostButton"), HorizontalContentAlignment = HorizontalAlignment.Stretch };
        ToolTipService.SetToolTip(button, option.EngineRef.Id);
        if (option.Retention is { } kept) Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, $"{option.ShortName}, {kept.Label}");
        button.Click += (_, _) => Choose(option.Id);
        return button;
    }

    private void Choose(string id)
    {
        Chat?.ChooseModel(id);
        modelPill.Flyout?.Hide();
        editor.Focus(FocusState.Programmatic);
    }
}
