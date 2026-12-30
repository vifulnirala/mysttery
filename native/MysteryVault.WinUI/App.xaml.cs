using Microsoft.UI.Xaml;
using MysteryVault.WinUI.Services;

namespace MysteryVault.WinUI;

public partial class App : Application
{
    public static AppServices Services { get; private set; } = null!;
    public static MainWindow? MainAppWindow { get; private set; }

    public App()
    {
        InitializeComponent();
        Services = new AppServices();
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        Services.AdBlock.LoadCachedHostsFromDisk();
        _ = Services.AdBlock.RefreshHostsInBackgroundAsync();

        MainAppWindow = new MainWindow();
        MainAppWindow.Activate();
    }
}
