using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;
using MysteryVault.Core.Models;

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
        _loading = true;
        _settings = await App.Services.Store.GetSettingsAsync();

        var idx = App.Services.EmbedServers.Providers
            .Select((p, i) => (p, i))
            .FirstOrDefault(x => string.Equals(x.p.Id, _settings.DefaultEmbedServerId, StringComparison.OrdinalIgnoreCase)).i;
        DefaultServerCombo.SelectedIndex = idx;
        DohToggle.IsOn = _settings.DohEnabled;
        AdBlockStatsText.Text = $"Loaded ad-block hosts: {App.Services.AdBlock.LoadedHostCount:N0}  •  Blocked requests this session: {App.Services.AdBlock.BlockedRequestCount:N0}";
        _loading = false;
    }

    private async void DefaultServerCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_loading || DefaultServerCombo.SelectedIndex < 0)
            return;

        var provider = App.Services.EmbedServers.Providers[DefaultServerCombo.SelectedIndex];
        _settings = _settings with { DefaultEmbedServerId = provider.Id };
        await App.Services.Store.SaveSettingsAsync(_settings);
    }

    private async void DohToggle_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loading)
            return;

        _settings = _settings with { DohEnabled = DohToggle.IsOn };
        await App.Services.Store.SaveSettingsAsync(_settings);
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
        finally
        {
            VerifyDnsButton.IsEnabled = true;
        }
    }
}
