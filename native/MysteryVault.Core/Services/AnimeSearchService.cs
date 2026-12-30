using System.Text;
using System.Text.Json;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed class AnimeSearchService
{
    private const string MalPrefixUrl = "https://myanimelist.net/search/prefix.json?type=anime&v=1&keyword=";
    private const string AniListGraphQlUrl = "https://graphql.anilist.co";

    private readonly HttpClient _http;

    public AnimeSearchService(HttpClient httpClient)
    {
        _http = httpClient;
    }

    public async Task<IReadOnlyList<MediaItem>> SearchAsync(string query, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(query))
            return Array.Empty<MediaItem>();

        var trimmed = query.Trim();
        var malResults = await SearchMalPrefixAsync(trimmed, ct);
        if (malResults.Count > 0)
            return malResults;

        return await SearchAniListAsync(trimmed, ct);
    }

    private async Task<IReadOnlyList<MediaItem>> SearchMalPrefixAsync(string query, CancellationToken ct)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(6));

            using var req = new HttpRequestMessage(HttpMethod.Get, $"{MalPrefixUrl}{Uri.EscapeDataString(query)}");
            req.Headers.TryAddWithoutValidation("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");
            req.Headers.TryAddWithoutValidation("Accept", "application/json");

            using var resp = await _http.SendAsync(req, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return Array.Empty<MediaItem>();

            var json = await resp.Content.ReadAsStringAsync(cts.Token);
            return ParseMalPrefixJson(json);
        }
        catch
        {
            return Array.Empty<MediaItem>();
        }
    }

    private async Task<IReadOnlyList<MediaItem>> SearchAniListAsync(string query, CancellationToken ct)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(6));

            const string gql = """
                query ($search: String) {
                  Page(page: 1, perPage: 16) {
                    media(search: $search, type: ANIME, isAdult: false) {
                      idMal
                      title { english romaji }
                      seasonYear
                      averageScore
                      description(asHtml: false)
                      coverImage { large medium }
                    }
                  }
                }
                """;

            var body = JsonSerializer.Serialize(new { query = gql, variables = new { search = query } });
            using var req = new HttpRequestMessage(HttpMethod.Post, AniListGraphQlUrl)
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json")
            };
            req.Headers.TryAddWithoutValidation("Accept", "application/json");

            using var resp = await _http.SendAsync(req, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return Array.Empty<MediaItem>();

            var json = await resp.Content.ReadAsStringAsync(cts.Token);
            return ParseAniListJson(json);
        }
        catch
        {
            return Array.Empty<MediaItem>();
        }
    }

    public static IReadOnlyList<MediaItem> ParseMalPrefixJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return Array.Empty<MediaItem>();

        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("categories", out var cats) || cats.ValueKind != JsonValueKind.Array)
            return Array.Empty<MediaItem>();

        var list = new List<MediaItem>();
        foreach (var cat in cats.EnumerateArray())
        {
            if (!cat.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array)
                continue;

            foreach (var item in items.EnumerateArray())
            {
                if (!item.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.Number)
                    continue;

                var id = idEl.GetInt64().ToString();
                var name = item.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String
                    ? nEl.GetString() ?? "Untitled"
                    : "Untitled";
                var imageUrl = item.TryGetProperty("image_url", out var imgEl) && imgEl.ValueKind == JsonValueKind.String
                    ? SearchFilterEngine.NormalizePosterUrl(imgEl.GetString())
                    : null;

                var year = string.Empty;
                double? rating = null;
                if (item.TryGetProperty("payload", out var payload) && payload.ValueKind == JsonValueKind.Object)
                {
                    if (payload.TryGetProperty("aired", out var airedEl) && airedEl.ValueKind == JsonValueKind.String)
                    {
                        var aired = airedEl.GetString() ?? string.Empty;
                        foreach (var token in aired.Split(' ', ',', '-'))
                        {
                            if (token.Length == 4 && int.TryParse(token, out var y) && y >= 1950 && y <= 2100)
                            {
                                year = token;
                                break;
                            }
                        }
                    }

                    if (payload.TryGetProperty("score", out var scEl) && scEl.ValueKind == JsonValueKind.String &&
                        double.TryParse(scEl.GetString(), out var parsedScore))
                    {
                        rating = Math.Round(parsedScore, 1);
                    }
                }

                list.Add(new MediaItem
                {
                    TmdbId = id,
                    MediaType = "anime",
                    Title = name,
                    Year = year,
                    PosterUrl = imageUrl,
                    Rating = rating,
                    GenreIds = new[] { 16 },
                    IsAnime = true
                });
            }
        }

        return list;
    }

    public static IReadOnlyList<MediaItem> ParseAniListJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return Array.Empty<MediaItem>();

        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("data", out var data) ||
            !data.TryGetProperty("Page", out var page) ||
            !page.TryGetProperty("media", out var media) ||
            media.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<MediaItem>();
        }

        var list = new List<MediaItem>();
        foreach (var item in media.EnumerateArray())
        {
            if (!item.TryGetProperty("idMal", out var idEl) || idEl.ValueKind != JsonValueKind.Number)
                continue;

            var malId = idEl.GetInt64().ToString();
            var title = "Untitled";
            if (item.TryGetProperty("title", out var tEl) && tEl.ValueKind == JsonValueKind.Object)
            {
                if (tEl.TryGetProperty("english", out var en) && en.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(en.GetString()))
                    title = en.GetString()!;
                else if (tEl.TryGetProperty("romaji", out var ro) && ro.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ro.GetString()))
                    title = ro.GetString()!;
            }

            var year = item.TryGetProperty("seasonYear", out var yEl) && yEl.ValueKind == JsonValueKind.Number
                ? yEl.GetInt32().ToString()
                : string.Empty;

            double? rating = item.TryGetProperty("averageScore", out var sEl) && sEl.ValueKind == JsonValueKind.Number
                ? Math.Round(sEl.GetDouble() / 10.0, 1)
                : null;

            string? poster = null;
            if (item.TryGetProperty("coverImage", out var ci) && ci.ValueKind == JsonValueKind.Object)
            {
                var raw = ci.TryGetProperty("large", out var lg) && lg.ValueKind == JsonValueKind.String ? lg.GetString()
                    : ci.TryGetProperty("medium", out var md) && md.ValueKind == JsonValueKind.String ? md.GetString()
                    : null;
                poster = SearchFilterEngine.NormalizePosterUrl(raw);
            }

            var overview = item.TryGetProperty("description", out var desc) && desc.ValueKind == JsonValueKind.String
                ? desc.GetString() ?? string.Empty
                : string.Empty;

            list.Add(new MediaItem
            {
                TmdbId = malId,
                MediaType = "anime",
                Title = title,
                Year = year,
                Overview = overview,
                PosterUrl = poster,
                Rating = rating,
                GenreIds = new[] { 16 },
                IsAnime = true
            });
        }

        return list;
    }
}
