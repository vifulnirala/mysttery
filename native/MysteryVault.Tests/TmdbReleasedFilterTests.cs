using System.Text.Json;
using MysteryVault.Core.Services;
using Xunit;

namespace MysteryVault.Tests;

public sealed class TmdbReleasedFilterTests
{
    [Fact]
    public void ParseReleasedSeasons_ExcludesSpecialsZeroEpisodesAndFutureSeasons()
    {
        var json = """
        {
          "seasons": [
            { "season_number": 0, "name": "Specials", "episode_count": 5, "air_date": "2020-01-01" },
            { "season_number": 1, "name": "Season 1", "episode_count": 8, "air_date": "2022-05-01" },
            { "season_number": 2, "name": "Season 2", "episode_count": 0, "air_date": "2024-05-01" },
            { "season_number": 3, "name": "Season 3", "episode_count": 8, "air_date": "2027-03-01" },
            { "season_number": 4, "name": "Season 4", "episode_count": 8, "air_date": null }
          ]
        }
        """;

        using var doc = JsonDocument.Parse(json);
        var seasons = TmdbClient.ParseReleasedSeasons(doc.RootElement, new DateOnly(2026, 12, 30));

        Assert.Single(seasons);
        Assert.Equal(1, seasons[0].SeasonNumber);
        Assert.Equal("Season 1", seasons[0].Name);
    }

    [Fact]
    public void ParseReleasedEpisodes_ExcludesUnreleasedFutureEpisodes()
    {
        var json = """
        {
          "episodes": [
            { "episode_number": 1, "name": "Pilot", "air_date": "2026-12-20", "runtime": 48 },
            { "episode_number": 2, "name": "Today Ep", "air_date": "2026-12-30", "runtime": 52 },
            { "episode_number": 3, "name": "Next Week", "air_date": "2027-01-06", "runtime": 50 }
          ]
        }
        """;

        using var doc = JsonDocument.Parse(json);
        var episodes = TmdbClient.ParseReleasedEpisodes(doc.RootElement, seasonNumber: 1, today: new DateOnly(2026, 12, 30));

        Assert.Equal(2, episodes.Count);
        Assert.Equal(1, episodes[0].EpisodeNumber);
        Assert.Equal(2, episodes[1].EpisodeNumber);
    }
}
