using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;

namespace MysteryVault.WinUI.Views;

public sealed partial class WatchlistPage : Page
{
    public WatchlistPage()
    {
        InitializeComponent();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        var isContinue = string.Equals(e.Parameter as string, "continue", StringComparison.OrdinalIgnoreCase);
        HeaderText.Text = isContinue ? "Continue Watching" : "Watchlist";

        List<MediaItem> items;
        if (isContinue)
        {
            var cw = await App.Services.Store.GetContinueWatchingAsync();
            items = cw.Select(x => new MediaItem
            {
                TmdbId = x.TmdbId,
                MediaType = x.MediaType,
                Title = x.Title,
                Year = x.Season is > 0 && x.Episode is > 0 ? $"S{x.Season}E{x.Episode}" : x.Year,
                PosterUrl = x.PosterUrl
            }).ToList();
        }
        else
        {
            var wl = await App.Services.Store.GetWatchlistAsync();
            items = wl.Select(x => new MediaItem
            {
                TmdbId = x.TmdbId,
                MediaType = x.MediaType,
                Title = x.Title,
                Year = x.Year,
                PosterUrl = x.PosterUrl,
                Rating = x.Rating,
                GenreIds = x.GenreIds
            }).ToList();
        }

        ItemsList.ItemsSource = items;
        EmptyStateText.Visibility = items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ItemCard_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: MediaItem item })
        {
            App.MainAppWindow?.NavigateToDetails(item);
        }
    }
}
