using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Views;

public sealed partial class SignInView : UserControl
{
    public SignInView(AppViewModel model)
    {
        Model = model;
        InitializeComponent();
    }

    public AppViewModel Model { get; }

    public bool IsAddressEditable => !Model.ConsoleIsManaged;

    private async void UseCode(object sender, RoutedEventArgs e) => await Model.SignInWithCodeAsync(Code.Text);
}
