using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

/// <summary>The chat page: the session header, and a rounded panel with either the home screen or the conversation and its composer.</summary>
public sealed partial class ChatView : UserControl, INotifyPropertyChanged
{
    public ChatView(AppViewModel model)
    {
        Model = model;
        InitializeComponent();
        foreach (var (suggestion, index) in ChatViewModel.Suggestions.Select((item, index) => (item, index)))
        {
            var button = new Button
            {
                Content = suggestion.Title, Style = (Style)Application.Current.Resources["SeyaliSecondaryButton"],
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left, Height = 40,
            };
            button.Click += (_, _) => Chat.UseSuggestion(suggestion.Prompt);
            Grid.SetRow(button, index / 2);
            Grid.SetColumn(button, index % 2);
            Suggestions.Children.Add(button);
        }
        EngineNotice.Action += () => Model.Engine.Restart();
        ChatNotice.Dismissed += () => Chat.Notice = null;
        Chat.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(ChatViewModel.Folder)) PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(FolderSubtitle)));
        };
    }

    public AppViewModel Model { get; }
    public ChatViewModel Chat => Model.Chat;
    public event PropertyChangedEventHandler? PropertyChanged;

    public string FolderSubtitle => Chat.FolderName is { } name ? "· " + name : "";

    public static string Chevron(bool expanded) => expanded ? "\uE70D" : "\uE76C";

    private void ToggleSteps(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is TurnViewModel turn) turn.StepsExpanded = !turn.StepsExpanded;
    }

    private void CopyReply(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is TurnViewModel turn) Model.Environment.Dialogs.CopyText(turn.ReplyText);
    }
}
