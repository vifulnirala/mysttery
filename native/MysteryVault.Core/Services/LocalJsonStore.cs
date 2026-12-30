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

    public Task<List<WatchlistEntry>> GetWatchlistAsync(CancellationToken ct = default) =>
        ReadListAsync<WatchlistEntry>(WatchlistPath, ct);

    public Task SaveWatchlistAsync(IReadOnlyList<WatchlistEntry> entries, CancellationToken ct = default) =>
        WriteJsonAtomicAsync(WatchlistPath, entries, ct);

    public Task<List<ContinueWatchingEntry>> GetContinueWatchingAsync(CancellationToken ct = default) =>
        ReadListAsync<ContinueWatchingEntry>(ContinueWatchingPath, ct);

    public Task SaveContinueWatchingAsync(IReadOnlyList<ContinueWatchingEntry> entries, CancellationToken ct = default) =>
        WriteJsonAtomicAsync(ContinueWatchingPath, entries, ct);

    public Task<List<SecretWatchHistoryEntry>> GetSecretHistoryAsync(CancellationToken ct = default) =>
        ReadListAsync<SecretWatchHistoryEntry>(SecretHistoryPath, ct);

    public async Task<IReadOnlyList<SecretWatchHistoryEntry>> RecordSecretWatchAsync(
        SecretWatchHistoryEntry entry,
        CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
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

    public async Task<AppSettings> GetSettingsAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
        try
        {
            if (!File.Exists(SettingsPath))
                return new AppSettings();

            var json = await File.ReadAllTextAsync(SettingsPath, ct);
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

    private async Task<List<T>> ReadListAsync<T>(string path, CancellationToken ct)
    {
        await _lock.WaitAsync(ct);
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

            var json = await File.ReadAllTextAsync(path, ct);
            return JsonSerializer.Deserialize<List<T>>(json, JsonOptions) ?? new List<T>();
        }
        catch
        {
            return new List<T>();
        }
    }

    private async Task WriteJsonAtomicAsync<T>(string path, T payload, CancellationToken ct)
    {
        await _lock.WaitAsync(ct);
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
        await File.WriteAllTextAsync(tmpPath, json, ct);
        File.Move(tmpPath, path, overwrite: true);
    }
}
