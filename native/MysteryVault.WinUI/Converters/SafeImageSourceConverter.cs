using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Media.Imaging;
using MysteryVault.Core.Services;

namespace MysteryVault.WinUI.Converters;

public sealed class SafeImageSourceConverter : IValueConverter
{
    public object? Convert(object value, Type targetType, object parameter, string language)
    {
        if (value is not string raw || string.IsNullOrWhiteSpace(raw))
            return null;

        var normalized = SearchFilterEngine.NormalizePosterUrl(raw);
        if (string.IsNullOrWhiteSpace(normalized))
            return null;

        try
        {
            return new BitmapImage(new Uri(normalized, UriKind.Absolute));
        }
        catch
        {
            return null;
        }
    }

    public object ConvertBack(object value, Type targetType, object parameter, string language)
    {
        throw new NotSupportedException();
    }
}
