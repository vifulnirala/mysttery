using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Windows.Media.Core;
using Windows.Media.Playback;
using Windows.System;

namespace MysteryVault.WinUI.Views;

public sealed partial class TorrentPlayerPage : Page
{
    private CancellationTokenSource? _loadCts;
    private DispatcherTimer? _statsTimer;
    private TorrentStreamSession? _session;
    private MediaPlayer? _attachedPlayer;
    private string _playerStateLabel = "Connecting";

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
        LoadingMessage.Text = "Fetching torrent metadata...";
        ExternalPlayerButton.IsEnabled = false;
        _playerStateLabel = "Fetching metadata";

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
            LoadingMessage.Text = "Buffering initial video frames...";
            _playerStateLabel = "Buffering";

            var player = VideoPlayer.MediaPlayer ?? new MediaPlayer();
            if (VideoPlayer.MediaPlayer is null)
            {
                VideoPlayer.SetMediaPlayer(player);
            }

            AttachPlayerEvents(player);
            player.AutoPlay = true;
            player.Source = MediaSource.CreateFromUri(new Uri(_session.StreamUrl));
            player.Play();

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
            _playerStateLabel = "Error";
            StatsText.Text = "Error";
        }
    }

    protected override async void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        await StopPlaybackAsync();
    }

    private void AttachPlayerEvents(MediaPlayer player)
    {
        DetachPlayerEvents();
        _attachedPlayer = player;
        player.MediaOpened += Player_MediaOpened;
        player.MediaFailed += Player_MediaFailed;
        player.PlaybackSession.PlaybackStateChanged += PlaybackSession_PlaybackStateChanged;
    }

    private void DetachPlayerEvents()
    {
        if (_attachedPlayer is null)
            return;

        try
        {
            _attachedPlayer.MediaOpened -= Player_MediaOpened;
            _attachedPlayer.MediaFailed -= Player_MediaFailed;
            _attachedPlayer.PlaybackSession.PlaybackStateChanged -= PlaybackSession_PlaybackStateChanged;
        }
        catch
        {
            // Ignore detach errors.
        }
        _attachedPlayer = null;
    }

    private void Player_MediaOpened(MediaPlayer sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            LoadingOverlay.Visibility = Visibility.Collapsed;
            _playerStateLabel = "Playing";
            try { sender.Play(); } catch { }
        });
    }

    private void Player_MediaFailed(MediaPlayer sender, MediaPlayerFailedEventArgs args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            _playerStateLabel = "Codec/Stream error";
            LoadingOverlay.Visibility = Visibility.Visible;
            LoadingMessage.Text = $"Built-in player could not decode this stream ({args.Error}: {args.ErrorMessage}). Click 'Open External' to play in VLC/MPV.";
        });
    }

    private void PlaybackSession_PlaybackStateChanged(MediaPlaybackSession sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            _playerStateLabel = sender.PlaybackState.ToString();
            if (sender.PlaybackState == MediaPlaybackState.Playing)
            {
                LoadingOverlay.Visibility = Visibility.Collapsed;
            }
        });
    }

    private void StartStatsTimer()
    {
        _statsTimer?.Stop();
        _statsTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        _statsTimer.Tick += (_, _) =>
        {
            var s = App.Services.TorrentStream.GetStreamStats();
            var speedMb = s.DownloadRateBytesPerSec / (1024.0 * 1024.0);
            StatsText.Text = $"{_playerStateLabel}  •  {speedMb:0.00} MB/s  •  {s.ConnectedPeers} peers  •  {s.ProgressPercent:0.0}%";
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

        DetachPlayerEvents();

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
