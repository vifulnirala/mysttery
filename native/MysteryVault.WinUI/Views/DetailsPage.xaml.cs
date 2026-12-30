using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;

namespace MysteryVault.WinUI.Views;

public sealed partial class DetailsPage : Page
{
    private MediaItem? _currentItem;
    private TitleDetails? _details;

    public DetailsPage()
    {
        InitializeComponent();
        ServerCombo.ItemsSource = App.Services.EmbedServers.Providers.Select(p => p.Name).ToList();
        ServerCombo.SelectedIndex = 0;
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        if (e.Parameter is not MediaItem item)
            return;

        _currentItem = item;
        TitleText.Text = item.Title;
        OverviewText.Text = item.Overview;
        if (!string.IsNullOrWhiteSpace(item.PosterUrl))
            PosterImage.Source = new BitmapImage(new Uri(item.PosterUrl));

        var settings = await App.Services.Store.GetSettingsAsync();
        var serverIdx = App.Services.EmbedServers.Providers
            .Select((p, i) => (p, i))
            .FirstOrDefault(x => string.Equals(x.p.Id, settings.DefaultEmbedServerId, StringComparison.OrdinalIgnoreCase)).i;
        ServerCombo.SelectedIndex = serverIdx;

        _details = await App.Services.Tmdb.GetTitleDetailsAsync(item.MediaType, item.TmdbId);
        if (_details is not null)
        {
            TitleText.Text = _details.Title;
            OverviewText.Text = _details.Overview;
            var parts = new List<string>();
            if (!string.IsNullOrWhiteSpace(_details.Year)) parts.Add(_details.Year);
            if (_details.RuntimeMinutes is > 0) parts.Add($"{_details.RuntimeMinutes} min");
            if (_details.Rating is > 0) parts.Add($"★ {_details.Rating:0.0}");
            if (_details.Genres.Count > 0) parts.Add(string.Join(" • ", _details.Genres));
            MetaText.Text = string.Join("  |  ", parts);

            if (_details.MediaType == "tv" && _details.Seasons.Count > 0)
            {
                TvSelectorsPanel.Visibility = Visibility.Visible;
                SeasonCombo.ItemsSource = _details.Seasons;
                SeasonCombo.SelectedIndex = 0;
            }
        }

        var history = await App.Services.Store.GetSecretHistoryAsync();
        var recs = await App.Services.Recommendations.GetRecommendationsAsync(item, history, maxResults: 18);
        if (recs.Count > 0)
        {
            RelatedRepeater.ItemsSource = recs.Select(r => r.Item).ToList();
            RelatedSection.Visibility = Visibility.Visible;
        }
    }

    private async void SeasonCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_currentItem is null || SeasonCombo.SelectedItem is not SeasonInfo season)
            return;

        var episodes = await App.Services.Tmdb.GetReleasedEpisodesAsync(_currentItem.TmdbId, season.SeasonNumber);
        EpisodeCombo.ItemsSource = episodes;
        if (episodes.Count > 0)
            EpisodeCombo.SelectedIndex = 0;
    }

    private async void PlayButton_Click(object sender, RoutedEventArgs e)
    {
        if (_currentItem is null)
            return;

        var selectedProvider = App.Services.EmbedServers.Providers[Math.Max(0, ServerCombo.SelectedIndex)];
        var seasonNum = (SeasonCombo.SelectedItem as SeasonInfo)?.SeasonNumber ?? 1;
        var episodeNum = (EpisodeCombo.SelectedItem as EpisodeInfo)?.EpisodeNumber ?? 1;

        // Record into hidden last-50 watch history for the recommendation engine.
        await App.Services.Store.RecordSecretWatchAsync(new SecretWatchHistoryEntry
        {
            TmdbId = _currentItem.TmdbId,
            MediaType = _currentItem.MediaType,
            Title = _details?.Title ?? _currentItem.Title,
            GenreIds = _details?.GenreIds ?? _currentItem.GenreIds,
            IsAnime = _details?.IsAnime ?? _currentItem.IsAnime
        });

        App.MainAppWindow?.NavigateToPlayer(new PlayerLaunchRequest(_currentItem, selectedProvider.Id, seasonNum, episodeNum));
    }

    private async void WatchlistButton_Click(object sender, RoutedEventArgs e)
    {
        if (_currentItem is null)
            return;

        var list = await App.Services.Store.GetWatchlistAsync();
        var exists = list.Any(w => w.TmdbId == _currentItem.TmdbId && w.MediaType == _currentItem.MediaType);
        if (!exists)
        {
            list.Insert(0, new WatchlistEntry
            {
                TmdbId = _currentItem.TmdbId,
                MediaType = _currentItem.MediaType,
                Title = _details?.Title ?? _currentItem.Title,
                Year = _details?.Year ?? _currentItem.Year,
                PosterUrl = _details?.PosterUrl ?? _currentItem.PosterUrl,
                Rating = _details?.Rating ?? _currentItem.Rating,
                GenreIds = _details?.GenreIds ?? _currentItem.GenreIds
            });
            await App.Services.Store.SaveWatchlistAsync(list);
            WatchlistButton.Content = "In Watchlist";
        }
    }

    private void BackButton_Click(object sender, RoutedEventArgs e)
    {
        App.MainAppWindow?.GoBack();
    }

    private void RelatedCard_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: MediaItem item })
        {
            App.MainAppWindow?.NavigateToDetails(item);
        }
    }
}
