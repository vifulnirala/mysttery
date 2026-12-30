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
        ContentFrame.Navigate(typeof(HomePage));
    }

    public void NavigateToDetails(MediaItem item)
    {
        ContentFrame.Navigate(typeof(DetailsPage), item);
    }

    public void NavigateToPlayer(PlayerLaunchRequest request)
    {
        ContentFrame.Navigate(typeof(PlayerPage), request);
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
                case "watchlist":
                    ContentFrame.Navigate(typeof(WatchlistPage));
                    break;
                case "continue":
                    ContentFrame.Navigate(typeof(WatchlistPage), "continue");
                    break;
            }
        }
    }
}

public sealed record PlayerLaunchRequest(
    MediaItem Item,
    string ServerId,
    int Season = 1,
    int Episode = 1);
