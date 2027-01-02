using System.Net;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using Microsoft.Web.WebView2.Core;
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
    private WebView2? _webPlayer;
    private bool _usingWebPlayer;
    private bool _isActivePage;
    private long _fullWindowCallbackToken;
    private bool _syncingFullScreen;
    private string _playerStateLabel = "Connecting";

    public TorrentPlayerPage()
    {
        InitializeComponent();
        _fullWindowCallbackToken = VideoPlayer.RegisterPropertyChangedCallback(
            MediaPlayerElement.IsFullWindowProperty,
            OnVideoPlayerIsFullWindowChanged);
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        if (e.Parameter is not TorrentPlayerLaunchRequest request)
            return;

        _isActivePage = true;
        if (App.MainAppWindow is not null)
        {
            App.MainAppWindow.FullScreenChanged += OnWindowFullScreenChanged;
        }

        TitleText.Text = request.Title;
        LoadingOverlay.Visibility = Visibility.Visible;
        LoadingMessage.Text = "Fetching torrent metadata...";
        ExternalPlayerButton.IsEnabled = false;
        WebPlayerFallbackButton.IsEnabled = false;
        _playerStateLabel = "Fetching metadata";

        var cts = new CancellationTokenSource();
        _loadCts = cts;
        StartStatsTimer();

        try
        {
            var session = await App.Services.TorrentStream.StartStreamAsync(
                request.MagnetUri,
                request.Title,
                request.PreferredFileIndex,
                cts.Token);

            // Guard against the user switching tabs right as metadata completed.
            if (!_isActivePage || cts.IsCancellationRequested)
            {
                await App.Services.TorrentStream.StopStreamAsync();
                return;
            }

            _session = session;
            TitleText.Text = $"{request.Title} ({_session.FileName})";
            ExternalPlayerButton.IsEnabled = true;
            WebPlayerFallbackButton.IsEnabled = true;

            var lowerName = _session.FileName.ToLowerInvariant();
            if (lowerName.EndsWith(".mkv") || lowerName.Contains("hevc") || lowerName.Contains("x265") || lowerName.Contains("h265"))
            {
                await StartWebView2PlayerAsync(_session.StreamUrl);
            }
            else
            {
                StartNativePlayer(_session.StreamUrl);
            }
        }
        catch (OperationCanceledException)
        {
            // User navigated away while buffering.
        }
        catch (Exception ex)
        {
            if (!_isActivePage) return;
            App.WriteCrashLog("TorrentPlayerPage.OnNavigatedTo", ex);
            LoadingMessage.Text = $"Could not start torrent stream: {ex.Message}";
            _playerStateLabel = "Error";
            StatsText.Text = "Error";
        }
    }

    protected override async void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        _isActivePage = false;

        if (App.MainAppWindow is not null)
        {
            App.MainAppWindow.FullScreenChanged -= OnWindowFullScreenChanged;
            App.MainAppWindow.SetFullScreen(false);
        }

        await StopPlaybackAsync();
    }

    private void OnVideoPlayerIsFullWindowChanged(DependencyObject sender, DependencyProperty dp)
    {
        if (_syncingFullScreen)
            return;

        _syncingFullScreen = true;
        try
        {
            if (VideoPlayer.IsFullWindow)
            {
                // Let AppWindow handle true fullscreen so the sidebar & titlebar hide cleanly.
                VideoPlayer.IsFullWindow = false;
                App.MainAppWindow?.ToggleFullScreen();
            }
        }
        finally
        {
            _syncingFullScreen = false;
        }
    }

    private void OnWindowFullScreenChanged(bool isFullScreen)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            TopBarGrid.Visibility = isFullScreen ? Visibility.Collapsed : Visibility.Visible;
            FullScreenButton.Content = isFullScreen ? "Exit Fullscreen" : "Fullscreen";
        });
    }

    private void FullScreenButton_Click(object sender, RoutedEventArgs e)
    {
        App.MainAppWindow?.ToggleFullScreen();
    }

    private void StartNativePlayer(string streamUrl)
    {
        DisposeWebPlayer();
        _usingWebPlayer = false;
        WebPlayerHost.Visibility = Visibility.Collapsed;
        VideoPlayer.Visibility = Visibility.Visible;
        WebPlayerFallbackButton.Content = "WebView2 Player";

        LoadingMessage.Text = "Buffering initial video frames...";
        _playerStateLabel = "Buffering";

        var player = VideoPlayer.MediaPlayer ?? new MediaPlayer();
        if (VideoPlayer.MediaPlayer is null)
        {
            VideoPlayer.SetMediaPlayer(player);
        }

        AttachPlayerEvents(player);
        player.AutoPlay = true;
        player.Source = MediaSource.CreateFromUri(new Uri(streamUrl));
        player.Play();
    }

    private async Task StartWebView2PlayerAsync(string streamUrl)
    {
        DetachPlayerEvents();
        try
        {
            VideoPlayer.MediaPlayer?.Pause();
            VideoPlayer.Source = null;
        }
        catch { }

        _usingWebPlayer = true;
        VideoPlayer.Visibility = Visibility.Collapsed;
        WebPlayerHost.Visibility = Visibility.Visible;
        WebPlayerFallbackButton.Content = "Native Player";
        LoadingOverlay.Visibility = Visibility.Collapsed;
        _playerStateLabel = "WebView2";

        if (_webPlayer is null)
        {
            _webPlayer = new WebView2();
            WebPlayerHost.Children.Clear();
            WebPlayerHost.Children.Add(_webPlayer);
            await _webPlayer.EnsureCoreWebView2Async();
            _webPlayer.CoreWebView2.ContainsFullScreenElementChanged += CoreWebView2_ContainsFullScreenElementChanged;
        }

        var safeUrl = WebUtility.HtmlEncode(streamUrl);
        var html = $$"""
            <!doctype html>
            <html>
            <head>
              <meta charset="utf-8" />
              <style>
                html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
                video { width: 100%; height: 100%; object-fit: contain; background: #000; }
              </style>
            </head>
            <body>
              <video id="v" controls autoplay playsinline preload="auto" src="{{safeUrl}}"></video>
              <script>
                const v = document.getElementById('v');
                v.play().catch(() => {});
              </script>
            </body>
            </html>
            """;
        _webPlayer.NavigateToString(html);
    }

    private void CoreWebView2_ContainsFullScreenElementChanged(CoreWebView2 sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            App.MainAppWindow?.SetFullScreen(sender.ContainsFullScreenElement);
        });
    }

    private void DisposeWebPlayer()
    {
        if (_webPlayer is null)
            return;

        try
        {
            if (_webPlayer.CoreWebView2 is not null)
                _webPlayer.CoreWebView2.ContainsFullScreenElementChanged -= CoreWebView2_ContainsFullScreenElementChanged;
            _webPlayer.Close();
        }
        catch { }
        WebPlayerHost.Children.Clear();
        _webPlayer = null;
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
        catch { }
        _attachedPlayer = null;
    }

    private void Player_MediaOpened(MediaPlayer sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!_isActivePage) return;
            LoadingOverlay.Visibility = Visibility.Collapsed;
            _playerStateLabel = "Playing";
            try { sender.Play(); } catch { }
        });
    }

    private void Player_MediaFailed(MediaPlayer sender, MediaPlayerFailedEventArgs args)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            if (!_isActivePage) return;
            if (!_usingWebPlayer && _session is not null)
            {
                try
                {
                    await StartWebView2PlayerAsync(_session.StreamUrl);
                    return;
                }
                catch (Exception ex)
                {
                    App.WriteCrashLog("TorrentPlayerPage.Player_MediaFailed.Fallback", ex);
                }
            }

            _playerStateLabel = "Codec/Stream error";
            LoadingOverlay.Visibility = Visibility.Visible;
            LoadingMessage.Text = $"Built-in player could not decode this stream ({args.Error}: {args.ErrorMessage}). Click 'Open External' to play in VLC/MPV.";
        });
    }

    private void PlaybackSession_PlaybackStateChanged(MediaPlaybackSession sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!_isActivePage) return;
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
            var speedMbps = (s.DownloadRateBytesPerSec * 8.0) / (1000.0 * 1000.0);
            StatsText.Text = $"{_playerStateLabel}  •  {speedMb:0.00} MB/s ({speedMbps:0.0} Mbps)  •  {s.ConnectedPeers} peers  •  {s.ProgressPercent:0.0}%";
        };
        _statsTimer.Start();
    }

    private async void WebPlayerFallbackButton_Click(object sender, RoutedEventArgs e)
    {
        if (_session is null)
            return;

        try
        {
            if (_usingWebPlayer)
                StartNativePlayer(_session.StreamUrl);
            else
                await StartWebView2PlayerAsync(_session.StreamUrl);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("TorrentPlayerPage.WebPlayerFallbackButton_Click", ex);
        }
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
        _isActivePage = false;
        App.MainAppWindow?.SetFullScreen(false);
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
        DisposeWebPlayer();

        try
        {
            VideoPlayer.MediaPlayer?.Pause();
            VideoPlayer.Source = null;
        }
        catch { }

        try
        {
            await App.Services.TorrentStream.StopStreamAsync();
        }
        catch { }

        _session = null;
    }
}
