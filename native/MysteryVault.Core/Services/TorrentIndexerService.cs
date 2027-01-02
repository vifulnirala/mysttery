using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.RegularExpressions;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed partial class TorrentIndexerService
{
    private static readonly string[] DefaultTrackers =
    {
        "udp://tracker.opentrackr.org:1337/announce",
        "http://tracker.opentrackr.org:1337/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://tracker.openbittorrent.com:6969/announce",
        "udp://exodus.desync.com:6969/announce",
        "udp://open.demonii.com:1337/announce",
        "udp://tracker.dler.org:6969/announce",
        "udp://tracker.bittor.pw:1337/announce"
    };

    private static readonly string[] VideoExtensions = { ".mp4", ".mkv", ".webm", ".m4v", ".avi", ".mov" };

    private static readonly TimeSpan SearchCacheTtl = TimeSpan.FromMinutes(5);
    private readonly ConcurrentDictionary<string, (DateTimeOffset CachedAt, IReadOnlyList<TorrentSearchResult> Results)> _searchCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly HttpClient _http;

    public TorrentIndexerService(HttpClient httpClient)
    {
        _http = httpClient;
    }

    public static bool IsVideoFileName(string? fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName))
            return false;

        var ext = Path.GetExtension(fileName.Trim());
        return VideoExtensions.Any(v => v.Equals(ext, StringComparison.OrdinalIgnoreCase));
    }

    public async Task<IReadOnlyList<TorrentSearchResult>> SearchAsync(
        string query,
        string qualityFilter = "all",
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(query))
            return Array.Empty<TorrentSearchResult>();

        var trimmed = query.Trim();

        // Direct magnet URI or 40-char hex infohash.
        if (trimmed.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase) || InfoHashRegex().IsMatch(trimmed))
        {
            var magnet = trimmed.StartsWith("magnet:?", StringComparison.OrdinalIgnoreCase)
                ? trimmed
                : BuildMagnetLink(trimmed, "Direct Magnet Stream");

            return new[]
            {
                new TorrentSearchResult
                {
                    Title = $"Direct Magnet ({trimmed[..Math.Min(32, trimmed.Length)]}...)",
                    Year = "Direct",
                    Quality = DetectQuality(trimmed),
                    Seeders = 100,
                    SizeBytes = 0,
                    SizeLabel = "Stream",
                    MagnetUri = magnet,
                    Provider = "Direct Magnet"
                }
            };
        }

        if (_searchCache.TryGetValue(trimmed, out var cached) &&
            DateTimeOffset.UtcNow - cached.CachedAt < SearchCacheTtl)
        {
            return FilterAndRank(cached.Results, qualityFilter);
        }

        var ytsTask = SearchYtsAsync(trimmed, ct);
        var apiBayTask = SearchApiBayAsync(trimmed, ct);
        await Task.WhenAll(ytsTask, apiBayTask).ConfigureAwait(false);

        var combined = FilterAndRank(ytsTask.Result.Concat(apiBayTask.Result), "all");
        if (combined.Count > 0)
        {
            _searchCache[trimmed] = (DateTimeOffset.UtcNow, combined);
        }

        return FilterAndRank(combined, qualityFilter);
    }

    public static IReadOnlyList<TorrentSearchResult> FilterAndRank(
        IEnumerable<TorrentSearchResult> candidates,
        string qualityFilter = "all")
    {
        var qFilter = (qualityFilter ?? "all").Trim().ToLowerInvariant();
        var seenMagnets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var filtered = new List<TorrentSearchResult>();
        foreach (var item in candidates)
        {
            if (string.IsNullOrWhiteSpace(item.MagnetUri))
                continue;

            var dedupKey = ExtractInfoHash(item.MagnetUri) ?? item.MagnetUri;
            if (!seenMagnets.Add(dedupKey))
                continue;

            if (qFilter != "all" && !item.Quality.Contains(qFilter, StringComparison.OrdinalIgnoreCase))
                continue;

            filtered.Add(item);
        }

        return filtered
            .OrderByDescending(x => x.Seeders)
            .ThenByDescending(x => QualityRank(x.Quality))
            .Take(50)
            .ToList();
    }

    private async Task<IReadOnlyList<TorrentSearchResult>> SearchYtsAsync(string query, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromMilliseconds(3500));

        var encoded = Uri.EscapeDataString(query);
        var mirrors = new[]
        {
            $"https://yts.mx/api/v2/list_movies.json?query_term={encoded}&limit=30&sort_by=seeds",
            $"https://yts.lt/api/v2/list_movies.json?query_term={encoded}&limit=30&sort_by=seeds"
        };

        var tasks = mirrors.Select(u => FetchYtsMirrorAsync(u, cts.Token)).ToList();
        while (tasks.Count > 0)
        {
            var finished = await Task.WhenAny(tasks).ConfigureAwait(false);
            tasks.Remove(finished);
            var res = await finished.ConfigureAwait(false);
            if (res.Count > 0)
            {
                cts.Cancel();
                return res;
            }
        }

        return Array.Empty<TorrentSearchResult>();
    }

    private async Task<IReadOnlyList<TorrentSearchResult>> FetchYtsMirrorAsync(string url, CancellationToken ct)
    {
        try
        {
            using var resp = await _http.GetAsync(url, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return Array.Empty<TorrentSearchResult>();

            var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            return ParseYtsJson(json);
        }
        catch
        {
            return Array.Empty<TorrentSearchResult>();
        }
    }

    private async Task<IReadOnlyList<TorrentSearchResult>> SearchApiBayAsync(string query, CancellationToken ct)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromMilliseconds(3500));

            var url = $"https://apibay.org/q.php?q={Uri.EscapeDataString(query)}&cat=200";
            using var resp = await _http.GetAsync(url, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return Array.Empty<TorrentSearchResult>();

            var json = await resp.Content.ReadAsStringAsync(cts.Token);
            return ParseApiBayJson(json);
        }
        catch
        {
            return Array.Empty<TorrentSearchResult>();
        }
    }

    public static IReadOnlyList<TorrentSearchResult> ParseYtsJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return Array.Empty<TorrentSearchResult>();

        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("data", out var data) ||
            !data.TryGetProperty("movies", out var movies) ||
            movies.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<TorrentSearchResult>();
        }

        var list = new List<TorrentSearchResult>();
        foreach (var movie in movies.EnumerateArray())
        {
            var title = movie.TryGetProperty("title", out var tEl) && tEl.ValueKind == JsonValueKind.String
                ? tEl.GetString() ?? "Untitled"
                : "Untitled";
            var year = movie.TryGetProperty("year", out var yEl) && yEl.ValueKind == JsonValueKind.Number
                ? yEl.GetInt32().ToString()
                : string.Empty;
            var poster = movie.TryGetProperty("medium_cover_image", out var pEl) && pEl.ValueKind == JsonValueKind.String
                ? SearchFilterEngine.NormalizePosterUrl(pEl.GetString())
                : null;

            if (!movie.TryGetProperty("torrents", out var torrents) || torrents.ValueKind != JsonValueKind.Array)
                continue;

            foreach (var t in torrents.EnumerateArray())
            {
                var hash = t.TryGetProperty("hash", out var hEl) && hEl.ValueKind == JsonValueKind.String
                    ? hEl.GetString()
                    : null;
                if (string.IsNullOrWhiteSpace(hash))
                    continue;

                var quality = t.TryGetProperty("quality", out var qEl) && qEl.ValueKind == JsonValueKind.String
                    ? qEl.GetString() ?? "HD"
                    : "HD";
                var seeds = t.TryGetProperty("seeds", out var sEl) && sEl.TryGetInt32(out var sv) ? sv : 0;
                var sizeBytes = t.TryGetProperty("size_bytes", out var sbEl) && sbEl.TryGetInt64(out var sb) ? sb : 0;
                var sizeLabel = t.TryGetProperty("size", out var szEl) && szEl.ValueKind == JsonValueKind.String
                    ? szEl.GetString() ?? FormatBytes(sizeBytes)
                    : FormatBytes(sizeBytes);

                list.Add(new TorrentSearchResult
                {
                    Title = $"{title} ({year}) [{quality}]",
                    Year = year,
                    Quality = quality,
                    Seeders = seeds,
                    SizeBytes = sizeBytes,
                    SizeLabel = sizeLabel,
                    MagnetUri = BuildMagnetLink(hash, $"{title} {year} {quality}"),
                    Provider = "YTS",
                    PosterUrl = poster
                });
            }
        }

        return list;
    }

    public static IReadOnlyList<TorrentSearchResult> ParseApiBayJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return Array.Empty<TorrentSearchResult>();

        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.ValueKind != JsonValueKind.Array)
            return Array.Empty<TorrentSearchResult>();

        var list = new List<TorrentSearchResult>();
        foreach (var item in doc.RootElement.EnumerateArray())
        {
            var id = item.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String
                ? idEl.GetString()
                : null;
            if (id == "0")
                continue;

            var name = item.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String
                ? nEl.GetString() ?? string.Empty
                : string.Empty;
            var hash = item.TryGetProperty("info_hash", out var hEl) && hEl.ValueKind == JsonValueKind.String
                ? hEl.GetString() ?? string.Empty
                : string.Empty;

            if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(hash) || hash.All(c => c == '0'))
                continue;

            var seeds = 0;
            if (item.TryGetProperty("seeders", out var sEl))
            {
                if (sEl.ValueKind == JsonValueKind.Number) sEl.TryGetInt32(out seeds);
                else if (sEl.ValueKind == JsonValueKind.String) int.TryParse(sEl.GetString(), out seeds);
            }

            long sizeBytes = 0;
            if (item.TryGetProperty("size", out var szEl))
            {
                if (szEl.ValueKind == JsonValueKind.Number) szEl.TryGetInt64(out sizeBytes);
                else if (szEl.ValueKind == JsonValueKind.String) long.TryParse(szEl.GetString(), out sizeBytes);
            }

            var yearMatch = YearRegex().Match(name);
            list.Add(new TorrentSearchResult
            {
                Title = name,
                Year = yearMatch.Success ? yearMatch.Value : string.Empty,
                Quality = DetectQuality(name),
                Seeders = seeds,
                SizeBytes = sizeBytes,
                SizeLabel = FormatBytes(sizeBytes),
                MagnetUri = BuildMagnetLink(hash, name),
                Provider = "APIBay"
            });
        }

        return list;
    }

    public static string BuildMagnetLink(string infoHash, string displayName)
    {
        var trackers = string.Join("&", DefaultTrackers.Select(t => $"tr={Uri.EscapeDataString(t)}"));
        return $"magnet:?xt=urn:btih:{infoHash.Trim()}&dn={Uri.EscapeDataString(displayName)}&{trackers}";
    }

    public static string DetectQuality(string text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return "SD";
        if (text.Contains("2160p", StringComparison.OrdinalIgnoreCase) || text.Contains("4K", StringComparison.OrdinalIgnoreCase))
            return "2160p";
        if (text.Contains("1080p", StringComparison.OrdinalIgnoreCase))
            return "1080p";
        if (text.Contains("720p", StringComparison.OrdinalIgnoreCase))
            return "720p";
        if (text.Contains("480p", StringComparison.OrdinalIgnoreCase))
            return "480p";
        return "HD";
    }

    public static string FormatBytes(long bytes)
    {
        if (bytes <= 0) return "0 MB";
        double gb = bytes / (1024.0 * 1024.0 * 1024.0);
        if (gb >= 1.0) return $"{gb:0.00} GB";
        double mb = bytes / (1024.0 * 1024.0);
        return $"{mb:0.0} MB";
    }

    private static string? ExtractInfoHash(string magnet)
    {
        var m = MagnetHashRegex().Match(magnet);
        return m.Success ? m.Groups[1].Value.ToLowerInvariant() : null;
    }

    private static int QualityRank(string q) => q.ToLowerInvariant() switch
    {
        "2160p" => 4,
        "1080p" => 3,
        "720p" => 2,
        "480p" => 1,
        _ => 0
    };

    [GeneratedRegex(@"^[a-fA-F0-9]{40}$")]
    private static partial Regex InfoHashRegex();

    [GeneratedRegex(@"btih:([a-fA-F0-9]{32,40})", RegexOptions.IgnoreCase)]
    private static partial Regex MagnetHashRegex();

    [GeneratedRegex(@"\b(?:19|20)\d{2}\b")]
    private static partial Regex YearRegex();
}
