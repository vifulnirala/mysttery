using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Windows.System;

namespace MysteryVault.WinUI.Views;

public sealed partial class TorrentsPage : Page
{
    private IReadOnlyList<TorrentSearchResult> _lastRawResults = Array.Empty<TorrentSearchResult>();
    private TorrentSearchResult? _inspectingTorrent;
    private bool _isReady;

    public TorrentsPage()
    {
        InitializeComponent();
        _isReady = true;
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        if (e.Parameter is string initialQuery && !string.IsNullOrWhiteSpace(initialQuery))
        {
            TorrentSearchBox.Text = initialQuery.Trim();
            await RunSearchAsync();
        }
    }

    private async void SearchTorrentsButton_Click(object sender, RoutedEventArgs e)
    {
        await RunSearchAsync();
    }

    private async void TorrentSearchBox_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            await RunSearchAsync();
        }
    }

    private void QualityFilterCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_isReady || _lastRawResults.Count == 0)
            return;

        ApplyQualityFilter();
    }

    private async Task RunSearchAsync()
    {
        try
        {
            var query = TorrentSearchBox.Text?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(query))
                return;

            FilePickerPanel.Visibility = Visibility.Collapsed;
            SearchTorrentsButton.IsEnabled = false;
            StatusText.Text = "Searching torrent indexers...";
            StatusText.Visibility = Visibility.Visible;

            _lastRawResults = await App.Services.TorrentIndexer.SearchAsync(query, "all");
            ApplyQualityFilter();
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("TorrentsPage.RunSearchAsync", ex);
            StatusText.Text = $"Search failed: {ex.Message}";
            StatusText.Visibility = Visibility.Visible;
        }
        finally
        {
            SearchTorrentsButton.IsEnabled = true;
        }
    }

    private void ApplyQualityFilter()
    {
        var quality = (QualityFilterCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "all";
        var filtered = TorrentIndexerService.FilterAndRank(_lastRawResults, quality);
        ResultsList.ItemsSource = filtered;
        StatusText.Text = filtered.Count == 0
            ? "No torrents found for that query/quality."
            : $"Found {filtered.Count} torrent(s). Columns: Quality • Size • Seeders.";
        StatusText.Visibility = Visibility.Visible;
    }

    private void StreamTorrent_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: TorrentSearchResult item })
        {
            App.MainAppWindow?.NavigateToTorrentPlayer(new TorrentPlayerLaunchRequest(item.Title, item.MagnetUri));
        }
    }

    private async void InspectFiles_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (sender is not Button { Tag: TorrentSearchResult item })
                return;

            _inspectingTorrent = item;
            StatusText.Text = $"Fetching torrent metadata for {item.Title} (up to 25s)...";
            StatusText.Visibility = Visibility.Visible;

            var files = await App.Services.TorrentStream.InspectVideoFilesAsync(item.MagnetUri);
            if (files.Count == 0)
            {
                StatusText.Text = "No video files found in torrent metadata.";
                return;
            }

            if (files.Count == 1)
            {
                App.MainAppWindow?.NavigateToTorrentPlayer(
                    new TorrentPlayerLaunchRequest(item.Title, item.MagnetUri, files[0].Index));
                return;
            }

            FilePickerTitle.Text = $"Choose a video file — {item.Title}";
            VideoFilesList.ItemsSource = files;
            FilePickerPanel.Visibility = Visibility.Visible;
            StatusText.Text = $"Found {files.Count} video files.";
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("TorrentsPage.InspectFiles_Click", ex);
            StatusText.Text = $"Metadata fetch failed: {ex.Message}";
            StatusText.Visibility = Visibility.Visible;
        }
    }

    private void PlaySelectedFile_Click(object sender, RoutedEventArgs e)
    {
        if (_inspectingTorrent is null || sender is not Button { Tag: TorrentVideoFile file })
            return;

        App.MainAppWindow?.NavigateToTorrentPlayer(
            new TorrentPlayerLaunchRequest($"{_inspectingTorrent.Title} — {file.Name}", _inspectingTorrent.MagnetUri, file.Index));
    }

    private void CloseFilePicker_Click(object sender, RoutedEventArgs e)
    {
        FilePickerPanel.Visibility = Visibility.Collapsed;
    }
}
