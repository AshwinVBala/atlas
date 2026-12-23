using System.Collections.Specialized;
using System.ComponentModel;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SeyaliAgent.Services;
using SeyaliCore.Engine;
using SeyaliCore.ViewModels;
using Windows.System;

namespace SeyaliAgent.Views;

/// <summary>Brushes and styles from Themes/Theme.xaml, for controls built in code.</summary>
internal static class Ui
{
    public static Brush Brush(string name) => (Brush)Application.Current.Resources[$"Seyali{name}Brush"];
    public static Style Style(string name) => (Style)Application.Current.Resources[name];
    public static FontFamily Mono => (FontFamily)Application.Current.Resources["SeyaliMonoFont"];

    public static TextBlock Text(string text, string style = "SeyaliBodyText") => new() { Text = text, Style = Style(style) };

    public static FontIcon Icon(string glyph, double size = 14) => new() { Glyph = glyph, FontSize = size, Style = Style("SeyaliIcon") };

    public static Button IconButton(string glyph, string help, RoutedEventHandler click, double size = 28)
    {
        var button = new Button { Content = Icon(glyph, 12), Style = Style("SeyaliIconButton"), Width = size, Height = size };
        ToolTipService.SetToolTip(button, help);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, help);
        button.Click += click;
        return button;
    }
}

/// <summary>Picks the conversation row template by the turn's kind.</summary>
public sealed partial class TurnTemplateSelector : DataTemplateSelector
{
    public DataTemplate? User { get; set; }
    public DataTemplate? Notice { get; set; }
    public DataTemplate? Agent { get; set; }

    protected override DataTemplate? SelectTemplateCore(object item) => item is TurnViewModel turn
        ? turn.Kind switch { ChatTurnKind.User => User, ChatTurnKind.Notice => Notice, _ => Agent }
        : null;

    protected override DataTemplate? SelectTemplateCore(object item, DependencyObject container) => SelectTemplateCore(item);
}

/// <summary>A notice across the top of the panel with one action and a close button. Hidden while its text is empty.</summary>
public sealed partial class NoticeBar : UserControl
{
    public static readonly DependencyProperty TextProperty =
        DependencyProperty.Register(nameof(Text), typeof(string), typeof(NoticeBar), new PropertyMetadata(null, (d, _) => ((NoticeBar)d).Render()));

    private readonly TextBlock label = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, MaxLines = 3, VerticalAlignment = VerticalAlignment.Center };
    private readonly StackPanel actions = new() { Orientation = Orientation.Horizontal, Spacing = 8 };

    public NoticeBar()
    {
        var grid = new Grid { Background = Ui.Brush("Muted"), Padding = new Thickness(16, 8, 16, 8), ColumnSpacing = 8 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var icon = Ui.Icon("\uE7BA");
        icon.Foreground = Ui.Brush("Warning");
        grid.Children.Add(icon);
        label.Style = Ui.Style("SeyaliBodyText");
        Grid.SetColumn(label, 1);
        grid.Children.Add(label);
        Grid.SetColumn(actions, 2);
        grid.Children.Add(actions);
        Content = grid;
        Loaded += (_, _) => Render();
    }

    public string? Text
    {
        get => (string?)GetValue(TextProperty);
        set => SetValue(TextProperty, value);
    }

    public string? ActionTitle { get; set; }
    public event Action? Action;
    public bool CanDismiss { get; set; }
    public event Action? Dismissed;

    private void Render()
    {
        Visibility = string.IsNullOrEmpty(Text) ? Visibility.Collapsed : Visibility.Visible;
        label.Text = Text ?? "";
        actions.Children.Clear();
        if (ActionTitle is { } title)
        {
            var button = new Button { Content = title, Style = Ui.Style("SeyaliSecondaryButton"), MinHeight = 28 };
            button.Click += (_, _) => Action?.Invoke();
            actions.Children.Add(button);
        }
        if (CanDismiss) actions.Children.Add(Ui.IconButton("\uE711", "Dismiss", (_, _) => Dismissed?.Invoke(), 24));
    }
}

/// <summary>
/// A tool call as one sentence ("Ran echo hello", "Read plan.md") with the raw input and output behind a quiet code
/// button (P3); a thought behind a disclosure; or text the agent wrote between steps. A failed step keeps the same ink (T2).
/// </summary>
public sealed partial class StepView : UserControl
{
    public static readonly DependencyProperty StepProperty =
        DependencyProperty.Register(nameof(Step), typeof(StepViewModel), typeof(StepView), new PropertyMetadata(null, (d, _) => ((StepView)d).Render()));

    public StepViewModel? Step
    {
        get => (StepViewModel?)GetValue(StepProperty);
        set => SetValue(StepProperty, value);
    }

    private void Render()
    {
        if (Step is not { } step)
        {
            Content = null;
            return;
        }
        var panel = new StackPanel { Spacing = 6 };
        if (step.IsNote)
        {
            panel.Children.Add(new MarkdownView { Blocks = Markdown.Blocks(step.Text), Muted = true, Margin = new Thickness(26, 2, 0, 2) });
        }
        else
        {
            var row = new Grid { ColumnSpacing = 8, MinHeight = 24 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(18) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            FrameworkElement leading = step.IsBusy
                ? new ProgressRing { Width = 12, Height = 12, IsActive = true }
                : step.IsThought ? new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 5, Height = 5, Fill = Ui.Brush("Faint") } : Ui.Icon(step.Icon, 12);
            row.Children.Add(leading);
            var sentence = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center, FontSize = 13 };
            sentence.Inlines.Add(new Run { Text = step.Verb, Foreground = Ui.Brush("MutedForeground") });
            if (step.Detail.Length > 0)
            {
                sentence.Inlines.Add(new Run { Text = " " });
                var detail = new Run { Text = step.Detail, Foreground = Ui.Brush("Foreground") };
                if (step.DetailIsCode)
                {
                    detail.FontFamily = Ui.Mono;
                    detail.FontSize = 12;
                }
                sentence.Inlines.Add(detail);
            }
            Grid.SetColumn(sentence, 1);
            row.Children.Add(sentence);
            var details = new StackPanel { Spacing = 8, Margin = new Thickness(26, 0, 0, 0), Visibility = Visibility.Collapsed };
            if (step.IsThought)
            {
                details.Children.Add(new TextBlock { Text = step.Text, Style = Ui.Style("SeyaliMutedText"), IsTextSelectionEnabled = true });
                var toggle = new Button { Content = row, Style = Ui.Style("SeyaliGhostButton"), Padding = new Thickness(0), MinHeight = 24 };
                toggle.Click += (_, _) => details.Visibility = details.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
                panel.Children.Add(toggle);
            }
            else
            {
                var technical = Ui.IconButton("\uE943", "Technical details", (_, _) =>
                    details.Visibility = details.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible, 22);
                technical.Opacity = step.Failed ? 1 : 0;
                row.PointerEntered += (_, _) => technical.Opacity = 1;
                row.PointerExited += (_, _) => technical.Opacity = step.Failed || details.Visibility == Visibility.Visible ? 1 : 0;
                Grid.SetColumn(technical, 2);
                row.Children.Add(technical);
                panel.Children.Add(row);
                if (step.TechnicalInput.Length > 0) details.Children.Add(MarkdownView.CodeBlock("Input", step.TechnicalInput));
                if (step.TechnicalOutput.Length > 0) details.Children.Add(MarkdownView.CodeBlock("Output", step.TechnicalOutput));
                if (step.TechnicalError is { } error) details.Children.Add(new TextBlock { Text = error, Style = Ui.Style("SeyaliMonoText"), Foreground = Ui.Brush("MutedForeground") });
            }
            panel.Children.Add(details);
        }
        Content = panel;
    }
}

/// <summary>Draws Markdown blocks: headings, list items, paragraphs with inline styles and links, and code with a copy button.</summary>
public sealed partial class MarkdownView : UserControl
{
    public static readonly DependencyProperty BlocksProperty =
        DependencyProperty.Register(nameof(Blocks), typeof(IReadOnlyList<Markdown.Block>), typeof(MarkdownView), new PropertyMetadata(null, (d, _) => ((MarkdownView)d).Render()));

    public IReadOnlyList<Markdown.Block>? Blocks
    {
        get => (IReadOnlyList<Markdown.Block>?)GetValue(BlocksProperty);
        set => SetValue(BlocksProperty, value);
    }

    public bool Muted { get; set; }

    private void Render()
    {
        var panel = new StackPanel { Spacing = 10 };
        foreach (var block in Blocks ?? [])
        {
            switch (block)
            {
                case Markdown.Block.Heading heading:
                    panel.Children.Add(Paragraph(heading.Text, 15, FontWeights.SemiBold));
                    break;
                case Markdown.Block.Paragraph paragraph:
                    panel.Children.Add(Paragraph(paragraph.Text, Muted ? 13 : 14, FontWeights.Normal));
                    break;
                case Markdown.Block.Item item:
                    var row = new Grid { ColumnSpacing = 8, Margin = new Thickness(item.Depth * 18, 0, 0, 0) };
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(18) });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                    row.Children.Add(new TextBlock { Text = item.Marker, FontSize = 14, Foreground = Ui.Brush("MutedForeground") });
                    var text = Paragraph(item.Text, 14, FontWeights.Normal);
                    Grid.SetColumn(text, 1);
                    row.Children.Add(text);
                    panel.Children.Add(row);
                    break;
                case Markdown.Block.CodeBlock code:
                    panel.Children.Add(CodeBlock(code.Language.Length == 0 ? null : code.Language, code.Text));
                    break;
            }
        }
        Content = panel;
    }

    private RichTextBlock Paragraph(string text, double size, Windows.UI.Text.FontWeight weight)
    {
        var block = new RichTextBlock { IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap, FontSize = size, FontWeight = weight };
        block.Foreground = Ui.Brush(Muted ? "MutedForeground" : "Foreground");
        var paragraph = new Paragraph();
        foreach (var span in Markdown.Inline(text))
        {
            Inline run = new Run { Text = span.Text };
            if (span.Style.HasFlag(Markdown.SpanStyle.Bold)) run.FontWeight = FontWeights.SemiBold;
            if (span.Style.HasFlag(Markdown.SpanStyle.Italic)) run.FontStyle = Windows.UI.Text.FontStyle.Italic;
            if (span.Style.HasFlag(Markdown.SpanStyle.Strike)) run.TextDecorations = Windows.UI.Text.TextDecorations.Strikethrough;
            if (span.Style.HasFlag(Markdown.SpanStyle.Code))
            {
                run.FontFamily = Ui.Mono;
                run.FontSize = size - 1;
            }
            if (span.Link is { } link && Uri.TryCreate(link, UriKind.Absolute, out var url))
            {
                var hyperlink = new Hyperlink { NavigateUri = url };
                hyperlink.Inlines.Add(run);
                run = hyperlink;
            }
            paragraph.Inlines.Add(run);
        }
        block.Blocks.Add(paragraph);
        return block;
    }

    /// <summary>Monospaced code with its language and a copy button.</summary>
    public static FrameworkElement CodeBlock(string? title, string text)
    {
        var border = new Border { Background = Ui.Brush("Muted"), CornerRadius = new CornerRadius(8), Padding = new Thickness(12, 8, 8, 10) };
        var stack = new StackPanel { Spacing = 4 };
        var header = new Grid();
        header.Children.Add(new TextBlock { Text = title ?? "", Style = Ui.Style("SeyaliSmallText") });
        var copy = Ui.IconButton("\uE8C8", "Copy", (_, _) =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(text);
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
        }, 24);
        copy.HorizontalAlignment = HorizontalAlignment.Right;
        header.Children.Add(copy);
        stack.Children.Add(header);
        var scroller = new ScrollViewer { HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, MaxHeight = 420 };
        scroller.Content = new TextBlock { Text = text, Style = Ui.Style("SeyaliMonoText"), TextWrapping = TextWrapping.NoWrap };
        stack.Children.Add(scroller);
        border.Child = stack;
        return border;
    }
}

/// <summary>The images of a message, four to a row; a click opens the larger view. A file without its bytes is a chip.</summary>
public sealed partial class AttachmentGallery : UserControl
{
    public static readonly DependencyProperty AttachmentsProperty =
        DependencyProperty.Register(nameof(Attachments), typeof(IReadOnlyList<TranscriptAttachment>), typeof(AttachmentGallery), new PropertyMetadata(null, (d, e) => _ = ((AttachmentGallery)d).RenderAsync()));

    public IReadOnlyList<TranscriptAttachment>? Attachments
    {
        get => (IReadOnlyList<TranscriptAttachment>?)GetValue(AttachmentsProperty);
        set => SetValue(AttachmentsProperty, value);
    }

    private async Task RenderAsync()
    {
        var wrap = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, MaximumRowsOrColumns = 4, ItemWidth = 102, ItemHeight = 102, HorizontalAlignment = HorizontalAlignment.Right };
        Content = wrap;
        Visibility = Attachments is { Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        foreach (var attachment in Attachments ?? [])
        {
            if (attachment is { IsImage: true, Data: { } data } && await WindowsImageCodec.ThumbnailAsync(data, 256) is { } picture)
            {
                var image = new Image { Source = picture, Stretch = Stretch.UniformToFill, Width = 96, Height = 96 };
                var button = new Button { Padding = new Thickness(0), CornerRadius = new CornerRadius(12), BorderBrush = Ui.Brush("Border"), BorderThickness = new Thickness(1), Content = image };
                ToolTipService.SetToolTip(button, $"Open {attachment.Label}");
                button.Click += (_, _) => _ = PreviewAsync(attachment);
                wrap.Children.Add(button);
            }
            else
            {
                var chip = new Border { Background = Ui.Brush("Muted"), CornerRadius = new CornerRadius(14), Padding = new Thickness(10, 4, 10, 4), VerticalAlignment = VerticalAlignment.Center };
                var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
                row.Children.Add(Ui.Icon(attachment.IsImage ? "\uEB9F" : "\uE8A5", 12));
                row.Children.Add(Ui.Text(attachment.Label, "SeyaliSmallText"));
                chip.Child = row;
                wrap.Children.Add(chip);
            }
        }
    }

    /// <summary>The image at a readable size, with Open in Photos.</summary>
    private async Task PreviewAsync(TranscriptAttachment attachment)
    {
        if (attachment.Data is not { } data) return;
        var picture = await WindowsImageCodec.ThumbnailAsync(data, 1600);
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = attachment.Label, Content = new Image { Source = picture, MaxHeight = 640, Stretch = Stretch.Uniform },
            PrimaryButtonText = "Open in Photos", CloseButtonText = "Done", DefaultButton = ContentDialogButton.Close,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        var folder = Path.Combine(Path.GetTempPath(), "Seyali Agent Images");
        Directory.CreateDirectory(folder);
        var extension = ImageAttachments.FileExtensions.FirstOrDefault(ext => ImageAttachments.MimeForExtension(ext) == attachment.Mime) ?? "png";
        var file = Path.Combine(folder, $"{Path.GetFileNameWithoutExtension(attachment.Name ?? "image")}-{attachment.Id}.{extension}");
        await File.WriteAllBytesAsync(file, data);
        await Launcher.LaunchUriAsync(new Uri(file));
    }
}

/// <summary>
/// The approval card (T4, P9): what the agent wants to do and to what, above the composer while it waits, with Deny
/// (Esc), Always allow when the answer can be remembered, and Allow once (Ctrl+Enter).
/// </summary>
public sealed partial class PermissionCard : UserControl
{
    public static readonly DependencyProperty ChatProperty =
        DependencyProperty.Register(nameof(Chat), typeof(ChatViewModel), typeof(PermissionCard), new PropertyMetadata(null, (d, _) => ((PermissionCard)d).Attach()));

    public ChatViewModel? Chat
    {
        get => (ChatViewModel?)GetValue(ChatProperty);
        set => SetValue(ChatProperty, value);
    }

    private void Attach()
    {
        if (Chat is null) return;
        Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(ChatViewModel.ActivePermission) or nameof(ChatViewModel.SelectedHeldInCloud)) Render();
        };
        Render();
    }

    private void Render()
    {
        if (Chat?.ActivePermission is not { } request || Chat.SelectedHeldInCloud)
        {
            Visibility = Visibility.Collapsed;
            Content = null;
            return;
        }
        Visibility = Visibility.Visible;
        var stack = new StackPanel { Spacing = 10 };
        var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var hand = Ui.Icon("\uE7C9", 13);
        hand.Foreground = Ui.Brush("Warning");
        header.Children.Add(hand);
        header.Children.Add(Ui.Text(request.Title, "SeyaliSectionText"));
        stack.Children.Add(header);
        stack.Children.Add(Ui.Text(string.IsNullOrEmpty(request.Message) ? "Your organization's rules ask you to approve this before the agent continues." : request.Message, "SeyaliMutedText"));
        if (request.Resources.Count > 0)
        {
            var resources = new StackPanel { Spacing = 4 };
            foreach (var resource in request.Resources.Take(4))
                resources.Children.Add(new TextBlock { Text = resource, Style = Ui.Style("SeyaliMonoText"), MaxLines = 2, TextTrimming = TextTrimming.CharacterEllipsis });
            if (request.Resources.Count > 4) resources.Children.Add(Ui.Text($"and {request.Resources.Count - 4} more", "SeyaliSmallText"));
            stack.Children.Add(new Border { Background = Ui.Brush("Muted"), CornerRadius = new CornerRadius(8), Padding = new Thickness(10), Child = resources });
        }
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        Button Answer(string text, string style, PermissionDecision decision, VirtualKey? key = null, VirtualKeyModifiers modifiers = VirtualKeyModifiers.None)
        {
            var button = new Button { Content = text, Style = Ui.Style(style) };
            button.Click += async (_, _) => await Chat.AnswerAsync(request, decision);
            if (key is { } chord) button.KeyboardAccelerators.Add(new KeyboardAccelerator { Key = chord, Modifiers = modifiers });
            return button;
        }
        var deny = Answer("Deny", "SeyaliSecondaryButton", PermissionDecision.Reject, VirtualKey.Escape);
        ToolTipService.SetToolTip(deny, "Deny (Esc)");
        buttons.Children.Add(deny);
        if (request.CanAlwaysAllow)
        {
            var always = Answer("Always allow", "SeyaliSecondaryButton", PermissionDecision.Always);
            ToolTipService.SetToolTip(always, "Allow this now and remember it for this project");
            buttons.Children.Add(always);
        }
        var once = Answer("Allow once  Ctrl+Enter", "SeyaliPrimaryButton", PermissionDecision.Once, VirtualKey.Enter, VirtualKeyModifiers.Control);
        buttons.Children.Add(once);
        stack.Children.Add(buttons);
        Content = new Border { Style = Ui.Style("SeyaliCard"), Padding = new Thickness(16), Child = stack };
    }
}
