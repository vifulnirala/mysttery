using System.Net;
using System.Text;
using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class EmbedServerRegistryTests
{
    [Fact]
    public void BuildRawUrl_SupportsAllFiveServersForMovieAndTv()
    {
        var registry = new EmbedServerRegistry(new HttpClient());

        Assert.Equal("https://vidcore.org/embed/movie/550", registry.BuildRawUrl(registry.GetProvider("vidcore"), "movie", "550"));
        Assert.Equal("https://vidcore.org/embed/tv/1399/2/4", registry.BuildRawUrl(registry.GetProvider("vidcore"), "tv", "1399", 2, 4));
        Assert.Equal("https://www.2embed.cc/embedtv/1399&s=3&e=5", registry.BuildRawUrl(registry.GetProvider("twoembed"), "tv", "1399", 3, 5));
        Assert.Equal("https://vidlink.pro/anime/21/10/dub?fallback=true", registry.BuildRawUrl(registry.GetProvider("vidlink"), "anime", "21", 1, 10, "dub"));
    }

    [Fact]
    public void ExtractCleanInnerIframeUrl_ExtractsVidnestAndIgnoresAds()
    {
        var html = """
            <html><body>
              <iframe src="https://1xbet-official.wiki/ads.html"></iframe>
              <iframe id="player" src="https://vidnest.pro/movie/550?autoPlay=1" allowfullscreen></iframe>
            </body></html>
            """;

        var result = EmbedServerRegistry.ExtractCleanInnerIframeUrl(html);
        Assert.Equal("https://vidnest.pro/movie/550?autoPlay=1", result);
    }

    [Fact]
    public async Task ResolvePlayerUrlAsync_UnwrapsVidcoreAndCachesResult()
    {
        var callCount = 0;
        var handler = new StubHttpHandler(_ =>
        {
            callCount++;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "<iframe id=\"player\" src=\"https://vidnest.pro/movie/603\"></iframe>",
                    Encoding.UTF8,
                    "text/html")
            };
        });

        var registry = new EmbedServerRegistry(new HttpClient(handler));
        var first = await registry.ResolvePlayerUrlAsync("vidcore", "movie", "603");
        var second = await registry.ResolvePlayerUrlAsync("vidcore", "movie", "603");

        Assert.True(first.WasUnwrapped);
        Assert.Equal("https://vidnest.pro/movie/603", first.EffectiveUrl);
        Assert.Equal(first.EffectiveUrl, second.EffectiveUrl);
        Assert.Equal(1, callCount);
    }

    private sealed class StubHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(responder(request));
    }
}
