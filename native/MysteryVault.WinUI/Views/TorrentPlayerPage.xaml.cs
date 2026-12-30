using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Windows.Media.Core;
using Windows.System;

namespace MysteryVault.WinUI.Views;

public sealed partial class TorrentPlayerPage : Page
{
    private CancellationTokenSource? _loadCts;
    private DispatcherTimer? _statsTimer;
    private TorrentStreamSession? _session;

    public TorrentPlayerPage()
    {
        InitializeComponent();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        if (e.Parameter is not TorrentPlayerLaunchRequest request)
            return;

        TitleText.Text = request.Title;
        LoadingOverlay.Visibility = Visibility.Visible;
        LoadingMessage.Text = "Fetching torrent metadata and prebuffering...";
        ExternalPlayerButton.IsEnabled = false;

        _loadCts = new CancellationTokenSource();
        StartStatsTimer();

        try
        {
            _session = await App.Services.TorrentStream.StartStreamAsync(
                request.MagnetUri,
                request.Title,
                request.PreferredFileIndex,
                _loadCts.Token);

            TitleText.Text = $"{request.Title} ({_session.FileName})";
            VideoPlayer.Source = MediaSource.CreateFromUri(new Uri(_session.StreamUrl));
            LoadingOverlay.Visibility = Visibility.Collapsed;
            ExternalPlayerButton.IsEnabled = true;
        }
        catch (OperationCanceledException)
        {
            // User navigated away while buffering.
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("TorrentPlayerPage.OnNavigatedTo", ex);
            LoadingMessage.Text = $"Could not start torrent stream: {ex.Message}";
            StatsText.Text = "Error";
        }
    }

    protected override async void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        await StopPlaybackAsync();
    }

    private void StartStatsTimer()
    {
        _statsTimer?.Stop();
        _statsTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        _statsTimer.Tick += (_, _) =>
        {
            var s = App.Services.TorrentStream.GetStreamStats();
            var speedMb = s.DownloadRateBytesPerSec / (1024.0 * 1024.0);
            StatsText.Text = $"{s.State}  •  {speedMb:0.00} MB/s  •  {s.ConnectedPeers} peers  •  {s.ProgressPercent:0.0}%";
        };
        _statsTimer.Start();
    }

    private async void ExternalPlayerButton_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_session is null)
                return;

            await Launcher.LaunchUriAsync(new Uri(_session.StreamUrl));
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("TorrentPlayerPage.ExternalPlayerButton_Click", ex);
        }
    }

    private async void BackButton_Click(object sender, RoutedEventArgs e)
    {
        await StopPlaybackAsync();
        App.MainAppWindow?.GoBack();
    }

    private async Task StopPlaybackAsync()
    {
        try { _loadCts?.Cancel(); } catch { }
        _loadCts?.Dispose();
        _loadCts = null;

        _statsTimer?.Stop();
        _statsTimer = null;

        try
        {
            VideoPlayer.MediaPlayer?.Pause();
            VideoPlayer.Source = null;
        }
        catch
        {
            // Ignore player teardown errors.
        }

        try
        {
            await App.Services.TorrentStream.StopStreamAsync();
        }
        catch
        {
            // Ignore torrent stop errors.
        }

        _session = null;
    }
}
