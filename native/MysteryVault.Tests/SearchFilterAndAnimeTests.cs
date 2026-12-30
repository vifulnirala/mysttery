using MysteryVault.Core.Models;
using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class SearchFilterAndAnimeTests
{
    [Fact]
    public void SearchFilterEngine_AppliesTypeGenreAndTimeRangeFilters()
    {
        var items = new[]
        {
            new MediaItem { TmdbId = "1", MediaType = "movie", Title = "Recent Mystery", Year = "2026", GenreIds = new[] { 9648 } },
            new MediaItem { TmdbId = "2", MediaType = "tv", Title = "Sci-Fi Series", Year = "2022", GenreIds = new[] { 10765 } },
            new MediaItem { TmdbId = "3", MediaType = "movie", Title = "Classic Noir", Year = "1974", GenreIds = new[] { 9648, 80 } },
            new MediaItem { TmdbId = "4", MediaType = "anime", Title = "Steins;Gate", Year = "2011", GenreIds = new[] { 16 }, IsAnime = true }
        };

        var thisYearMystery = SearchFilterEngine.Apply(items, new SearchFilterCriteria("movie", "mystery", "this-year"), currentYearOverride: 2026);
        Assert.Single(thisYearMystery);
        Assert.Equal("1", thisYearMystery[0].TmdbId);

        var tvSciFi = SearchFilterEngine.Apply(items, new SearchFilterCriteria("tv", "sci-fi", "2020s"), currentYearOverride: 2026);
        Assert.Single(tvSciFi);
        Assert.Equal("2", tvSciFi[0].TmdbId);

        var classics = SearchFilterEngine.Apply(items, new SearchFilterCriteria("all", "all", "classic"), currentYearOverride: 2026);
        Assert.Single(classics);
        Assert.Equal("3", classics[0].TmdbId);

        var anime = SearchFilterEngine.Apply(items, new SearchFilterCriteria("anime", "all", "2010s"), currentYearOverride: 2026);
        Assert.Single(anime);
        Assert.Equal("4", anime[0].TmdbId);
    }

    [Fact]
    public void NormalizePosterUrl_ConvertsElectronRelativePathsAndRejectsInvalidUrls()
    {
        Assert.Equal(
            "https://image.tmdb.org/t/p/w185/abc.jpg",
            SearchFilterEngine.NormalizePosterUrl("/api/tmdb-image?path=%2Fabc.jpg&size=w185"));
        Assert.Equal(
            "https://image.tmdb.org/t/p/w185/xyz.jpg",
            SearchFilterEngine.NormalizePosterUrl("/xyz.jpg"));
        Assert.Null(SearchFilterEngine.NormalizePosterUrl(""));
        Assert.Null(SearchFilterEngine.NormalizePosterUrl("not-a-url"));
    }

    [Fact]
    public async Task LocalJsonStore_ReadsLegacyElectronWatchlistWithoutCrashing()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"mv-legacy-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var legacyJson = """
            [
              {
                "id": "tmdb:movie:550",
                "title": "Fight Club",
                "year": 1999,
                "posterUrl": "/api/tmdb-image?path=%2FpB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg",
                "rating": "8.4"
              }
            ]
            """;
            await File.WriteAllTextAsync(Path.Combine(dir, "watchlist.json"), legacyJson);

            var store = new LocalJsonStore(dir);
            var list = await store.GetWatchlistAsync();

            Assert.Single(list);
            Assert.Equal("550", list[0].TmdbId);
            Assert.Equal("movie", list[0].MediaType);
            Assert.Equal("1999", list[0].Year);
            Assert.Equal("https://image.tmdb.org/t/p/w185/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg", list[0].PosterUrl);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void AnimeSearchService_ParsesMalPrefixAndAniListFallback()
    {
        var malJson = """
        {
          "categories": [
            {
              "items": [
                {
                  "id": 9253,
                  "name": "Steins;Gate",
                  "image_url": "https://cdn.myanimelist.net/images/anime/5/73199.jpg",
                  "payload": { "aired": "Apr 6, 2011 to Sep 14, 2011", "score": "9.07" }
                }
              ]
            }
          ]
        }
        """;

        var malItems = AnimeSearchService.ParseMalPrefixJson(malJson);
        Assert.Single(malItems);
        Assert.Equal("9253", malItems[0].TmdbId);
        Assert.Equal("anime", malItems[0].MediaType);
        Assert.Equal("2011", malItems[0].Year);
        Assert.Equal(9.1, malItems[0].Rating);

        var aniListJson = """
        {
          "data": {
            "Page": {
              "media": [
                {
                  "idMal": 1535,
                  "title": { "english": "Death Note", "romaji": "Death Note" },
                  "seasonYear": 2006,
                  "averageScore": 84,
                  "description": "A notebook of death.",
                  "coverImage": { "large": "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx1535.jpg" }
                }
              ]
            }
          }
        }
        """;

        var alItems = AnimeSearchService.ParseAniListJson(aniListJson);
        Assert.Single(alItems);
        Assert.Equal("1535", alItems[0].TmdbId);
        Assert.Equal("Death Note", alItems[0].Title);
        Assert.Equal(8.4, alItems[0].Rating);
    }
}
