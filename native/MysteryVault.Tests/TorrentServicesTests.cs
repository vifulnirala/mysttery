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

    [Fact]
    public void TryParseRangeHeader_HandlesOpenExplicitAndSuffixRanges()
    {
        const long total = 20_000_000;

        Assert.True(TorrentStreamService.TryParseRangeHeader("bytes=0-", total, out var s1, out var e1));
        Assert.Equal(0, s1);
        Assert.Equal(TorrentStreamService.MaxRangeChunkBytes - 1, e1);

        Assert.True(TorrentStreamService.TryParseRangeHeader("bytes=100-500", total, out var s2, out var e2));
        Assert.Equal(100, s2);
        Assert.Equal(500, e2);

        // Suffix range (last 65536 bytes — used by Windows Media Foundation for MP4 moov atom probes).
        Assert.True(TorrentStreamService.TryParseRangeHeader("bytes=-65536", total, out var s3, out var e3));
        Assert.Equal(total - 65536, s3);
        Assert.Equal(total - 1, e3);

        Assert.False(TorrentStreamService.TryParseRangeHeader(null, total, out _, out _));
    }
}
