using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed record SearchFilterCriteria(
    string MediaType = "all",   // "all" | "movie" | "tv" | "anime"
    string Genre = "all",       // "all" | "action" | "adventure" | ...
    string TimeRange = "all");  // "all" | "this-year" | "last-2" | "last-5" | "2020s" | "2010s" | "2000s" | "1990s" | "classic"

public static class SearchFilterEngine
{
    public static readonly IReadOnlyDictionary<string, int[]> GenreSlugToTmdbIds =
        new Dictionary<string, int[]>(StringComparer.OrdinalIgnoreCase)
        {
            ["action"] = new[] { 28, 10759 },
            ["adventure"] = new[] { 12, 10759 },
            ["animation"] = new[] { 16 },
            ["comedy"] = new[] { 35 },
            ["crime"] = new[] { 80 },
            ["documentary"] = new[] { 99 },
            ["drama"] = new[] { 18 },
            ["family"] = new[] { 10751 },
            ["fantasy"] = new[] { 14, 10765 },
            ["horror"] = new[] { 27 },
            ["mystery"] = new[] { 9648 },
            ["romance"] = new[] { 10749 },
            ["sci-fi"] = new[] { 878, 10765 },
            ["thriller"] = new[] { 53, 9648 }
        };

    public static int? GetPrimaryDiscoverGenreId(string? genreSlug, string mediaType)
    {
        if (string.IsNullOrWhiteSpace(genreSlug) || string.Equals(genreSlug, "all", StringComparison.OrdinalIgnoreCase))
            return null;

        if (!GenreSlugToTmdbIds.TryGetValue(genreSlug.Trim(), out var ids) || ids.Length == 0)
            return null;

        if (string.Equals(mediaType, "tv", StringComparison.OrdinalIgnoreCase) && ids.Length > 1)
            return ids[1];

        return ids[0];
    }

    public static IReadOnlyList<MediaItem> Apply(
        IEnumerable<MediaItem> items,
        SearchFilterCriteria criteria,
        int? currentYearOverride = null)
    {
        var currentYear = currentYearOverride ?? DateTime.UtcNow.Year;
        var typeFilter = (criteria.MediaType ?? "all").Trim().ToLowerInvariant();
        var genreFilter = (criteria.Genre ?? "all").Trim().ToLowerInvariant();
        var timeFilter = (criteria.TimeRange ?? "all").Trim().ToLowerInvariant();

        GenreSlugToTmdbIds.TryGetValue(genreFilter, out var allowedGenreIds);

        return items.Where(item =>
        {
            if (typeFilter is "movie" or "tv" &&
                !string.Equals(item.MediaType, typeFilter, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (typeFilter == "anime" && !item.IsAnime &&
                !string.Equals(item.MediaType, "anime", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (allowedGenreIds is { Length: > 0 } &&
                item.GenreIds.Count > 0 &&
                !item.GenreIds.Any(g => allowedGenreIds.Contains(g)))
            {
                return false;
            }

            if (timeFilter != "all" && !MatchesTimeRange(item.Year, timeFilter, currentYear))
            {
                return false;
            }

            return true;
        }).ToList();
    }

    public static bool MatchesTimeRange(string? yearText, string timeRange, int currentYear)
    {
        if (string.IsNullOrWhiteSpace(timeRange) || timeRange == "all")
            return true;

        if (string.IsNullOrWhiteSpace(yearText) || yearText.Length < 4 || !int.TryParse(yearText[..4], out var year))
            return false;

        return timeRange switch
        {
            "this-year" => year == currentYear,
            "last-2" => year >= currentYear - 1 && year <= currentYear,
            "last-5" => year >= currentYear - 4 && year <= currentYear,
            "2020s" => year >= 2020 && year <= 2029,
            "2010s" => year >= 2010 && year <= 2019,
            "2000s" => year >= 2000 && year <= 2009,
            "1990s" => year >= 1990 && year <= 1999,
            "classic" => year < 1990,
            _ => true
        };
    }

    public static string? NormalizePosterUrl(string? rawUrl)
    {
        if (string.IsNullOrWhiteSpace(rawUrl))
            return null;

        var trimmed = rawUrl.Trim();

        // Convert legacy Electron relative TMDB proxy paths to direct TMDB CDN URLs.
        if (trimmed.StartsWith("/api/tmdb-image", StringComparison.OrdinalIgnoreCase))
        {
            var pathIdx = trimmed.IndexOf("path=", StringComparison.OrdinalIgnoreCase);
            if (pathIdx >= 0)
            {
                var rest = trimmed[(pathIdx + 5)..];
                var amp = rest.IndexOf('&');
                if (amp >= 0) rest = rest[..amp];
                var decoded = Uri.UnescapeDataString(rest);
                if (decoded.StartsWith('/'))
                    return $"https://image.tmdb.org/t/p/w185{decoded}";
            }
            return null;
        }

        if (trimmed.StartsWith('/') && !trimmed.StartsWith("//"))
            return $"https://image.tmdb.org/t/p/w185{trimmed}";

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) &&
            (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp))
        {
            return uri.ToString();
        }

        return null;
    }
}
