using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using Microsoft.Web.WebView2.Core;

namespace MysteryVault.WinUI.Views;

public sealed partial class PlayerPage : Page
{
    private PlayerLaunchRequest? _request;
    private WebView2? _webView;
    private bool _suppressServerSwitch;

    public PlayerPage()
    {
        InitializeComponent();
        ServerSwitchCombo.ItemsSource = App.Services.EmbedServers.Providers.Select(p => p.Name).ToList();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        try
        {
            if (App.MainAppWindow is not null)
                App.MainAppWindow.FullScreenChanged += OnWindowFullScreenChanged;

            if (e.Parameter is not PlayerLaunchRequest request)
                return;

            _request = request;
            NowPlayingText.Text = request.Item.MediaType switch
            {
                "tv" => $"{request.Item.Title} — S{request.Season}E{request.Episode}",
                "anime" => $"{request.Item.Title} — Ep {request.Episode} ({request.SubOrDub.ToUpperInvariant()})",
                _ => request.Item.Title
            };

            var effectiveServerId = request.Item.MediaType == "anime" ? "vidlink" : request.ServerId;
            _suppressServerSwitch = true;
            var idx = App.Services.EmbedServers.Providers
                .Select((p, i) => (p, i))
                .FirstOrDefault(x => string.Equals(x.p.Id, effectiveServerId, StringComparison.OrdinalIgnoreCase)).i;
            ServerSwitchCombo.SelectedIndex = idx;
            _suppressServerSwitch = false;

            await LoadStreamAsync(effectiveServerId);
        }
        catch
        {
            // Prevent unhandled async void exceptions during player launch.
        }
    }

    protected override void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        if (App.MainAppWindow is not null)
        {
            App.MainAppWindow.FullScreenChanged -= OnWindowFullScreenChanged;
            App.MainAppWindow.SetFullScreen(false);
        }
        DisposeWebView();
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

    private async Task LoadStreamAsync(string serverId)
    {
        if (_request is null)
            return;

        if (_webView is null)
        {
            _webView = new WebView2();
            PlayerHostGrid.Children.Clear();
            PlayerHostGrid.Children.Add(_webView);
            await _webView.EnsureCoreWebView2Async();
            _webView.CoreWebView2.ContainsFullScreenElementChanged += CoreWebView2_ContainsFullScreenElementChanged;
            await App.Services.WebViewAdBlock.AttachAsync(_webView.CoreWebView2);
        }

        var resolved = await App.Services.EmbedServers.ResolvePlayerUrlAsync(
            serverId,
            _request.Item.MediaType,
            _request.Item.TmdbId,
            _request.Season,
            _request.Episode,
            _request.SubOrDub);

        _webView.CoreWebView2?.Navigate(resolved.EffectiveUrl);
    }

    private void CoreWebView2_ContainsFullScreenElementChanged(CoreWebView2 sender, object args)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            App.MainAppWindow?.SetFullScreen(sender.ContainsFullScreenElement);
        });
    }

    private async void ServerSwitchCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        try
        {
            if (_suppressServerSwitch || _request is null || ServerSwitchCombo.SelectedIndex < 0)
                return;

            var provider = App.Services.EmbedServers.Providers[ServerSwitchCombo.SelectedIndex];
            await LoadStreamAsync(provider.Id);
        }
        catch
        {
            // Keep UI responsive on server switch failure.
        }
    }

    private void BackButton_Click(object sender, RoutedEventArgs e)
    {
        App.MainAppWindow?.SetFullScreen(false);
        DisposeWebView();
        App.MainAppWindow?.GoBack();
    }

    private void DisposeWebView()
    {
        if (_webView is null)
            return;

        try
        {
            if (_webView.CoreWebView2 is not null)
            {
                _webView.CoreWebView2.ContainsFullScreenElementChanged -= CoreWebView2_ContainsFullScreenElementChanged;
                App.Services.WebViewAdBlock.Detach(_webView.CoreWebView2);
            }

            _webView.Close();
        }
        catch
        {
            // Ignore teardown errors during rapid close.
        }
        finally
        {
            PlayerHostGrid.Children.Clear();
            _webView = null;
        }
    }
}
