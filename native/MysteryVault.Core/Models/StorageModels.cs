using System.Text.Json.Serialization;

namespace MysteryVault.Core.Models;

public sealed record WatchlistEntry
{
    [JsonPropertyName("tmdbId")]
    public string TmdbId { get; init; } = string.Empty;

    [JsonPropertyName("mediaType")]
    public string MediaType { get; init; } = "movie";

    [JsonPropertyName("title")]
    public string Title { get; init; } = string.Empty;

    [JsonPropertyName("year")]
    public string Year { get; init; } = string.Empty;

    [JsonPropertyName("posterUrl")]
    public string? PosterUrl { get; init; }

    [JsonPropertyName("rating")]
    public double? Rating { get; init; }

    [JsonPropertyName("genreIds")]
    public IReadOnlyList<int> GenreIds { get; init; } = Array.Empty<int>();

    [JsonPropertyName("addedAt")]
    public long AddedAt { get; init; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

public sealed record ContinueWatchingEntry
{
    [JsonPropertyName("tmdbId")]
    public string TmdbId { get; init; } = string.Empty;

    [JsonPropertyName("mediaType")]
    public string MediaType { get; init; } = "movie";

    [JsonPropertyName("title")]
    public string Title { get; init; } = string.Empty;

    [JsonPropertyName("year")]
    public string Year { get; init; } = string.Empty;

    [JsonPropertyName("posterUrl")]
    public string? PosterUrl { get; init; }

    [JsonPropertyName("season")]
    public int? Season { get; init; }

    [JsonPropertyName("episode")]
    public int? Episode { get; init; }

    [JsonPropertyName("serverId")]
    public string? ServerId { get; init; }

    [JsonPropertyName("updatedAt")]
    public long UpdatedAt { get; init; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

public sealed record SecretWatchHistoryEntry
{
    [JsonPropertyName("tmdbId")]
    public string TmdbId { get; init; } = string.Empty;

    [JsonPropertyName("mediaType")]
    public string MediaType { get; init; } = "movie";

    [JsonPropertyName("title")]
    public string Title { get; init; } = string.Empty;

    [JsonPropertyName("genreIds")]
    public IReadOnlyList<int> GenreIds { get; init; } = Array.Empty<int>();

    [JsonPropertyName("isAnime")]
    public bool IsAnime { get; init; }

    [JsonPropertyName("watchCount")]
    public int WatchCount { get; init; } = 1;

    [JsonPropertyName("watchedAt")]
    public long WatchedAt { get; init; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

public sealed record AppSettings
{
    [JsonPropertyName("theme")]
    public string Theme { get; init; } = "system"; // "system" | "dark" | "light"

    [JsonPropertyName("dohEnabled")]
    public bool DohEnabled { get; init; } = true;

    [JsonPropertyName("dohServerUrl")]
    public string DohServerUrl { get; init; } = "https://dns.adguard-dns.com/dns-query";

    [JsonPropertyName("defaultEmbedServerId")]
    public string DefaultEmbedServerId { get; init; } = "vidcore";

    [JsonPropertyName("torrentCacheDirectory")]
    public string? TorrentCacheDirectory { get; init; }
}
