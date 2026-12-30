using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class AdBlockEngineTests
{
    [Fact]
    public void EvaluateRequest_BlocksKnownAdHostsPathsDownloadsAndServiceWorkers()
    {
        var engine = new AdBlockEngine(new HttpClient());
        engine.LoadHostsFromText("ad.example-tracker.com\n# comment\nbad-pop.net");

        Assert.True(engine.EvaluateRequest("https://1xbet-official.wiki/promo").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://cdn.doubleclick.net/tag.js").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://sub.ad.example-tracker.com/pixel.gif").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://example.org/ads.html").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://example.org/sw.js").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://example.org/installer.exe").ShouldBlock);
        Assert.True(engine.EvaluateRequest("https://example.org/beacon", resourceType: "ping").ShouldBlock);
        Assert.True(engine.BlockedRequestCount >= 7);
    }

    [Fact]
    public void EvaluateRequest_PreservesMediaStreamsAndLocalhost()
    {
        var engine = new AdBlockEngine(new HttpClient());

        Assert.False(engine.EvaluateRequest("http://127.0.0.1:3000/api/health").ShouldBlock);
        Assert.False(engine.EvaluateRequest("https://cdn.vidnest.pro/hls/master.m3u8").ShouldBlock);
        Assert.False(engine.EvaluateRequest("https://cdn.vidnest.pro/seg001.ts").ShouldBlock);
        Assert.False(engine.EvaluateRequest("https://vidnest.pro/movie/550").ShouldBlock);
    }
}
