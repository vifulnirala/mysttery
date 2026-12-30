using Microsoft.UI.Xaml;
using MysteryVault.Core.Services;
using MysteryVault.WinUI.Services;

namespace MysteryVault.WinUI;

public partial class App : Application
{
    public static AppServices Services { get; private set; } = null!;
    public static MainWindow? MainAppWindow { get; private set; }

    public App()
    {
        UnhandledException += OnUnhandledException;
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            WriteCrashLog("AppDomain.UnhandledException", e.ExceptionObject as Exception);
        TaskScheduler.UnobservedTaskException += (_, e) =>
        {
            WriteCrashLog("TaskScheduler.UnobservedTaskException", e.Exception);
            e.SetObserved();
        };

        InitializeComponent();
        Services = new AppServices();
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        try
        {
            Services.AdBlock.LoadCachedHostsFromDisk();
            _ = Services.AdBlock.RefreshHostsInBackgroundAsync();

            MainAppWindow = new MainWindow();
            MainAppWindow.Activate();
        }
        catch (Exception ex)
        {
            WriteCrashLog("OnLaunched", ex);
            throw;
        }
    }

    private void OnUnhandledException(object sender, Microsoft.UI.Xaml.UnhandledExceptionEventArgs e)
    {
        WriteCrashLog("Xaml.UnhandledException", e.Exception);
        e.Handled = true;
        MainAppWindow?.ShowErrorBanner($"Recovered from error: {e.Exception?.Message ?? e.Message}");
    }

    public static void WriteCrashLog(string source, Exception? ex)
    {
        try
        {
            var dir = RuntimeConfigLoader.GetDefaultUserDataDirectory();
            Directory.CreateDirectory(dir);
            var logPath = Path.Combine(dir, "crash.log");
            var entry = $"[{DateTimeOffset.Now:O}] {source}\n{ex}\n\n";
            File.AppendAllText(logPath, entry);
        }
        catch
        {
            // Ignore logging errors during teardown.
        }
    }
}
