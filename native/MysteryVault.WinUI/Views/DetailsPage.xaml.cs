using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;

namespace MysteryVault.WinUI.Views;

public sealed partial class DetailsPage : Page
{
    private MediaItem? _currentItem;
    private TitleDetails? _details;
    private bool _isInWatchlist;

    public DetailsPage()
    {
        InitializeComponent();
        ServerCombo.ItemsSource = App.Services.EmbedServers.Providers.Select(p => p.Name).ToList();
        ServerCombo.SelectedIndex = 0;
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        try
        {
            if (e.Parameter is not MediaItem item)
                return;

            _currentItem = item;
            TitleText.Text = item.Title;
            OverviewText.Text = item.Overview;

            var safePoster = SearchFilterEngine.NormalizePosterUrl(item.PosterUrl);
            if (!string.IsNullOrWhiteSpace(safePoster))
                PosterImage.Source = new BitmapImage(new Uri(safePoster));

            var settings = await App.Services.Store.GetSettingsAsync();
            var defaultServer = item.MediaType == "anime" ? "vidlink" : settings.DefaultEmbedServerId;
            var serverIdx = App.Services.EmbedServers.Providers
                .Select((p, i) => (p, i))
                .FirstOrDefault(x => string.Equals(x.p.Id, defaultServer, StringComparison.OrdinalIgnoreCase)).i;
            ServerCombo.SelectedIndex = serverIdx;

            var watchlist = await App.Services.Store.GetWatchlistAsync();
            _isInWatchlist = watchlist.Any(w => w.TmdbId == item.TmdbId && w.MediaType == item.MediaType);
            WatchlistButton.Content = _isInWatchlist ? "In Watchlist" : "+ Watchlist";

            if (item.MediaType == "anime")
            {
                AnimeSelectorsPanel.Visibility = Visibility.Visible;
                var animeMeta = new List<string> { "Anime" };
                if (!string.IsNullOrWhiteSpace(item.Year)) animeMeta.Add(item.Year);
                if (item.Rating is > 0) animeMeta.Add($"★ {item.Rating:0.0}");
                MetaText.Text = string.Join("  |  ", animeMeta);
            }
            else
            {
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
            }

            var history = await App.Services.Store.GetSecretHistoryAsync();
            var recSeed = item.MediaType == "anime" ? item with { TmdbId = string.Empty, IsAnime = true } : item;
            var recs = await App.Services.Recommendations.GetRecommendationsAsync(recSeed, history, maxResults: 18);
            if (recs.Count > 0)
            {
                RelatedRepeater.ItemsSource = recs.Select(r => r.Item).ToList();
                RelatedSection.Visibility = Visibility.Visible;
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("DetailsPage.OnNavigatedTo", ex);
        }
    }

    private async void SeasonCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        try
        {
            if (_currentItem is null || SeasonCombo.SelectedItem is not SeasonInfo season)
                return;

            var episodes = await App.Services.Tmdb.GetReleasedEpisodesAsync(_currentItem.TmdbId, season.SeasonNumber);
            EpisodeCombo.ItemsSource = episodes;
            if (episodes.Count > 0)
                EpisodeCombo.SelectedIndex = 0;
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("DetailsPage.SeasonCombo_SelectionChanged", ex);
        }
    }

    private async void PlayButton_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_currentItem is null)
                return;

            var selectedProvider = App.Services.EmbedServers.Providers[Math.Max(0, ServerCombo.SelectedIndex)];
            var seasonNum = (SeasonCombo.SelectedItem as SeasonInfo)?.SeasonNumber ?? 1;
            var episodeNum = _currentItem.MediaType == "anime"
                ? Math.Max(1, (int)Math.Round(double.IsNaN(AnimeEpisodeBox.Value) ? 1 : AnimeEpisodeBox.Value))
                : (EpisodeCombo.SelectedItem as EpisodeInfo)?.EpisodeNumber ?? 1;
            var subOrDub = (AnimeTrackCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "sub";

            await App.Services.Store.RecordSecretWatchAsync(new SecretWatchHistoryEntry
            {
                TmdbId = _currentItem.TmdbId,
                MediaType = _currentItem.MediaType,
                Title = _details?.Title ?? _currentItem.Title,
                GenreIds = _details?.GenreIds ?? _currentItem.GenreIds,
                IsAnime = _details?.IsAnime ?? _currentItem.IsAnime
            });

            var cw = await App.Services.Store.GetContinueWatchingAsync();
            cw.RemoveAll(x => x.TmdbId == _currentItem.TmdbId && x.MediaType == _currentItem.MediaType);
            cw.Insert(0, new ContinueWatchingEntry
            {
                TmdbId = _currentItem.TmdbId,
                MediaType = _currentItem.MediaType,
                Title = _details?.Title ?? _currentItem.Title,
                Year = _details?.Year ?? _currentItem.Year,
                PosterUrl = SearchFilterEngine.NormalizePosterUrl(_details?.PosterUrl ?? _currentItem.PosterUrl),
                Season = _currentItem.MediaType == "tv" ? seasonNum : null,
                Episode = _currentItem.MediaType is "tv" or "anime" ? episodeNum : null,
                ServerId = selectedProvider.Id,
                UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            });
            if (cw.Count > 60) cw.RemoveRange(60, cw.Count - 60);
            await App.Services.Store.SaveContinueWatchingAsync(cw);

            App.MainAppWindow?.NavigateToPlayer(new PlayerLaunchRequest(_currentItem, selectedProvider.Id, seasonNum, episodeNum, subOrDub));
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("DetailsPage.PlayButton_Click", ex);
        }
    }

    private void FindTorrentsButton_Click(object sender, RoutedEventArgs e)
    {
        if (_currentItem is null)
            return;

        var title = _details?.Title ?? _currentItem.Title;
        var year = _details?.Year ?? _currentItem.Year;
        var query = string.IsNullOrWhiteSpace(year) ? title : $"{title} {year}";
        App.MainAppWindow?.NavigateToTorrents(query);
    }

    private async void WatchlistButton_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_currentItem is null)
                return;

            var list = await App.Services.Store.GetWatchlistAsync();
            var removed = list.RemoveAll(w => w.TmdbId == _currentItem.TmdbId && w.MediaType == _currentItem.MediaType);
            if (removed > 0)
            {
                await App.Services.Store.SaveWatchlistAsync(list);
                _isInWatchlist = false;
                WatchlistButton.Content = "+ Watchlist";
            }
            else
            {
                list.Insert(0, new WatchlistEntry
                {
                    TmdbId = _currentItem.TmdbId,
                    MediaType = _currentItem.MediaType,
                    Title = _details?.Title ?? _currentItem.Title,
                    Year = _details?.Year ?? _currentItem.Year,
                    PosterUrl = SearchFilterEngine.NormalizePosterUrl(_details?.PosterUrl ?? _currentItem.PosterUrl),
                    Rating = _details?.Rating ?? _currentItem.Rating,
                    GenreIds = _details?.GenreIds ?? _currentItem.GenreIds
                });
                await App.Services.Store.SaveWatchlistAsync(list);
                _isInWatchlist = true;
                WatchlistButton.Content = "In Watchlist";
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("DetailsPage.WatchlistButton_Click", ex);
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
