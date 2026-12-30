using Microsoft.Web.WebView2.Core;
using MysteryVault.Core.Services;

namespace MysteryVault.WinUI.Services;

public sealed class WebViewAdBlockService
{
    private readonly AdBlockEngine _engine;

    public WebViewAdBlockService(AdBlockEngine engine)
    {
        _engine = engine;
    }

    public async Task AttachAsync(CoreWebView2 coreWebView)
    {
        coreWebView.Settings.AreDevToolsEnabled = false;
        coreWebView.Settings.IsStatusBarEnabled = false;
        coreWebView.Settings.AreDefaultContextMenusEnabled = false;

        coreWebView.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        coreWebView.WebResourceRequested += OnWebResourceRequested;
        coreWebView.NewWindowRequested += OnNewWindowRequested;
        coreWebView.DownloadStarting += OnDownloadStarting;
        coreWebView.PermissionRequested += OnPermissionRequested;
        coreWebView.NavigationStarting += OnNavigationStarting;

        await coreWebView.AddScriptToExecuteOnDocumentCreatedAsync(AdBlockEngine.EmbedOverlayCleanerJs);
    }

    public void Detach(CoreWebView2 coreWebView)
    {
        coreWebView.WebResourceRequested -= OnWebResourceRequested;
        coreWebView.NewWindowRequested -= OnNewWindowRequested;
        coreWebView.DownloadStarting -= OnDownloadStarting;
        coreWebView.PermissionRequested -= OnPermissionRequested;
        coreWebView.NavigationStarting -= OnNavigationStarting;
    }

    private void OnWebResourceRequested(CoreWebView2 sender, CoreWebView2WebResourceRequestedEventArgs args)
    {
        var resourceType = args.ResourceContext switch
        {
            CoreWebView2WebResourceContext.Media => "media",
            CoreWebView2WebResourceContext.Ping => "ping",
            _ => "other"
        };

        var decision = _engine.EvaluateRequest(args.Request.Uri, resourceType);
        if (decision.ShouldBlock)
        {
            args.Response = sender.Environment.CreateWebResourceResponse(
                Content: null,
                StatusCode: 403,
                ReasonPhrase: "Blocked",
                Headers: "Content-Type: text/plain");
        }
    }

    private static void OnNewWindowRequested(CoreWebView2 sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        args.Handled = true;
    }

    private static void OnDownloadStarting(CoreWebView2 sender, CoreWebView2DownloadStartingEventArgs args)
    {
        args.Cancel = true;
        args.Handled = true;
    }

    private static void OnPermissionRequested(CoreWebView2 sender, CoreWebView2PermissionRequestedEventArgs args)
    {
        // Block notifications, geolocation, clipboard, etc.; allow only media/fullscreen needs.
        args.State = CoreWebView2PermissionState.Deny;
    }

    private void OnNavigationStarting(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs args)
    {
        var decision = _engine.EvaluateRequest(args.Uri, "document");
        if (decision.ShouldBlock)
        {
            args.Cancel = true;
        }
    }
}
