using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class RecommendationEngineTests
{
    [Fact]
    public void ScoreCandidates_DemotesAlreadyWatchedAndFiltersFutureMovies()
    {
        var today = new DateOnly(2026, 12, 30);
        var watchedItem = new MediaItem
        {
            TmdbId = "100",
            MediaType = "movie",
            Title = "Already Watched",
            ReleaseDate = "2024-05-01",
            PosterUrl = "https://image.tmdb.org/t/p/w185/w.jpg",
            Rating = 8.0,
            GenreIds = new[] { 9648, 53 }
        };
        var freshItem = new MediaItem
        {
            TmdbId = "101",
            MediaType = "movie",
            Title = "Fresh Mystery",
            ReleaseDate = "2025-01-10",
            PosterUrl = "https://image.tmdb.org/t/p/w185/f.jpg",
            Rating = 8.0,
            GenreIds = new[] { 9648, 53 }
        };
        var unreleasedMovie = new MediaItem
        {
            TmdbId = "102",
            MediaType = "movie",
            Title = "Unreleased 2027",
            ReleaseDate = "2027-06-15",
            PosterUrl = "https://image.tmdb.org/t/p/w185/u.jpg",
            Rating = 9.0,
            GenreIds = new[] { 9648 }
        };

        var batches = new (string Kind, IReadOnlyList<MediaItem> Items)[]
        {
            ("curRec", new[] { watchedItem, freshItem, unreleasedMovie })
        };

        var results = RecommendationEngine.ScoreCandidates(
            batches,
            curTmdbId: "999",
            curType: "movie",
            curIsAnime: false,
            curGenreSet: new HashSet<int> { 9648, 53 },
            genreAffinity: new Dictionary<int, double> { [9648] = 2.5 },
            watchedKeys: new HashSet<string> { "movie:100" },
            animePref: 0.0,
            today: today);

        Assert.Equal(2, results.Count);
        Assert.Equal("101", results[0].Item.TmdbId);
        Assert.Equal("100", results[1].Item.TmdbId);
        Assert.True(results[0].Score > results[1].Score);
    }

    [Fact]
    public void BuildHistoryProfile_AppliesExponentialDecayAndLimitsSeeds()
    {
        var history = new List<SecretWatchHistoryEntry>
        {
            new() { TmdbId = "1", MediaType = "tv", GenreIds = new[] { 9648 }, WatchCount = 3 },
            new() { TmdbId = "2", MediaType = "movie", GenreIds = new[] { 28 }, WatchCount = 1 },
            new() { TmdbId = "3", MediaType = "tv", GenreIds = new[] { 16 }, IsAnime = true, WatchCount = 1 },
            new() { TmdbId = "4", MediaType = "movie", GenreIds = new[] { 35 }, WatchCount = 1 }
        };

        var profile = RecommendationEngine.BuildHistoryProfile(history, curType: "movie", curTmdbId: "550");

        Assert.Equal(2, profile.HistorySeeds.Count); // max 2 seeds when current title is present
        Assert.True(profile.GenreAffinity[9648] > profile.GenreAffinity[28]);
        Assert.Equal(1, profile.AnimeCount);
        Assert.Contains("tv:1", profile.WatchedKeys);
    }
}
