using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using Windows.System;

namespace MysteryVault.WinUI.Views;

public sealed partial class HomePage : Page
{
    public HomePage()
    {
        InitializeComponent();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        await LoadHomeShelvesAsync();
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

        var historyTask = App.Services.Store.GetSecretHistoryAsync();
        var trendingTask = App.Services.Tmdb.GetTrendingAsync("all", "week");
        var mysteryTask = App.Services.Tmdb.DiscoverAsync("movie", genreId: 9648);

        await Task.WhenAll(historyTask, trendingTask, mysteryTask);

        TrendingRepeater.ItemsSource = trendingTask.Result;
        MysteryRepeater.ItemsSource = mysteryTask.Result;

        if (historyTask.Result.Count > 0)
        {
            var recs = await App.Services.Recommendations.GetRecommendationsAsync(current: null, historyTask.Result, maxResults: 18);
            if (recs.Count > 0)
            {
                RecommendedRepeater.ItemsSource = recs.Select(r => r.Item).ToList();
                RecommendedSection.Visibility = Visibility.Visible;
            }
        }
    }

    private async void SearchButton_Click(object sender, RoutedEventArgs e)
    {
        await RunSearchAsync();
    }

    private async void SearchBox_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            await RunSearchAsync();
        }
    }

    private async Task RunSearchAsync()
    {
        var query = SearchBox.Text?.Trim() ?? string.Empty;
        if (string.IsNullOrWhiteSpace(query))
        {
            SearchResultsSection.Visibility = Visibility.Collapsed;
            return;
        }

        var filter = (MediaTypeFilter.SelectedItem as ComboBoxItem)?.Tag as string ?? "all";
        var results = await App.Services.Tmdb.SearchAsync(query, filter);
        SearchResultsRepeater.ItemsSource = results;
        SearchResultsSection.Visibility = results.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void MediaCard_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: MediaItem item })
        {
            App.MainAppWindow?.NavigateToDetails(item);
        }
    }
}
