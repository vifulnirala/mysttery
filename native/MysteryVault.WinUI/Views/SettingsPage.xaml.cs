using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Windows.Storage.Pickers;
using WinRT.Interop;

namespace MysteryVault.WinUI.Views;

public sealed partial class SettingsPage : Page
{
    private AppSettings _settings = new();
    private bool _loading;

    public SettingsPage()
    {
        InitializeComponent();
        DefaultServerCombo.ItemsSource = App.Services.EmbedServers.Providers.Select(p => p.Name).ToList();
    }

    protected override async void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        try
        {
            _loading = true;
            _settings = await App.Services.Store.GetSettingsAsync();

            var idx = App.Services.EmbedServers.Providers
                .Select((p, i) => (p, i))
                .FirstOrDefault(x => string.Equals(x.p.Id, _settings.DefaultEmbedServerId, StringComparison.OrdinalIgnoreCase)).i;
            DefaultServerCombo.SelectedIndex = idx;
            DohToggle.IsOn = _settings.DohEnabled;
            AdBlockStatsText.Text = $"Loaded ad-block hosts: {App.Services.AdBlock.LoadedHostCount:N0}  •  Blocked requests this session: {App.Services.AdBlock.BlockedRequestCount:N0}";
            RefreshTorrentCacheDisplay();
            _loading = false;
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("SettingsPage.OnNavigatedTo", ex);
        }
    }

    private void RefreshTorrentCacheDisplay()
    {
        var info = App.Services.TorrentStream.GetCacheInfo();
        TorrentCachePathText.Text = $"Folder: {info.CacheDirectory}";
        TorrentCacheStatsText.Text = $"Cached data: {TorrentIndexerService.FormatBytes(info.TotalBytes)} ({info.FileCount} files)";
    }

    private async void DefaultServerCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        try
        {
            if (_loading || DefaultServerCombo.SelectedIndex < 0)
                return;

            var provider = App.Services.EmbedServers.Providers[DefaultServerCombo.SelectedIndex];
            _settings = _settings with { DefaultEmbedServerId = provider.Id };
            await App.Services.Store.SaveSettingsAsync(_settings);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("SettingsPage.DefaultServerCombo_SelectionChanged", ex);
        }
    }

    private async void DohToggle_Toggled(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_loading)
                return;

            _settings = _settings with { DohEnabled = DohToggle.IsOn };
            await App.Services.Store.SaveSettingsAsync(_settings);
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("SettingsPage.DohToggle_Toggled", ex);
        }
    }

    private async void VerifyDnsButton_Click(object sender, RoutedEventArgs e)
    {
        VerifyDnsButton.IsEnabled = false;
        VerifyDnsResultText.Text = "Probing AdGuard DoH (example.com, doubleclick.net, popads.net)...";
        try
        {
            var report = await App.Services.AdBlock.VerifyDohAsync(_settings.DohServerUrl);
            var lines = report.Probes.Select(p =>
                $"{p.Domain}: {(p.IsBlocked ? "BLOCKED" : "ALLOWED")} ({(p.Addresses.Count > 0 ? string.Join(", ", p.Addresses) : p.Error ?? "NXDOMAIN")})");
            VerifyDnsResultText.Text = (report.DohActive ? "AdGuard DoH verified active.\n" : "AdGuard DoH check incomplete.\n") + string.Join("\n", lines);
        }
        catch (Exception ex)
        {
            VerifyDnsResultText.Text = $"Verification failed: {ex.Message}";
        }
        finally
        {
            VerifyDnsButton.IsEnabled = true;
        }
    }

    private async void ChangeCacheFolderButton_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            if (App.MainAppWindow is null)
                return;

            var picker = new FolderPicker();
            picker.FileTypeFilter.Add("*");
            InitializeWithWindow.Initialize(picker, WindowNative.GetWindowHandle(App.MainAppWindow));

            var folder = await picker.PickSingleFolderAsync();
            if (folder is null)
                return;

            await App.Services.TorrentStream.SetCacheDirectoryAsync(folder.Path);
            _settings = _settings with { TorrentCacheDirectory = App.Services.TorrentStream.CacheDirectory };
            await App.Services.Store.SaveSettingsAsync(_settings);

            RefreshTorrentCacheDisplay();
            TorrentCacheStatusText.Text = "Torrent cache folder updated.";
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("SettingsPage.ChangeCacheFolderButton_Click", ex);
            TorrentCacheStatusText.Text = $"Could not change folder: {ex.Message}";
        }
    }

    private async void ClearCacheButton_Click(object sender, RoutedEventArgs e)
    {
        ClearCacheButton.IsEnabled = false;
        try
        {
            await App.Services.TorrentStream.ClearCacheAsync();
            RefreshTorrentCacheDisplay();
            TorrentCacheStatusText.Text = "Torrent cache cleared.";
        }
        catch (Exception ex)
        {
            App.WriteCrashLog("SettingsPage.ClearCacheButton_Click", ex);
            TorrentCacheStatusText.Text = $"Could not clear cache: {ex.Message}";
        }
        finally
        {
            ClearCacheButton.IsEnabled = true;
        }
    }
}
