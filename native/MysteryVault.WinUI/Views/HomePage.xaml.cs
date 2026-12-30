using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Windows.System;

namespace MysteryVault.WinUI.Views;

public sealed class HomeShelf
{
    public string Title { get; init; } = string.Empty;
    public IReadOnlyList<MediaItem> Items { get; init; } = Array.Empty<MediaItem>();
}

public sealed partial class HomePage : Page
{
    private static readonly (string Title, int GenreId)[] GenreShelves =
    {
        ("Mystery", 9648),
        ("Action", 28),
        ("Sci-Fi", 878),
        ("Thriller", 53),
        ("Fantasy", 14),
        ("Adventure", 12),
        ("Romance", 10749),
        ("Horror", 27),
        ("Animation", 16),
        ("Comedy", 35)
    };

    private readonly ObservableCollection<HomeShelf> _shelves = new();
    private bool _isReady;

    public HomePage()
    {
        InitializeComponent();
        HomeShelvesRepeater.ItemsSource = _shelves;
        _isReady = true;
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        try
        {
            await LoadHomeShelvesAsync();
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("HomePage.OnNavigatedTo", ex);
            StatusBanner.Text = $"Could not load home feed: {ex.Message}";
            StatusBanner.Visibility = Visibility.Visible;
        }
    }

    private async Task LoadHomeShelvesAsync()
    {
        if (!App.Services.Tmdb.IsConfigured)
        {
            StatusBanner.Text = "TMDB_API_READ_ACCESS_TOKEN is not configured. Add runtime.env next to MysteryVault.exe or set the environment variable.";
            StatusBanner.Visibility = Visibility.Visible;
            return;
        }

        StatusBanner.Visibility = Visibility.Collapsed;
        _shelves.Clear();

        // Wave 1: Continue Watching, Trending, Recommended, and first 3 genres (instant above-the-fold render).
        var cwTask = App.Services.Store.GetContinueWatchingAsync();
        var historyTask = App.Services.Store.GetSecretHistoryAsync();
        var trendingTask = App.Services.Tmdb.GetTrendingAsync("all", "week");
        var wave1Genres = GenreShelves.Take(3)
            .Select(g => (g.Title, Task: App.Services.Tmdb.DiscoverAsync("movie", genreId: g.GenreId)))
            .ToList();

        await Task.WhenAll(
            cwTask,
            historyTask,
            trendingTask,
            Task.WhenAll(wave1Genres.Select(x => x.Task)));

        if (cwTask.Result.Count > 0)
        {
            var cwItems = cwTask.Result.Select(x => new MediaItem
            {
                TmdbId = x.TmdbId,
                MediaType = x.MediaType,
                Title = x.Title,
                Year = x.Season is > 0 && x.Episode is > 0 ? $"S{x.Season}E{x.Episode}" : x.Year,
                PosterUrl = SearchFilterEngine.NormalizePosterUrl(x.PosterUrl),
                IsAnime = string.Equals(x.MediaType, "anime", StringComparison.OrdinalIgnoreCase)
            }).ToList();

            _shelves.Add(new HomeShelf { Title = "Continue Watching", Items = cwItems });
        }

        if (trendingTask.Result.Count > 0)
        {
            _shelves.Add(new HomeShelf { Title = "Trending this week", Items = trendingTask.Result });
        }

        if (historyTask.Result.Count > 0)
        {
            var recs = await App.Services.Recommendations.GetRecommendationsAsync(current: null, historyTask.Result, maxResults: 18);
            if (recs.Count > 0)
            {
                _shelves.Add(new HomeShelf
                {
                    Title = "Recommended for you",
                    Items = recs.Select(r => r.Item).ToList()
                });
            }
        }

        foreach (var (title, task) in wave1Genres)
        {
            if (task.Result.Count > 0)
                _shelves.Add(new HomeShelf { Title = title, Items = task.Result });
        }

        // Wave 2: Load remaining 7 genre shelves in parallel so every section is populated smoothly.
        var wave2Genres = GenreShelves.Skip(3)
            .Select(g => (g.Title, Task: App.Services.Tmdb.DiscoverAsync("movie", genreId: g.GenreId)))
            .ToList();

        await Task.WhenAll(wave2Genres.Select(x => x.Task));

        foreach (var (title, task) in wave2Genres)
        {
            if (task.Result.Count > 0)
                _shelves.Add(new HomeShelf { Title = title, Items = task.Result });
        }
    }

    private async void SearchButton_Click(object sender, RoutedEventArgs e)
    {
        await RunSearchOrFilterAsync();
    }

    private async void SearchBox_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            await RunSearchOrFilterAsync();
        }
    }

    private async void Filter_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_isReady)
            return;

        await RunSearchOrFilterAsync();
    }

    private void ClearFiltersButton_Click(object sender, RoutedEventArgs e)
    {
        _isReady = false;
        SearchBox.Text = string.Empty;
        MediaTypeFilter.SelectedIndex = 0;
        GenreFilter.SelectedIndex = 0;
        TimeRangeFilter.SelectedIndex = 0;
        _isReady = true;

        SearchResultsSection.Visibility = Visibility.Collapsed;
        StatusBanner.Visibility = Visibility.Collapsed;
    }

    private async Task RunSearchOrFilterAsync()
    {
        try
        {
            var query = SearchBox.Text?.Trim() ?? string.Empty;
            var typeTag = (MediaTypeFilter.SelectedItem as ComboBoxItem)?.Tag as string ?? "all";
            var genreTag = (GenreFilter.SelectedItem as ComboBoxItem)?.Tag as string ?? "all";
            var timeTag = (TimeRangeFilter.SelectedItem as ComboBoxItem)?.Tag as string ?? "all";

            var hasActiveFilter = typeTag != "all" || genreTag != "all" || timeTag != "all";
            if (string.IsNullOrWhiteSpace(query) && !hasActiveFilter)
            {
                SearchResultsSection.Visibility = Visibility.Collapsed;
                StatusBanner.Visibility = Visibility.Collapsed;
                return;
            }

            IReadOnlyList<MediaItem> rawResults;
            if (typeTag == "anime")
            {
                rawResults = !string.IsNullOrWhiteSpace(query)
                    ? await App.Services.AnimeSearch.SearchAsync(query)
                    : await App.Services.Tmdb.DiscoverAsync("tv", genreId: 16);
            }
            else if (!string.IsNullOrWhiteSpace(query))
            {
                rawResults = await App.Services.Tmdb.SearchAsync(query, typeTag);
            }
            else
            {
                var discoverType = typeTag == "tv" ? "tv" : "movie";
                var genreId = SearchFilterEngine.GetPrimaryDiscoverGenreId(genreTag, discoverType);
                rawResults = await App.Services.Tmdb.DiscoverAsync(discoverType, genreId);
            }

            var criteria = new SearchFilterCriteria(typeTag, genreTag, timeTag);
            var filtered = SearchFilterEngine.Apply(rawResults, criteria);

            SearchResultsRepeater.ItemsSource = filtered;
            SearchResultsHeader.Text = string.IsNullOrWhiteSpace(query)
                ? $"Filtered Results ({filtered.Count})"
                : $"Search Results for \"{query}\" ({filtered.Count})";
            SearchResultsSection.Visibility = filtered.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

            if (filtered.Count == 0)
            {
                StatusBanner.Text = "No titles matched the current search and filter criteria.";
                StatusBanner.Visibility = Visibility.Visible;
            }
            else
            {
                StatusBanner.Visibility = Visibility.Collapsed;
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("HomePage.RunSearchOrFilterAsync", ex);
            StatusBanner.Text = $"Search failed: {ex.Message}";
            StatusBanner.Visibility = Visibility.Visible;
        }
    }

    private void MediaCard_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: MediaItem item })
        {
            App.MainAppWindow?.NavigateToDetails(item);
        }
    }
}
