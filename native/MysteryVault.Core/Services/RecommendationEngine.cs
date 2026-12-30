using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed class RecommendationEngine
{
    private readonly ITmdbClient _tmdb;

    public RecommendationEngine(ITmdbClient tmdbClient)
    {
        _tmdb = tmdbClient;
    }

    public async Task<IReadOnlyList<RecommendationItem>> GetRecommendationsAsync(
        MediaItem? current,
        IReadOnlyList<SecretWatchHistoryEntry> secretHistory,
        int maxResults = 18,
        DateOnly? todayOverride = null,
        CancellationToken ct = default)
    {
        var history = secretHistory.Take(50).ToList();
        var curTmdbId = current is not null && !string.IsNullOrWhiteSpace(current.TmdbId) ? current.TmdbId.Trim() : string.Empty;
        var curType = current?.MediaType == "tv" ? "tv" : "movie";
        var curIsAnime = current?.IsAnime ?? false;
        var curGenreSet = new HashSet<int>((current?.GenreIds ?? Array.Empty<int>()).Where(g => g > 0));

        var (genreAffinity, watchedKeys, historySeeds, animeCount, movieCount, tvCount) =
            BuildHistoryProfile(history, curType, curTmdbId);

        var topAffinityGenres = genreAffinity
            .OrderByDescending(kv => kv.Value)
            .Take(3)
            .Select(kv => kv.Key)
            .ToList();

        var fetchTasks = new List<Task<(string Kind, IReadOnlyList<MediaItem> Items)>>();

        if (!string.IsNullOrEmpty(curTmdbId))
        {
            fetchTasks.Add(WrapAsync("curRec", _tmdb.GetRecommendationsAsync(curType, curTmdbId, ct)));
            fetchTasks.Add(WrapAsync("curSim", _tmdb.GetSimilarAsync(curType, curTmdbId, ct)));
        }
        else if (curIsAnime)
        {
            fetchTasks.Add(WrapAsync("curRec", _tmdb.DiscoverAsync("tv", genreId: 16, ct: ct)));
        }

        foreach (var seed in historySeeds)
        {
            fetchTasks.Add(WrapAsync("histRec", _tmdb.GetRecommendationsAsync(seed.MediaType, seed.TmdbId, ct)));
        }

        if (string.IsNullOrEmpty(curTmdbId) && topAffinityGenres.Count > 0)
        {
            var discType = tvCount > movieCount ? "tv" : "movie";
            fetchTasks.Add(WrapAsync("histRec", _tmdb.DiscoverAsync(discType, genreId: topAffinityGenres[0], ct: ct)));
        }

        var batches = await Task.WhenAll(fetchTasks);
        var today = todayOverride ?? DateOnly.FromDateTime(DateTime.UtcNow);
        var animePref = history.Count > 0 ? (double)animeCount / history.Count : 0.0;

        return ScoreCandidates(
            batches,
            curTmdbId,
            curType,
            curIsAnime,
            curGenreSet,
            genreAffinity,
            watchedKeys,
            animePref,
            today,
            maxResults);
    }

    public static IReadOnlyList<RecommendationItem> ScoreCandidates(
        IEnumerable<(string Kind, IReadOnlyList<MediaItem> Items)> batches,
        string curTmdbId,
        string curType,
        bool curIsAnime,
        IReadOnlySet<int> curGenreSet,
        IReadOnlyDictionary<int, double> genreAffinity,
        IReadOnlySet<string> watchedKeys,
        double animePref,
        DateOnly today,
        int maxResults = 18)
    {
        var todayIso = today.ToString("yyyy-MM-dd");
        var candidates = new Dictionary<string, CandidateAccumulator>(StringComparer.Ordinal);

        foreach (var (kind, items) in batches)
        {
            for (var idx = 0; idx < items.Count; idx++)
            {
                var item = items[idx];
                if (string.IsNullOrWhiteSpace(item.TmdbId) || item.MediaType is not ("movie" or "tv"))
                    continue;

                if (item.MediaType == "movie" && !string.IsNullOrWhiteSpace(item.ReleaseDate) &&
                    string.CompareOrdinal(item.ReleaseDate, todayIso) > 0)
                    continue;

                var key = item.Key;
                if (!string.IsNullOrEmpty(curTmdbId) && key == $"{curType}:{curTmdbId}")
                    continue;

                if (!candidates.TryGetValue(key, out var acc))
                {
                    acc = new CandidateAccumulator(item);
                    candidates[key] = acc;
                }

                var posDecay = Math.Max(0.35, 1.0 - idx * 0.03);
                if (kind == "curRec")
                {
                    acc.Score += 4.5 * posDecay;
                    acc.FromCurrent = true;
                }
                else if (kind == "curSim")
                {
                    acc.Score += 3.0 * posDecay;
                    acc.FromCurrent = true;
                }
                else if (kind == "histRec")
                {
                    acc.Score += 2.2 * posDecay;
                    acc.FromHistory = true;
                }

                if (!acc.BaseScored)
                {
                    acc.BaseScored = true;

                    var curOverlap = item.GenreIds.Count(curGenreSet.Contains);
                    acc.Score += Math.Min(curOverlap, 3) * 1.1;

                    var histScore = item.GenreIds.Sum(g => genreAffinity.TryGetValue(g, out var w) ? w : 0.0);
                    acc.Score += Math.Min(histScore * 0.6, 3.2);

                    if (item.IsAnime && (curIsAnime || animePref >= 0.35))
                        acc.Score += 1.0;

                    if (item.MediaType == curType)
                        acc.Score += 0.4;

                    acc.Score += Math.Min(item.Rating ?? 0.0, 10.0) * 0.15;

                    if (watchedKeys.Contains(key))
                        acc.Score -= 2.0;
                }
            }
        }

        return candidates.Values
            .Where(c => !string.IsNullOrWhiteSpace(c.Item.PosterUrl) || !string.IsNullOrWhiteSpace(c.Item.BackdropUrl))
            .OrderByDescending(c => c.Score)
            .Take(maxResults)
            .Select(c => new RecommendationItem
            {
                Item = c.Item,
                Score = Math.Round(c.Score, 3),
                FromCurrentTitle = c.FromCurrent,
                FromWatchHistory = c.FromHistory
            })
            .ToList();
    }

    public static (
        Dictionary<int, double> GenreAffinity,
        HashSet<string> WatchedKeys,
        List<(string TmdbId, string MediaType)> HistorySeeds,
        int AnimeCount,
        int MovieCount,
        int TvCount)
        BuildHistoryProfile(IReadOnlyList<SecretWatchHistoryEntry> history, string curType, string curTmdbId)
    {
        var genreAffinity = new Dictionary<int, double>();
        var watchedKeys = new HashSet<string>(StringComparer.Ordinal);
        if (!string.IsNullOrEmpty(curTmdbId))
            watchedKeys.Add($"{curType}:{curTmdbId}");

        var historySeeds = new List<(string TmdbId, string MediaType)>();
        var maxSeeds = !string.IsNullOrEmpty(curTmdbId) ? 2 : 3;
        var animeCount = 0;
        var movieCount = 0;
        var tvCount = 0;

        for (var idx = 0; idx < history.Count; idx++)
        {
            var entry = history[idx];
            var hType = entry.MediaType == "tv" ? "tv" : "movie";
            var hId = entry.TmdbId.Trim();
            if (!string.IsNullOrEmpty(hId))
                watchedKeys.Add($"{hType}:{hId}");

            if (entry.IsAnime) animeCount++;
            if (hType == "tv") tvCount++; else movieCount++;

            var repeatBonus = Math.Min(Math.Max(0, entry.WatchCount - 1), 3) * 0.2;
            var recencyWeight = Math.Exp(-idx / 18.0) * (1.0 + repeatBonus);

            foreach (var g in entry.GenreIds.Where(g => g > 0))
            {
                genreAffinity[g] = genreAffinity.TryGetValue(g, out var prev) ? prev + recencyWeight : recencyWeight;
            }

            if (!string.IsNullOrEmpty(hId) &&
                $"{hType}:{hId}" != $"{curType}:{curTmdbId}" &&
                historySeeds.Count < maxSeeds &&
                !historySeeds.Any(s => s.TmdbId == hId && s.MediaType == hType))
            {
                historySeeds.Add((hId, hType));
            }
        }

        return (genreAffinity, watchedKeys, historySeeds, animeCount, movieCount, tvCount);
    }

    private static async Task<(string Kind, IReadOnlyList<MediaItem> Items)> WrapAsync(string kind, Task<IReadOnlyList<MediaItem>> task)
    {
        return (kind, await task);
    }

    private sealed class CandidateAccumulator(MediaItem item)
    {
        public MediaItem Item { get; } = item;
        public double Score { get; set; }
        public bool FromCurrent { get; set; }
        public bool FromHistory { get; set; }
        public bool BaseScored { get; set; }
    }
}
