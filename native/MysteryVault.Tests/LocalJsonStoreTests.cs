using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class LocalJsonStoreTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"mv-test-{Guid.NewGuid():N}");

    [Fact]
    public async Task RecordSecretWatchAsync_CapsAt50AndIncrementsRepeatWatchCount()
    {
        var store = new LocalJsonStore(_tempDir);

        for (var i = 1; i <= 55; i++)
        {
            await store.RecordSecretWatchAsync(new SecretWatchHistoryEntry
            {
                TmdbId = i.ToString(),
                MediaType = "movie",
                Title = $"Movie {i}",
                GenreIds = new[] { 9648 }
            });
        }

        var afterCap = await store.GetSecretHistoryAsync();
        Assert.Equal(50, afterCap.Count);
        Assert.Equal("55", afterCap[0].TmdbId);

        // Rewatch item 50 -> moves to front with WatchCount == 2.
        var afterRewatch = await store.RecordSecretWatchAsync(new SecretWatchHistoryEntry
        {
            TmdbId = "50",
            MediaType = "movie",
            Title = "Movie 50",
            GenreIds = new[] { 9648 }
        });

        Assert.Equal(50, afterRewatch.Count);
        Assert.Equal("50", afterRewatch[0].TmdbId);
        Assert.Equal(2, afterRewatch[0].WatchCount);
    }

    [Fact]
    public async Task SettingsAndWatchlist_PersistAtomically()
    {
        var store = new LocalJsonStore(_tempDir);

        await store.SaveSettingsAsync(new AppSettings { Theme = "dark", DohEnabled = true, DefaultEmbedServerId = "vidlink" });
        var loaded = await store.GetSettingsAsync();

        Assert.Equal("dark", loaded.Theme);
        Assert.True(loaded.DohEnabled);
        Assert.Equal("vidlink", loaded.DefaultEmbedServerId);

        await store.SaveWatchlistAsync(new[]
        {
            new WatchlistEntry { TmdbId = "550", MediaType = "movie", Title = "Fight Club", Year = "1999" }
        });
        var wl = await store.GetWatchlistAsync();
        Assert.Single(wl);
        Assert.Equal("Fight Club", wl[0].Title);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
    }
}
