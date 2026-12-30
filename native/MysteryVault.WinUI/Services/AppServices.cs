using System.Net.Http;
using MysteryVault.Core.Services;

namespace MysteryVault.WinUI.Services;

public sealed class AppServices
{
    public HttpClient Http { get; }
    public RuntimeConfig Config { get; }
    public LocalJsonStore Store { get; }
    public TmdbClient Tmdb { get; }
    public AnimeSearchService AnimeSearch { get; }
    public EmbedServerRegistry EmbedServers { get; }
    public RecommendationEngine Recommendations { get; }
    public AdBlockEngine AdBlock { get; }
    public WebViewAdBlockService WebViewAdBlock { get; }
    public TorrentIndexerService TorrentIndexer { get; }
    public TorrentStreamService TorrentStream { get; }

    public AppServices()
    {
        var handler = new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            AutomaticDecompression = System.Net.DecompressionMethods.All
        };

        Http = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromSeconds(12)
        };

        var appDir = AppContext.BaseDirectory;
        var userDataDir = RuntimeConfigLoader.GetDefaultUserDataDirectory();
        Config = RuntimeConfigLoader.Load(
            Path.Combine(appDir, "runtime.env"),
            Path.Combine(userDataDir, "runtime.env"),
            Path.Combine(appDir, ".env"));

        Store = new LocalJsonStore(userDataDir);
        Tmdb = new TmdbClient(Http, Config.TmdbReadAccessToken);
        AnimeSearch = new AnimeSearchService(Http);
        EmbedServers = new EmbedServerRegistry(Http);
        Recommendations = new RecommendationEngine(Tmdb);
        AdBlock = new AdBlockEngine(Http, userDataDir);
        WebViewAdBlock = new WebViewAdBlockService(AdBlock);
        TorrentIndexer = new TorrentIndexerService(Http);

        var initialSettings = Store.GetSettingsAsync().GetAwaiter().GetResult();
        TorrentStream = new TorrentStreamService(initialSettings.TorrentCacheDirectory);
    }
}
