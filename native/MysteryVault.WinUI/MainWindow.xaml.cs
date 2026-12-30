using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MysteryVault.Core.Models;
using MysteryVault.WinUI.Views;

namespace MysteryVault.WinUI;

public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        RootNav.SelectedItem = RootNav.MenuItems[0];
    }

    public void ShowErrorBanner(string message)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            ErrorInfoBar.Message = message;
            ErrorInfoBar.IsOpen = true;
        });
    }

    public void NavigateToDetails(MediaItem item)
    {
        try
        {
            ContentFrame.Navigate(typeof(DetailsPage), item);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("NavigateToDetails", ex);
            ShowErrorBanner($"Could not open details: {ex.Message}");
        }
    }

    public void NavigateToPlayer(PlayerLaunchRequest request)
    {
        try
        {
            ContentFrame.Navigate(typeof(PlayerPage), request);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("NavigateToPlayer", ex);
            ShowErrorBanner($"Could not open player: {ex.Message}");
        }
    }

    public void NavigateToTorrents(string? initialQuery = null)
    {
        try
        {
            ContentFrame.Navigate(typeof(TorrentsPage), initialQuery ?? string.Empty);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("NavigateToTorrents", ex);
            ShowErrorBanner($"Could not open torrents: {ex.Message}");
        }
    }

    public void NavigateToTorrentPlayer(TorrentPlayerLaunchRequest request)
    {
        try
        {
            ContentFrame.Navigate(typeof(TorrentPlayerPage), request);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("NavigateToTorrentPlayer", ex);
            ShowErrorBanner($"Could not open torrent player: {ex.Message}");
        }
    }

    public void GoBack()
    {
        if (ContentFrame.CanGoBack)
        {
            ContentFrame.GoBack();
        }
    }

    private void RootNav_SelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        try
        {
            if (args.IsSettingsSelected)
            {
                ContentFrame.Navigate(typeof(SettingsPage));
                return;
            }

            if (args.SelectedItemContainer?.Tag is string tag)
            {
                switch (tag)
                {
                    case "home":
                        ContentFrame.Navigate(typeof(HomePage));
                        break;
                    case "torrents":
                        ContentFrame.Navigate(typeof(TorrentsPage), string.Empty);
                        break;
                    case "watchlist":
                        ContentFrame.Navigate(typeof(WatchlistPage), "watchlist");
                        break;
                    case "continue":
                        ContentFrame.Navigate(typeof(WatchlistPage), "continue");
                        break;
                }
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("RootNav_SelectionChanged", ex);
            ShowErrorBanner($"Navigation error: {ex.Message}");
        }
    }
}

public sealed record PlayerLaunchRequest(
    MediaItem Item,
    string ServerId,
    int Season = 1,
    int Episode = 1,
    string SubOrDub = "sub");

public sealed record TorrentPlayerLaunchRequest(
    string Title,
    string MagnetUri,
    int? PreferredFileIndex = null);
