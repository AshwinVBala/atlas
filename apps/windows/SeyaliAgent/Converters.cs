using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace SeyaliAgent;

/// <summary>Shows an element when the value is true, a non-empty string, a non-empty list or any other non-null object.</summary>
public sealed class VisibleWhenConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, string language) => Truthy(value) ? Visibility.Visible : Visibility.Collapsed;
    public object ConvertBack(object value, Type targetType, object parameter, string language) => throw new NotSupportedException();

    public static bool Truthy(object? value) => value switch
    {
        null => false,
        bool flag => flag,
        string text => text.Length > 0,
        int number => number != 0,
        System.Collections.ICollection list => list.Count > 0,
        _ => true,
    };
}

public sealed class VisibleUnlessConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, string language) => VisibleWhenConverter.Truthy(value) ? Visibility.Collapsed : Visibility.Visible;
    public object ConvertBack(object value, Type targetType, object parameter, string language) => throw new NotSupportedException();
}

public sealed class VisibleWhenTextConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, string language) => value is string { Length: > 0 } ? Visibility.Visible : Visibility.Collapsed;
    public object ConvertBack(object value, Type targetType, object parameter, string language) => throw new NotSupportedException();
}

/// <summary>A workspace dot's color (<c>0xRRGGBB</c>) as a brush.</summary>
public sealed class ColorBrushConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, string language)
    {
        var rgb = value is uint number ? number : 0x808080u;
        return new SolidColorBrush(Color.FromArgb(0xFF, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));
    }

    public object ConvertBack(object value, Type targetType, object parameter, string language) => throw new NotSupportedException();
}
