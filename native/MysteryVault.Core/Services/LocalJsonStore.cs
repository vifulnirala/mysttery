using System.Text.Json;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed class LocalJsonStore
{
    public const int MaxSecretHistoryItems = 50;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    private readonly string _baseDirectory;
    private readonly SemaphoreSlim _lock = new(1, 1);

    public LocalJsonStore(string? baseDirectory = null)
    {
        _baseDirectory = string.IsNullOrWhiteSpace(baseDirectory)
            ? RuntimeConfigLoader.GetDefaultUserDataDirectory()
            : baseDirectory;
    }

    public string WatchlistPath => Path.Combine(_baseDirectory, "watchlist.json");
    public string ContinueWatchingPath => Path.Combine(_baseDirectory, "continue-watching.json");
    public string SecretHistoryPath => Path.Combine(_baseDirectory, "watch-history-secret.json");
    public string SettingsPath => Path.Combine(_baseDirectory, "settings.json");

    public async Task<List<WatchlistEntry>> GetWatchlistAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await ReadTolerantWatchlistUnsafeAsync(WatchlistPath, ct);
        }
        finally
        {
            _lock.Release();
        }
    }

    public Task SaveWatchlistAsync(IReadOnlyList<WatchlistEntry> entries, CancellationToken ct = default) =>
        WriteJsonAtomicAsync(WatchlistPath, entries, ct);

    public async Task<List<ContinueWatchingEntry>> GetContinueWatchingAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await ReadTolerantContinueWatchingUnsafeAsync(ContinueWatchingPath, ct);
        }
        finally
        {
            _lock.Release();
        }
    }

    public Task SaveContinueWatchingAsync(IReadOnlyList<ContinueWatchingEntry> entries, CancellationToken ct = default) =>
        WriteJsonAtomicAsync(ContinueWatchingPath, entries, ct);

    public Task<List<SecretWatchHistoryEntry>> GetSecretHistoryAsync(CancellationToken ct = default) =>
        ReadListAsync<SecretWatchHistoryEntry>(SecretHistoryPath, ct);

    public async Task<IReadOnlyList<SecretWatchHistoryEntry>> RecordSecretWatchAsync(
        SecretWatchHistoryEntry entry,
        CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var list = await ReadListUnsafeAsync<SecretWatchHistoryEntry>(SecretHistoryPath, ct);
            var existingIdx = list.FindIndex(x =>
                string.Equals(x.MediaType, entry.MediaType, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(x.TmdbId, entry.TmdbId, StringComparison.Ordinal));

            var updated = entry with
            {
                WatchCount = existingIdx >= 0 ? list[existingIdx].WatchCount + 1 : Math.Max(1, entry.WatchCount),
                WatchedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            };

            if (existingIdx >= 0)
                list.RemoveAt(existingIdx);

            list.Insert(0, updated);
            if (list.Count > MaxSecretHistoryItems)
                list.RemoveRange(MaxSecretHistoryItems, list.Count - MaxSecretHistoryItems);

            await WriteJsonAtomicUnsafeAsync(SecretHistoryPath, list, ct);
            return list;
        }
        finally
        {
            _lock.Release();
        }
    }

    public AppSettings GetSettingsSync()
    {
        try
        {
            if (!File.Exists(SettingsPath))
                return new AppSettings();

            var json = File.ReadAllText(SettingsPath);
            return JsonSerializer.Deserialize<AppSettings>(json, JsonOptions) ?? new AppSettings();
        }
        catch
        {
            return new AppSettings();
        }
    }

    public async Task<AppSettings> GetSettingsAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!File.Exists(SettingsPath))
                return new AppSettings();

            var json = await File.ReadAllTextAsync(SettingsPath, ct).ConfigureAwait(false);
            return JsonSerializer.Deserialize<AppSettings>(json, JsonOptions) ?? new AppSettings();
        }
        catch
        {
            return new AppSettings();
        }
        finally
        {
            _lock.Release();
        }
    }

    public Task SaveSettingsAsync(AppSettings settings, CancellationToken ct = default) =>
        WriteJsonAtomicAsync(SettingsPath, settings, ct);

    private static async Task<List<WatchlistEntry>> ReadTolerantWatchlistUnsafeAsync(string path, CancellationToken ct)
    {
        var results = new List<WatchlistEntry>();
        try
        {
            if (!File.Exists(path))
                return results;

            var json = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
                return results;

            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object)
                    continue;

                var (tmdbId, mediaType) = ExtractIdAndType(el);
                if (string.IsNullOrWhiteSpace(tmdbId))
                    continue;

                var rawPoster = GetFlexibleString(el, "posterUrl") ?? GetFlexibleString(el, "poster");
                results.Add(new WatchlistEntry
                {
                    TmdbId = tmdbId,
                    MediaType = mediaType,
                    Title = GetFlexibleString(el, "title") ?? "Untitled",
                    Year = GetFlexibleString(el, "year") ?? string.Empty,
                    PosterUrl = SearchFilterEngine.NormalizePosterUrl(rawPoster),
                    Rating = GetFlexibleDouble(el, "rating"),
                    GenreIds = GetIntList(el, "genreIds"),
                    AddedAt = GetFlexibleLong(el, "addedAt") ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                });
            }
        }
        catch
        {
            // Return whatever valid entries were parsed.
        }

        return results;
    }

    private static async Task<List<ContinueWatchingEntry>> ReadTolerantContinueWatchingUnsafeAsync(string path, CancellationToken ct)
    {
        var results = new List<ContinueWatchingEntry>();
        try
        {
            if (!File.Exists(path))
                return results;

            var json = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
                return results;

            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object)
                    continue;

                var (tmdbId, mediaType) = ExtractIdAndType(el);
                if (string.IsNullOrWhiteSpace(tmdbId))
                    continue;

                var rawPoster = GetFlexibleString(el, "posterUrl") ?? GetFlexibleString(el, "poster");
                results.Add(new ContinueWatchingEntry
                {
                    TmdbId = tmdbId,
                    MediaType = mediaType,
                    Title = GetFlexibleString(el, "title") ?? "Untitled",
                    Year = GetFlexibleString(el, "year") ?? string.Empty,
                    PosterUrl = SearchFilterEngine.NormalizePosterUrl(rawPoster),
                    Season = GetFlexibleInt(el, "season"),
                    Episode = GetFlexibleInt(el, "episode"),
                    ServerId = GetFlexibleString(el, "serverId"),
                    UpdatedAt = GetFlexibleLong(el, "updatedAt") ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                });
            }
        }
        catch
        {
            // Return whatever valid entries were parsed.
        }

        return results;
    }

    private static (string Id, string MediaType) ExtractIdAndType(JsonElement el)
    {
        var tmdbId = GetFlexibleString(el, "tmdbId") ?? GetFlexibleString(el, "malId") ?? string.Empty;
        var mediaType = GetFlexibleString(el, "mediaType") ?? string.Empty;

        // Support legacy Electron composite ids such as "tmdb:movie:550", "tmdb:tv:1399", or "anime:21".
        if (string.IsNullOrWhiteSpace(tmdbId))
        {
            var legacyId = GetFlexibleString(el, "id") ?? string.Empty;
            var parts = legacyId.Split(':', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 3 && parts[0].Equals("tmdb", StringComparison.OrdinalIgnoreCase))
            {
                if (string.IsNullOrWhiteSpace(mediaType)) mediaType = parts[1];
                tmdbId = parts[2];
            }
            else if (parts.Length >= 2 && parts[0].Equals("anime", StringComparison.OrdinalIgnoreCase))
            {
                if (string.IsNullOrWhiteSpace(mediaType)) mediaType = "anime";
                tmdbId = parts[1];
            }
            else if (long.TryParse(legacyId, out _))
            {
                tmdbId = legacyId;
            }
        }

        mediaType = mediaType.ToLowerInvariant() switch
        {
            "tv" => "tv",
            "anime" => "anime",
            _ => "movie"
        };

        return (tmdbId.Trim(), mediaType);
    }

    private static string? GetFlexibleString(JsonElement el, string prop)
    {
        if (!el.TryGetProperty(prop, out var p))
            return null;

        return p.ValueKind switch
        {
            JsonValueKind.String => p.GetString(),
            JsonValueKind.Number => p.GetRawText(),
            _ => null
        };
    }

    private static int? GetFlexibleInt(JsonElement el, string prop)
    {
        if (!el.TryGetProperty(prop, out var p))
            return null;

        if (p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out var iv))
            return iv;
        if (p.ValueKind == JsonValueKind.String && int.TryParse(p.GetString(), out var sv))
            return sv;
        return null;
    }

    private static long? GetFlexibleLong(JsonElement el, string prop)
    {
        if (!el.TryGetProperty(prop, out var p))
            return null;

        if (p.ValueKind == JsonValueKind.Number && p.TryGetInt64(out var lv))
            return lv;
        if (p.ValueKind == JsonValueKind.String && long.TryParse(p.GetString(), out var sv))
            return sv;
        return null;
    }

    private static double? GetFlexibleDouble(JsonElement el, string prop)
    {
        if (!el.TryGetProperty(prop, out var p))
            return null;

        if (p.ValueKind == JsonValueKind.Number && p.TryGetDouble(out var dv))
            return dv;
        if (p.ValueKind == JsonValueKind.String && double.TryParse(p.GetString(), out var sv))
            return sv;
        return null;
    }

    private static List<int> GetIntList(JsonElement el, string prop)
    {
        var list = new List<int>();
        if (!el.TryGetProperty(prop, out var p) || p.ValueKind != JsonValueKind.Array)
            return list;

        foreach (var item in p.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out var v) && v > 0)
                list.Add(v);
        }

        return list;
    }

    private async Task<List<T>> ReadListAsync<T>(string path, CancellationToken ct)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await ReadListUnsafeAsync<T>(path, ct);
        }
        finally
        {
            _lock.Release();
        }
    }

    private static async Task<List<T>> ReadListUnsafeAsync<T>(string path, CancellationToken ct)
    {
        try
        {
            if (!File.Exists(path))
                return new List<T>();

            var json = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            return JsonSerializer.Deserialize<List<T>>(json, JsonOptions) ?? new List<T>();
        }
        catch
        {
            return new List<T>();
        }
    }

    private async Task WriteJsonAtomicAsync<T>(string path, T payload, CancellationToken ct)
    {
        await _lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await WriteJsonAtomicUnsafeAsync(path, payload, ct);
        }
        finally
        {
            _lock.Release();
        }
    }

    private static async Task WriteJsonAtomicUnsafeAsync<T>(string path, T payload, CancellationToken ct)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        var tmpPath = $"{path}.{Guid.NewGuid():N}.tmp";
        var json = JsonSerializer.Serialize(payload, JsonOptions);
        await File.WriteAllTextAsync(tmpPath, json, ct).ConfigureAwait(false);
        File.Move(tmpPath, path, overwrite: true);
    }
}
