using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;

namespace MysteryVault.WinUI.Views;

public sealed partial class WatchlistPage : Page
{
    private bool _isContinueMode;

    public WatchlistPage()
    {
        InitializeComponent();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        _isContinueMode = string.Equals(e.Parameter as string, "continue", StringComparison.OrdinalIgnoreCase);
        HeaderText.Text = _isContinueMode ? "Continue Watching" : "Watchlist";
        await LoadItemsAsync();
    }

    private async Task LoadItemsAsync()
    {
        try
        {
            List<MediaItem> items;
            if (_isContinueMode)
            {
                var cw = await App.Services.Store.GetContinueWatchingAsync();
                items = cw.Select(x => new MediaItem
                {
                    TmdbId = x.TmdbId,
                    MediaType = x.MediaType,
                    Title = x.Title,
                    Year = x.Season is > 0 && x.Episode is > 0 ? $"S{x.Season}E{x.Episode}" : x.Year,
                    PosterUrl = SearchFilterEngine.NormalizePosterUrl(x.PosterUrl),
                    IsAnime = string.Equals(x.MediaType, "anime", StringComparison.OrdinalIgnoreCase)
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
                    PosterUrl = SearchFilterEngine.NormalizePosterUrl(x.PosterUrl),
                    Rating = x.Rating,
                    GenreIds = x.GenreIds,
                    IsAnime = string.Equals(x.MediaType, "anime", StringComparison.OrdinalIgnoreCase)
                }).ToList();
            }

            ItemsGrid.ItemsSource = items;
            EmptyStateText.Text = _isContinueMode ? "Nothing in Continue Watching yet." : "Your Watchlist is empty.";
            EmptyStateText.Visibility = items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("WatchlistPage.LoadItemsAsync", ex);
            EmptyStateText.Text = $"Could not load list: {ex.Message}";
            EmptyStateText.Visibility = Visibility.Visible;
        }
    }

    private void ItemsGrid_ItemClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is MediaItem item)
        {
            App.MainAppWindow?.NavigateToDetails(item);
        }
    }

    private async void RemoveItem_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (sender is not Button { Tag: MediaItem item })
                return;

            if (_isContinueMode)
            {
                var cw = await App.Services.Store.GetContinueWatchingAsync();
                cw.RemoveAll(x => x.TmdbId == item.TmdbId && x.MediaType == item.MediaType);
                await App.Services.Store.SaveContinueWatchingAsync(cw);
            }
            else
            {
                var wl = await App.Services.Store.GetWatchlistAsync();
                wl.RemoveAll(x => x.TmdbId == item.TmdbId && x.MediaType == item.MediaType);
                await App.Services.Store.SaveWatchlistAsync(wl);
            }

            await LoadItemsAsync();
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("WatchlistPage.RemoveItem_Click", ex);
        }
    }
}
