using System.Text.Json.Serialization;

namespace MysteryVault.Core.Models;

public sealed record MediaItem
{
    [JsonPropertyName("tmdbId")]
    public string TmdbId { get; init; } = string.Empty;

    [JsonPropertyName("mediaType")]
    public string MediaType { get; init; } = "movie"; // "movie" | "tv"

    [JsonPropertyName("title")]
    public string Title { get; init; } = "Untitled";

    [JsonPropertyName("year")]
    public string Year { get; init; } = string.Empty;

    [JsonPropertyName("releaseDate")]
    public string ReleaseDate { get; init; } = string.Empty;

    [JsonPropertyName("overview")]
    public string Overview { get; init; } = string.Empty;

    [JsonPropertyName("posterUrl")]
    public string? PosterUrl { get; init; }

    [JsonPropertyName("backdropUrl")]
    public string? BackdropUrl { get; init; }

    [JsonPropertyName("rating")]
    public double? Rating { get; init; }

    [JsonPropertyName("genreIds")]
    public IReadOnlyList<int> GenreIds { get; init; } = Array.Empty<int>();

    [JsonPropertyName("isAnime")]
    public bool IsAnime { get; init; }

    public string Key => $"{MediaType}:{TmdbId}";
}

public sealed record TitleDetails
{
    [JsonPropertyName("tmdbId")]
    public string TmdbId { get; init; } = string.Empty;

    [JsonPropertyName("mediaType")]
    public string MediaType { get; init; } = "movie";

    [JsonPropertyName("title")]
    public string Title { get; init; } = "Untitled";

    [JsonPropertyName("tagline")]
    public string Tagline { get; init; } = string.Empty;

    [JsonPropertyName("overview")]
    public string Overview { get; init; } = string.Empty;

    [JsonPropertyName("year")]
    public string Year { get; init; } = string.Empty;

    [JsonPropertyName("releaseDate")]
    public string ReleaseDate { get; init; } = string.Empty;

    [JsonPropertyName("runtimeMinutes")]
    public int? RuntimeMinutes { get; init; }

    [JsonPropertyName("rating")]
    public double? Rating { get; init; }

    [JsonPropertyName("posterUrl")]
    public string? PosterUrl { get; init; }

    [JsonPropertyName("backdropUrl")]
    public string? BackdropUrl { get; init; }

    [JsonPropertyName("genres")]
    public IReadOnlyList<string> Genres { get; init; } = Array.Empty<string>();

    [JsonPropertyName("genreIds")]
    public IReadOnlyList<int> GenreIds { get; init; } = Array.Empty<int>();

    [JsonPropertyName("isAnime")]
    public bool IsAnime { get; init; }

    [JsonPropertyName("seasons")]
    public IReadOnlyList<SeasonInfo> Seasons { get; init; } = Array.Empty<SeasonInfo>();
}

public sealed record SeasonInfo
{
    [JsonPropertyName("seasonNumber")]
    public int SeasonNumber { get; init; }

    [JsonPropertyName("name")]
    public string Name { get; init; } = string.Empty;

    [JsonPropertyName("episodeCount")]
    public int EpisodeCount { get; init; }

    [JsonPropertyName("airDate")]
    public string AirDate { get; init; } = string.Empty;

    public override string ToString() => string.IsNullOrWhiteSpace(Name) ? $"Season {SeasonNumber}" : Name;
}

public sealed record EpisodeInfo
{
    [JsonPropertyName("seasonNumber")]
    public int SeasonNumber { get; init; }

    [JsonPropertyName("episodeNumber")]
    public int EpisodeNumber { get; init; }

    [JsonPropertyName("name")]
    public string Name { get; init; } = string.Empty;

    [JsonPropertyName("overview")]
    public string Overview { get; init; } = string.Empty;

    [JsonPropertyName("airDate")]
    public string AirDate { get; init; } = string.Empty;

    [JsonPropertyName("runtimeMinutes")]
    public int? RuntimeMinutes { get; init; }

    public override string ToString() =>
        string.IsNullOrWhiteSpace(Name)
            ? $"Episode {EpisodeNumber}"
            : $"E{EpisodeNumber}: {Name}";
}

public sealed record RecommendationItem
{
    public MediaItem Item { get; init; } = new();
    public double Score { get; init; }
    public bool FromCurrentTitle { get; init; }
    public bool FromWatchHistory { get; init; }
}
