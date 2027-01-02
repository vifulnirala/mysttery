using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using MysteryVault.Core.Models;
using MysteryVault.WinUI.Views;
using Windows.System;

namespace MysteryVault.WinUI;

public sealed partial class MainWindow : Window
{
    public bool IsFullScreen => AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen;

    public event Action<bool>? FullScreenChanged;

    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        RootNav.SelectedItem = RootNav.MenuItems[0];
    }

    public void SetFullScreen(bool fullScreen)
    {
        try
        {
            var targetKind = fullScreen ? AppWindowPresenterKind.FullScreen : AppWindowPresenterKind.Overlapped;
            if (AppWindow.Presenter.Kind != targetKind)
            {
                AppWindow.SetPresenter(targetKind);
            }

            RootNav.IsPaneVisible = !fullScreen;
            FullScreenChanged?.Invoke(fullScreen);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("MainWindow.SetFullScreen", ex);
        }
    }

    public void ToggleFullScreen() => SetFullScreen(!IsFullScreen);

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
            SetFullScreen(false);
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
            SetFullScreen(false);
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
        SetFullScreen(false);
        if (ContentFrame.CanGoBack)
        {
            ContentFrame.GoBack();
        }
    }

    private void NavigateByTag(string tag)
    {
        SetFullScreen(false);
        switch (tag)
        {
            case "home":
                if (ContentFrame.CurrentSourcePageType != typeof(HomePage))
                    ContentFrame.Navigate(typeof(HomePage));
                break;
            case "torrents":
                if (ContentFrame.CurrentSourcePageType != typeof(TorrentsPage))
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

    private void RootNav_SelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        try
        {
            if (args.IsSettingsSelected)
            {
                SetFullScreen(false);
                ContentFrame.Navigate(typeof(SettingsPage));
                return;
            }

            if (args.SelectedItemContainer?.Tag is string tag)
            {
                NavigateByTag(tag);
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("RootNav_SelectionChanged", ex);
            ShowErrorBanner($"Navigation error: {ex.Message}");
        }
    }

    private void RootNav_ItemInvoked(NavigationView sender, NavigationViewItemInvokedEventArgs args)
    {
        try
        {
            if (args.IsSettingsInvoked)
            {
                SetFullScreen(false);
                if (ContentFrame.CurrentSourcePageType != typeof(SettingsPage))
                    ContentFrame.Navigate(typeof(SettingsPage));
                return;
            }

            // Handles clicking an already-selected sidebar tab (e.g. clicking Torrents while on TorrentPlayerPage).
            if (args.InvokedItemContainer?.Tag is string tag)
            {
                NavigateByTag(tag);
            }
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("RootNav_ItemInvoked", ex);
            ShowErrorBanner($"Navigation error: {ex.Message}");
        }
    }

    private void RootNav_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.F11)
        {
            ToggleFullScreen();
            e.Handled = true;
        }
        else if (e.Key == VirtualKey.Escape && IsFullScreen)
        {
            SetFullScreen(false);
            e.Handled = true;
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
