using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class TorrentServicesTests
{
    [Fact]
    public async Task SearchAsync_HandlesDirectMagnetAndInfoHash()
    {
        var svc = new TorrentIndexerService(new HttpClient());

        var fromHash = await svc.SearchAsync("0123456789abcdef0123456789abcdef01234567");
        Assert.Single(fromHash);
        Assert.StartsWith("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", fromHash[0].MagnetUri);

        var fromMagnet = await svc.SearchAsync("magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01&dn=Test.1080p");
        Assert.Single(fromMagnet);
        Assert.Equal("1080p", fromMagnet[0].Quality);
    }

    [Fact]
    public void ParseYtsAndApiBay_DeduplicatesFiltersByQualityAndRanksBySeeders()
    {
        var ytsJson = """
        {
          "data": {
            "movies": [
              {
                "title": "Inception",
                "year": 2010,
                "medium_cover_image": "https://yts.mx/assets/images/movies/inception.jpg",
                "torrents": [
                  { "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "quality": "1080p", "seeds": 250, "size_bytes": 2147483648, "size": "2.00 GB" },
                  { "hash": "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", "quality": "720p", "seeds": 120, "size_bytes": 1073741824, "size": "1.00 GB" }
                ]
              }
            ]
          }
        }
        """;

        var apiBayJson = """
        [
          { "id": "101", "name": "Inception.2010.2160p.4K.BluRay", "info_hash": "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", "seeders": "400", "size": "8589934592" },
          { "id": "102", "name": "Inception.2010.1080p.DUP", "info_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "seeders": "50", "size": "2147483648" }
        ]
        """;

        var combined = TorrentIndexerService.ParseYtsJson(ytsJson)
            .Concat(TorrentIndexerService.ParseApiBayJson(apiBayJson));

        var allRanked = TorrentIndexerService.FilterAndRank(combined, "all");
        Assert.Equal(3, allRanked.Count); // duplicate hash AAAA... removed
        Assert.Equal("2160p", allRanked[0].Quality);
        Assert.Equal(400, allRanked[0].Seeders);

        var only1080 = TorrentIndexerService.FilterAndRank(combined, "1080p");
        Assert.Single(only1080);
        Assert.Equal("YTS", only1080[0].Provider);
    }

    [Fact]
    public async Task TorrentStreamService_ManagesAndClearsCacheDirectory()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"mv-tcache-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            await using var svc = new TorrentStreamService(tempDir);
            var dummyFile = Path.Combine(tempDir, "sample.bin");
            await File.WriteAllBytesAsync(dummyFile, new byte[4096]);

            var before = svc.GetCacheInfo();
            Assert.Equal(1, before.FileCount);
            Assert.Equal(4096, before.TotalBytes);

            await svc.ClearCacheAsync();

            var after = svc.GetCacheInfo();
            Assert.Equal(0, after.FileCount);
            Assert.Equal(0, after.TotalBytes);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }
}
