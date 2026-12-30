using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Text.Json;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public interface ITmdbClient
{
    Task<IReadOnlyList<MediaItem>> GetTrendingAsync(string mediaType = "all", string timeWindow = "week", CancellationToken ct = default);
    Task<IReadOnlyList<MediaItem>> DiscoverAsync(string mediaType, int? genreId = null, string sortBy = "popularity.desc", CancellationToken ct = default);
    Task<IReadOnlyList<MediaItem>> SearchAsync(string query, string mediaTypeFilter = "all", CancellationToken ct = default);
    Task<TitleDetails?> GetTitleDetailsAsync(string mediaType, string tmdbId, CancellationToken ct = default);
    Task<IReadOnlyList<SeasonInfo>> GetReleasedSeasonsAsync(string tmdbId, DateOnly? todayOverride = null, CancellationToken ct = default);
    Task<IReadOnlyList<EpisodeInfo>> GetReleasedEpisodesAsync(string tmdbId, int seasonNumber, DateOnly? todayOverride = null, CancellationToken ct = default);
    Task<IReadOnlyList<MediaItem>> GetRecommendationsAsync(string mediaType, string tmdbId, CancellationToken ct = default);
    Task<IReadOnlyList<MediaItem>> GetSimilarAsync(string mediaType, string tmdbId, CancellationToken ct = default);
}

public sealed class TmdbClient : ITmdbClient
{
    private const string BaseApiUrl = "https://api.themoviedb.org/3";
    private const string PosterBaseUrl = "https://image.tmdb.org/t/p/w185";
    private const string BackdropBaseUrl = "https://image.tmdb.org/t/p/w780";

    private readonly HttpClient _http;
    private readonly string _bearerToken;
    private readonly ConcurrentDictionary<string, (DateTimeOffset ExpiresAt, object Value)> _cache = new();

    public TmdbClient(HttpClient httpClient, string bearerToken)
    {
        _http = httpClient;
        _bearerToken = bearerToken ?? string.Empty;
    }

    public bool IsConfigured => !string.IsNullOrWhiteSpace(_bearerToken);

    public Task<IReadOnlyList<MediaItem>> GetTrendingAsync(string mediaType = "all", string timeWindow = "week", CancellationToken ct = default)
    {
        var type = mediaType is "movie" or "tv" ? mediaType : "all";
        var window = timeWindow == "day" ? "day" : "week";
        var url = $"{BaseApiUrl}/trending/{type}/{window}?language=en-US";
        return FetchMediaListAsync(url, fallbackType: type == "all" ? "movie" : type, ttl: TimeSpan.FromMinutes(15), ct);
    }

    public Task<IReadOnlyList<MediaItem>> DiscoverAsync(string mediaType, int? genreId = null, string sortBy = "popularity.desc", CancellationToken ct = default)
    {
        var type = mediaType == "tv" ? "tv" : "movie";
        var genrePart = genreId is > 0 ? $"&with_genres={genreId.Value}" : string.Empty;
        var url = $"{BaseApiUrl}/discover/{type}?sort_by={Uri.EscapeDataString(sortBy)}&include_adult=false&language=en-US&page=1{genrePart}";
        return FetchMediaListAsync(url, fallbackType: type, ttl: TimeSpan.FromMinutes(15), ct);
    }

    public async Task<IReadOnlyList<MediaItem>> SearchAsync(string query, string mediaTypeFilter = "all", CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(query) || !IsConfigured)
            return Array.Empty<MediaItem>();

        var filter = mediaTypeFilter is "movie" or "tv" ? mediaTypeFilter : "multi";
        var url = $"{BaseApiUrl}/search/{filter}?query={Uri.EscapeDataString(query.Trim())}&include_adult=false&language=en-US&page=1";
        var items = await FetchMediaListAsync(url, fallbackType: filter == "multi" ? "movie" : filter, ttl: TimeSpan.FromMinutes(5), ct);

        if (mediaTypeFilter is "movie" or "tv")
        {
            return items.Where(i => string.Equals(i.MediaType, mediaTypeFilter, StringComparison.OrdinalIgnoreCase)).ToList();
        }

        return items;
    }

    public async Task<TitleDetails?> GetTitleDetailsAsync(string mediaType, string tmdbId, CancellationToken ct = default)
    {
        if (!IsConfigured || string.IsNullOrWhiteSpace(tmdbId))
            return null;

        var type = mediaType == "tv" ? "tv" : "movie";
        var cacheKey = $"details:{type}:{tmdbId}";
        if (TryGetCached<TitleDetails>(cacheKey, out var cached))
            return cached;

        using var doc = await SendJsonAsync($"{BaseApiUrl}/{type}/{Uri.EscapeDataString(tmdbId)}?language=en-US", ct);
        if (doc is null)
            return null;

        var root = doc.RootElement;
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var title = type == "movie"
            ? GetString(root, "title") ?? GetString(root, "original_title") ?? "Untitled"
            : GetString(root, "name") ?? GetString(root, "original_name") ?? "Untitled";
        var releaseDate = type == "movie"
            ? GetString(root, "release_date") ?? string.Empty
            : GetString(root, "first_air_date") ?? string.Empty;

        var genres = new List<string>();
        var genreIds = new List<int>();
        if (root.TryGetProperty("genres", out var genresEl) && genresEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var g in genresEl.EnumerateArray())
            {
                if (g.TryGetProperty("id", out var gid) && gid.TryGetInt32(out var idVal))
                    genreIds.Add(idVal);
                var gname = GetString(g, "name");
                if (!string.IsNullOrWhiteSpace(gname))
                    genres.Add(gname);
            }
        }

        int? runtime = null;
        if (type == "movie" && root.TryGetProperty("runtime", out var rt) && rt.TryGetInt32(out var rtVal) && rtVal > 0)
        {
            runtime = rtVal;
        }
        else if (type == "tv" && root.TryGetProperty("episode_run_time", out var ert) && ert.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in ert.EnumerateArray())
            {
                if (item.TryGetInt32(out var val) && val > 0)
                {
                    runtime = val;
                    break;
                }
            }
        }

        var seasons = type == "tv" ? ParseReleasedSeasons(root, today) : Array.Empty<SeasonInfo>();
        var details = new TitleDetails
        {
            TmdbId = tmdbId,
            MediaType = type,
            Title = title,
            Tagline = GetString(root, "tagline") ?? string.Empty,
            Overview = GetString(root, "overview") ?? string.Empty,
            ReleaseDate = releaseDate,
            Year = releaseDate.Length >= 4 ? releaseDate[..4] : string.Empty,
            RuntimeMinutes = runtime,
            Rating = GetRoundedRating(root),
            PosterUrl = BuildImageUrl(PosterBaseUrl, GetString(root, "poster_path")),
            BackdropUrl = BuildImageUrl(BackdropBaseUrl, GetString(root, "backdrop_path")),
            Genres = genres,
            GenreIds = genreIds,
            IsAnime = IsAnimeElement(root, genreIds),
            Seasons = seasons
        };

        SetCached(cacheKey, details, TimeSpan.FromMinutes(15));
        return details;
    }

    public async Task<IReadOnlyList<SeasonInfo>> GetReleasedSeasonsAsync(string tmdbId, DateOnly? todayOverride = null, CancellationToken ct = default)
    {
        if (!IsConfigured || string.IsNullOrWhiteSpace(tmdbId))
            return Array.Empty<SeasonInfo>();

        var today = todayOverride ?? DateOnly.FromDateTime(DateTime.UtcNow);
        var cacheKey = $"seasons:{tmdbId}:{today:yyyy-MM-dd}";
        if (TryGetCached<IReadOnlyList<SeasonInfo>>(cacheKey, out var cached))
            return cached;

        using var doc = await SendJsonAsync($"{BaseApiUrl}/tv/{Uri.EscapeDataString(tmdbId)}?language=en-US", ct);
        if (doc is null)
            return Array.Empty<SeasonInfo>();

        var seasons = ParseReleasedSeasons(doc.RootElement, today);
        SetCached(cacheKey, seasons, TimeSpan.FromMinutes(15));
        return seasons;
    }

    public async Task<IReadOnlyList<EpisodeInfo>> GetReleasedEpisodesAsync(string tmdbId, int seasonNumber, DateOnly? todayOverride = null, CancellationToken ct = default)
    {
        if (!IsConfigured || string.IsNullOrWhiteSpace(tmdbId) || seasonNumber <= 0)
            return Array.Empty<EpisodeInfo>();

        var today = todayOverride ?? DateOnly.FromDateTime(DateTime.UtcNow);
        var cacheKey = $"episodes:{tmdbId}:s{seasonNumber}:{today:yyyy-MM-dd}";
        if (TryGetCached<IReadOnlyList<EpisodeInfo>>(cacheKey, out var cached))
            return cached;

        using var doc = await SendJsonAsync($"{BaseApiUrl}/tv/{Uri.EscapeDataString(tmdbId)}/season/{seasonNumber}?language=en-US", ct);
        if (doc is null)
            return Array.Empty<EpisodeInfo>();

        var episodes = ParseReleasedEpisodes(doc.RootElement, seasonNumber, today);
        SetCached(cacheKey, episodes, TimeSpan.FromMinutes(15));
        return episodes;
    }

    public Task<IReadOnlyList<MediaItem>> GetRecommendationsAsync(string mediaType, string tmdbId, CancellationToken ct = default)
    {
        var type = mediaType == "tv" ? "tv" : "movie";
        return FetchMediaListAsync($"{BaseApiUrl}/{type}/{Uri.EscapeDataString(tmdbId)}/recommendations?language=en-US&page=1", type, TimeSpan.FromMinutes(15), ct);
    }

    public Task<IReadOnlyList<MediaItem>> GetSimilarAsync(string mediaType, string tmdbId, CancellationToken ct = default)
    {
        var type = mediaType == "tv" ? "tv" : "movie";
        return FetchMediaListAsync($"{BaseApiUrl}/{type}/{Uri.EscapeDataString(tmdbId)}/similar?language=en-US&page=1", type, TimeSpan.FromMinutes(15), ct);
    }

    public static IReadOnlyList<SeasonInfo> ParseReleasedSeasons(JsonElement tvRoot, DateOnly today)
    {
        if (!tvRoot.TryGetProperty("seasons", out var seasonsEl) || seasonsEl.ValueKind != JsonValueKind.Array)
            return Array.Empty<SeasonInfo>();

        var list = new List<SeasonInfo>();
        foreach (var s in seasonsEl.EnumerateArray())
        {
            if (!s.TryGetProperty("season_number", out var snEl) || !snEl.TryGetInt32(out var sn) || sn <= 0)
                continue;

            var episodeCount = s.TryGetProperty("episode_count", out var ecEl) && ecEl.TryGetInt32(out var ec) ? ec : 0;
            if (episodeCount <= 0)
                continue;

            var airDate = GetString(s, "air_date") ?? string.Empty;
            if (!IsReleasedOnOrBefore(airDate, today))
                continue;

            list.Add(new SeasonInfo
            {
                SeasonNumber = sn,
                Name = GetString(s, "name") ?? $"Season {sn}",
                EpisodeCount = episodeCount,
                AirDate = airDate
            });
        }

        return list.OrderBy(x => x.SeasonNumber).ToList();
    }

    public static IReadOnlyList<EpisodeInfo> ParseReleasedEpisodes(JsonElement seasonRoot, int seasonNumber, DateOnly today)
    {
        if (!seasonRoot.TryGetProperty("episodes", out var epsEl) || epsEl.ValueKind != JsonValueKind.Array)
            return Array.Empty<EpisodeInfo>();

        var list = new List<EpisodeInfo>();
        foreach (var ep in epsEl.EnumerateArray())
        {
            if (!ep.TryGetProperty("episode_number", out var enEl) || !enEl.TryGetInt32(out var en) || en <= 0)
                continue;

            var airDate = GetString(ep, "air_date") ?? string.Empty;
            if (!IsReleasedOnOrBefore(airDate, today))
                continue;

            int? runtime = ep.TryGetProperty("runtime", out var rtEl) && rtEl.TryGetInt32(out var rt) && rt > 0 ? rt : null;
            list.Add(new EpisodeInfo
            {
                SeasonNumber = seasonNumber,
                EpisodeNumber = en,
                Name = GetString(ep, "name") ?? $"Episode {en}",
                Overview = GetString(ep, "overview") ?? string.Empty,
                AirDate = airDate,
                RuntimeMinutes = runtime
            });
        }

        return list.OrderBy(x => x.EpisodeNumber).ToList();
    }

    public static bool IsReleasedOnOrBefore(string? isoDate, DateOnly today)
    {
        if (string.IsNullOrWhiteSpace(isoDate))
            return false;

        return DateOnly.TryParseExact(isoDate.Trim(), "yyyy-MM-dd", out var parsed) && parsed <= today;
    }

    private async Task<IReadOnlyList<MediaItem>> FetchMediaListAsync(string url, string fallbackType, TimeSpan ttl, CancellationToken ct)
    {
        if (!IsConfigured)
            return Array.Empty<MediaItem>();

        if (TryGetCached<IReadOnlyList<MediaItem>>(url, out var cached))
            return cached;

        using var doc = await SendJsonAsync(url, ct);
        if (doc is null || !doc.RootElement.TryGetProperty("results", out var resultsEl) || resultsEl.ValueKind != JsonValueKind.Array)
            return Array.Empty<MediaItem>();

        var list = new List<MediaItem>();
        foreach (var raw in resultsEl.EnumerateArray())
        {
            var mType = GetString(raw, "media_type");
            if (mType is not ("movie" or "tv"))
                mType = fallbackType;

            if (!raw.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.Number)
                continue;

            var idStr = idEl.GetInt64().ToString();
            var releaseDate = mType == "movie"
                ? GetString(raw, "release_date") ?? string.Empty
                : GetString(raw, "first_air_date") ?? string.Empty;

            var genreIds = new List<int>();
            if (raw.TryGetProperty("genre_ids", out var gidsEl) && gidsEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var g in gidsEl.EnumerateArray())
                {
                    if (g.TryGetInt32(out var gid) && gid > 0)
                        genreIds.Add(gid);
                }
            }

            var title = mType == "movie"
                ? GetString(raw, "title") ?? GetString(raw, "original_title") ?? "Untitled"
                : GetString(raw, "name") ?? GetString(raw, "original_name") ?? "Untitled";

            list.Add(new MediaItem
            {
                TmdbId = idStr,
                MediaType = mType,
                Title = title,
                ReleaseDate = releaseDate,
                Year = releaseDate.Length >= 4 ? releaseDate[..4] : string.Empty,
                Overview = GetString(raw, "overview") ?? string.Empty,
                PosterUrl = BuildImageUrl(PosterBaseUrl, GetString(raw, "poster_path")),
                BackdropUrl = BuildImageUrl(BackdropBaseUrl, GetString(raw, "backdrop_path")),
                Rating = GetRoundedRating(raw),
                GenreIds = genreIds,
                IsAnime = IsAnimeElement(raw, genreIds)
            });
        }

        SetCached(url, list, ttl);
        return list;
    }

    private async Task<JsonDocument?> SendJsonAsync(string url, CancellationToken ct)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _bearerToken);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!resp.IsSuccessStatusCode)
                return null;

            await using var stream = await resp.Content.ReadAsStreamAsync(ct);
            return await JsonDocument.ParseAsync(stream, cancellationToken: ct);
        }
        catch
        {
            return null;
        }
    }

    private bool TryGetCached<T>(string key, out T value)
    {
        if (_cache.TryGetValue(key, out var entry) && entry.ExpiresAt > DateTimeOffset.UtcNow && entry.Value is T typed)
        {
            value = typed;
            return true;
        }

        value = default!;
        return false;
    }

    private void SetCached(string key, object value, TimeSpan ttl)
    {
        _cache[key] = (DateTimeOffset.UtcNow.Add(ttl), value);
    }

    private static string? GetString(JsonElement el, string prop)
    {
        return el.TryGetProperty(prop, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
    }

    private static double? GetRoundedRating(JsonElement el)
    {
        if (el.TryGetProperty("vote_average", out var va) && va.TryGetDouble(out var d) && double.IsFinite(d))
            return Math.Round(d, 1);
        return null;
    }

    private static string? BuildImageUrl(string baseUrl, string? path)
    {
        return string.IsNullOrWhiteSpace(path) ? null : $"{baseUrl}{path}";
    }

    private static bool IsAnimeElement(JsonElement el, IReadOnlyList<int> genreIds)
    {
        if (!genreIds.Contains(16))
            return false;

        var origLang = GetString(el, "original_language");
        if (string.Equals(origLang, "ja", StringComparison.OrdinalIgnoreCase))
            return true;

        if (el.TryGetProperty("origin_country", out var countries) && countries.ValueKind == JsonValueKind.Array)
        {
            foreach (var c in countries.EnumerateArray())
            {
                if (c.ValueKind == JsonValueKind.String && string.Equals(c.GetString(), "JP", StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }

        return false;
    }
}
