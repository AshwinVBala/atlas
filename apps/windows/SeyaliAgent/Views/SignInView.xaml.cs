using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SeyaliCore.Console;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

public sealed partial class SignInView : UserControl, INotifyPropertyChanged
{
    public SignInView(AppViewModel model)
    {
        Model = model;
        InitializeComponent();
        Model.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(AppViewModel.ConsoleHost) or nameof(AppViewModel.ConsolePreference))
                PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(ServerLine)));
        };
    }

    public AppViewModel Model { get; }

    public event PropertyChangedEventHandler? PropertyChanged;

    public string ServerLine => $"Server {Model.ConsoleHost}";

    private async void UseCode(object sender, RoutedEventArgs e) => await Model.SignInWithCodeAsync(Code.Text);

    /// <summary>"Sign in to a different server": the customers' console, ParaFrames' own when this PC has been there, or another address, which must use HTTPS and answer like a console before it is kept.</summary>
    private async void ChooseServer(object sender, RoutedEventArgs e)
    {
        var options = new RadioButtons();
        foreach (var choice in Model.ConsoleChoiceOptions)
        {
            var detail = ConsoleChoices.Detail(choice);
            options.Items.Add(new RadioButton { Content = detail is null ? ConsoleChoices.Title(choice) : $"{ConsoleChoices.Title(choice)} ({detail})", Tag = choice });
        }
        var address = new TextBox { PlaceholderText = "https://console.example.org" };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(address, "Server address");
        var problem = new TextBlock { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, Style = (Style)Application.Current.Resources["SeyaliBodyText"] };
        problem.Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["SeyaliDestructiveTextBrush"];
        var current = Model.CurrentConsoleChoice;
        options.SelectedIndex = Math.Max(0, Model.ConsoleChoiceOptions.ToList().IndexOf(current));
        if (current == ConsoleChoice.Custom) address.Text = Model.ConsoleHost;
        ConsoleChoice Selected() => options.SelectedItem is RadioButton { Tag: ConsoleChoice chosen } ? chosen : ConsoleChoice.PublicConsole;
        void Update() => address.Visibility = Selected() == ConsoleChoice.Custom ? Visibility.Visible : Visibility.Collapsed;
        options.SelectionChanged += (_, _) => Update();
        Update();
        var content = new StackPanel { Spacing = 12, MinWidth = 360 };
        content.Children.Add(options);
        content.Children.Add(address);
        content.Children.Add(problem);
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "Sign in to a different server", Content = content, PrimaryButtonText = "Use this server", CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            dialog.IsPrimaryButtonEnabled = false;
            var failure = await Model.ChooseServerAsync(Selected(), address.Text);
            dialog.IsPrimaryButtonEnabled = true;
            problem.Text = failure ?? "";
            problem.Visibility = failure is null ? Visibility.Collapsed : Visibility.Visible;
            args.Cancel = failure is not null;
            deferral.Complete();
        };
        await dialog.ShowAsync();
    }
}
