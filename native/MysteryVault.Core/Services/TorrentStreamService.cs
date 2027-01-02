using System.Net;
using System.Net.Sockets;
using MonoTorrent;
using MonoTorrent.Client;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed class TorrentStreamService : IAsyncDisposable
{
    // Cap each HTTP 206 response to 4 MB so concurrent Range requests (e.g. MP4 moov / MKV Cues probes)
    // never wait behind a multi-gigabyte open-ended request and never livelock the piece picker.
    public const long MaxRangeChunkBytes = 16 * 1024 * 1024;

    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly SemaphoreSlim _streamReadLock = new(1, 1);

    private string _cacheDirectory;
    private ClientEngine? _engine;
    private TorrentManager? _activeManager;
    private Stream? _activeStream;
    private string _activeFileName = string.Empty;
    private HttpListener? _httpListener;
    private CancellationTokenSource? _httpCts;
    private Task? _httpLoopTask;

    public TorrentStreamService(string? initialCacheDirectory = null)
    {
        _cacheDirectory = string.IsNullOrWhiteSpace(initialCacheDirectory)
            ? GetDefaultCacheDirectory()
            : initialCacheDirectory;
    }

    public string CacheDirectory => _cacheDirectory;
    public bool HasActiveStream => _activeManager is not null;

    public static string GetDefaultCacheDirectory()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrWhiteSpace(localAppData))
            localAppData = Path.GetTempPath();
        return Path.Combine(localAppData, "MysteryVault", "TorrentCache");
    }

    public TorrentCacheInfo GetCacheInfo()
    {
        long totalBytes = 0;
        int fileCount = 0;
        try
        {
            if (Directory.Exists(_cacheDirectory))
            {
                foreach (var file in Directory.EnumerateFiles(_cacheDirectory, "*", SearchOption.AllDirectories))
                {
                    try
                    {
                        totalBytes += new FileInfo(file).Length;
                        fileCount++;
                    }
                    catch
                    {
                        // Skip locked files.
                    }
                }
            }
        }
        catch
        {
            // Ignore filesystem errors.
        }

        return new TorrentCacheInfo(_cacheDirectory, totalBytes, fileCount, HasActiveStream);
    }

    public async Task SetCacheDirectoryAsync(string newParentOrCacheDirectory, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_activeManager is not null)
                throw new InvalidOperationException("Stop active torrent playback before changing the cache folder.");

            var target = Path.GetFileName(newParentOrCacheDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
                .Equals("MysteryVaultTorrentCache", StringComparison.OrdinalIgnoreCase)
                ? newParentOrCacheDirectory
                : Path.Combine(newParentOrCacheDirectory, "MysteryVaultTorrentCache");

            Directory.CreateDirectory(target);
            _cacheDirectory = target;

            if (_engine is not null)
            {
                await _engine.StopAllAsync().ConfigureAwait(false);
                _engine.Dispose();
                _engine = null;
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task ClearCacheAsync(CancellationToken ct = default)
    {
        await StopStreamAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_engine is not null)
            {
                await _engine.StopAllAsync().ConfigureAwait(false);
                _engine.Dispose();
                _engine = null;
            }

            if (Directory.Exists(_cacheDirectory))
            {
                foreach (var entry in Directory.EnumerateFileSystemEntries(_cacheDirectory))
                {
                    try
                    {
                        if (Directory.Exists(entry)) Directory.Delete(entry, recursive: true);
                        else File.Delete(entry);
                    }
                    catch
                    {
                        // Ignore locked files.
                    }
                }
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<IReadOnlyList<TorrentVideoFile>> InspectVideoFilesAsync(string magnetUri, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var engine = EnsureEngine();
            var magnet = MagnetLink.Parse(magnetUri);
            Directory.CreateDirectory(_cacheDirectory);

            var torrentSettings = new TorrentSettingsBuilder
            {
                MaximumConnections = 80,
                AllowDht = true,
                AllowPeerExchange = true
            }.ToSettings();

            var manager = await engine.AddStreamingAsync(magnet, _cacheDirectory, torrentSettings).ConfigureAwait(false);
            await manager.StartAsync().ConfigureAwait(false);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(25));
            await manager.WaitForMetadataAsync(timeoutCts.Token).ConfigureAwait(false);

            var files = new List<TorrentVideoFile>();
            for (var i = 0; i < manager.Files.Count; i++)
            {
                var f = manager.Files[i];
                if (!TorrentIndexerService.IsVideoFileName(f.Path))
                    continue;

                files.Add(new TorrentVideoFile(
                    Index: i,
                    Path: f.Path,
                    Name: Path.GetFileName(f.Path),
                    SizeBytes: f.Length,
                    SizeLabel: TorrentIndexerService.FormatBytes(f.Length)));
            }

            await manager.StopAsync().ConfigureAwait(false);
            await engine.RemoveAsync(manager).ConfigureAwait(false);

            return files.OrderByDescending(f => f.SizeBytes).ToList();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<TorrentStreamSession> StartStreamAsync(
        string magnetUri,
        string displayTitle,
        int? preferredFileIndex = null,
        CancellationToken ct = default)
    {
        await StopStreamAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var engine = EnsureEngine();
            var magnet = MagnetLink.Parse(magnetUri);
            Directory.CreateDirectory(_cacheDirectory);

            var torrentSettings = new TorrentSettingsBuilder
            {
                MaximumConnections = 120,
                MaximumDownloadRate = 0,
                AllowDht = true,
                AllowPeerExchange = true
            }.ToSettings();

            var manager = await engine.AddStreamingAsync(magnet, _cacheDirectory, torrentSettings).ConfigureAwait(false);
            try
            {
                await manager.StartAsync().ConfigureAwait(false);

                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeoutCts.CancelAfter(TimeSpan.FromSeconds(30));
                await manager.WaitForMetadataAsync(timeoutCts.Token).ConfigureAwait(false);
            }
            catch
            {
                try { await manager.StopAsync().ConfigureAwait(false); } catch { }
                try { await engine.RemoveAsync(manager).ConfigureAwait(false); } catch { }
                throw;
            }

            ITorrentManagerFile? targetFile = null;
            if (preferredFileIndex is >= 0 && preferredFileIndex.Value < manager.Files.Count)
            {
                targetFile = manager.Files[preferredFileIndex.Value];
            }
            else
            {
                targetFile = manager.Files
                    .Where(f => TorrentIndexerService.IsVideoFileName(f.Path))
                    .OrderByDescending(f => f.Length)
                    .FirstOrDefault()
                    ?? manager.Files.OrderByDescending(f => f.Length).FirstOrDefault();
            }

            if (targetFile is null)
                throw new InvalidOperationException("No playable video file found in this torrent.");

            // Focus all bandwidth on the selected video file.
            foreach (var f in manager.Files)
            {
                var priority = ReferenceEquals(f, targetFile) ? Priority.Highest : Priority.DoNotDownload;
                await manager.SetFilePriorityAsync(f, priority).ConfigureAwait(false);
            }

            var stream = await manager.StreamProvider!.CreateStreamAsync(targetFile, prebuffer: false, ct).ConfigureAwait(false);
            _activeManager = manager;
            _activeStream = stream;
            _activeFileName = Path.GetFileName(targetFile.Path);

            var streamUrl = StartLoopbackRangeServer(stream, _activeFileName);
            return new TorrentStreamSession(streamUrl, displayTitle, _activeFileName, targetFile.Length);
        }
        finally
        {
            _gate.Release();
        }
    }

    public TorrentStreamStats GetStreamStats()
    {
        var manager = _activeManager;
        if (manager is null)
            return new TorrentStreamStats("Idle", 0, 0, 0);

        return new TorrentStreamStats(
            State: manager.State.ToString(),
            DownloadRateBytesPerSec: manager.Monitor.DownloadRate,
            ConnectedPeers: manager.OpenConnections,
            ProgressPercent: Math.Round(manager.Progress, 1));
    }

    public async Task StopStreamAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            StopLoopbackServer();

            if (_activeStream is not null)
            {
                try { await _activeStream.DisposeAsync().ConfigureAwait(false); } catch { }
                _activeStream = null;
            }

            if (_activeManager is not null && _engine is not null)
            {
                try
                {
                    await _activeManager.StopAsync().ConfigureAwait(false);
                    await _engine.RemoveAsync(_activeManager).ConfigureAwait(false);
                }
                catch
                {
                    // Ignore teardown errors.
                }
                _activeManager = null;
            }

            _activeFileName = string.Empty;
        }
        finally
        {
            _gate.Release();
        }
    }

    private ClientEngine EnsureEngine()
    {
        if (_engine is not null)
            return _engine;

        Directory.CreateDirectory(_cacheDirectory);
        var settings = new EngineSettingsBuilder
        {
            CacheDirectory = _cacheDirectory,
            DiskCacheBytes = 64 * 1024 * 1024,
            ConnectionTimeout = TimeSpan.FromSeconds(5),
            AllowPortForwarding = true,
            AllowLocalPeerDiscovery = true,
            AutoSaveLoadFastResume = false,
            AutoSaveLoadDhtCache = true,
            MaximumConnections = 250,
            MaximumHalfOpenConnections = 48,
            MaximumDownloadRate = 0
        }.ToSettings();

        _engine = new ClientEngine(settings);
        return _engine;
    }

    private string StartLoopbackRangeServer(Stream stream, string fileName)
    {
        StopLoopbackServer();

        var port = FindFreeTcpPort();
        var prefix = $"http://127.0.0.1:{port}/";
        var listener = new HttpListener();
        listener.Prefixes.Add(prefix);
        listener.Start();

        _httpListener = listener;
        _httpCts = new CancellationTokenSource();
        var token = _httpCts.Token;
        var contentType = GuessMimeType(fileName);

        _httpLoopTask = Task.Run(async () =>
        {
            while (!token.IsCancellationRequested && listener.IsListening)
            {
                try
                {
                    var ctx = await listener.GetContextAsync().ConfigureAwait(false);
                    _ = Task.Run(() => ServeRangeRequestAsync(ctx, stream, contentType, token), token);
                }
                catch
                {
                    if (token.IsCancellationRequested) break;
                }
            }
        }, token);

        return $"{prefix}stream/{Uri.EscapeDataString(fileName)}";
    }

    public static bool TryParseRangeHeader(string? rangeHeader, long totalLength, out long start, out long end)
    {
        start = 0;
        end = Math.Max(0, totalLength - 1);

        if (totalLength <= 0 || string.IsNullOrWhiteSpace(rangeHeader))
            return false;

        if (!rangeHeader.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase))
            return false;

        var rangeSpec = rangeHeader[6..].Split(',')[0].Trim();
        var dashIdx = rangeSpec.IndexOf('-');
        if (dashIdx < 0)
            return false;

        var startPart = rangeSpec[..dashIdx].Trim();
        var endPart = rangeSpec[(dashIdx + 1)..].Trim();

        // Suffix range: "bytes=-65536" -> last 65536 bytes (MP4 moov / MKV Cues).
        if (string.IsNullOrEmpty(startPart))
        {
            if (!long.TryParse(endPart, out var suffixLength) || suffixLength <= 0)
                return false;

            start = Math.Max(0, totalLength - suffixLength);
            end = totalLength - 1;
            return true;
        }

        if (!long.TryParse(startPart, out var parsedStart) || parsedStart < 0)
            return false;

        start = Math.Min(parsedStart, totalLength - 1);

        if (!string.IsNullOrEmpty(endPart) && long.TryParse(endPart, out var parsedEnd))
        {
            end = Math.Clamp(parsedEnd, start, totalLength - 1);
        }
        else
        {
            end = totalLength - 1;
        }

        // Cap any single Range response to MaxRangeChunkBytes (4 MB) so concurrent header/tail
        // probes complete quickly without starving or thrashing the piece picker.
        var maxEnd = Math.Min(totalLength - 1, start + MaxRangeChunkBytes - 1);
        if (end > maxEnd)
            end = maxEnd;

        return true;
    }

    private async Task ServeRangeRequestAsync(HttpListenerContext ctx, Stream stream, string contentType, CancellationToken ct)
    {
        try
        {
            var resp = ctx.Response;
            var totalLength = stream.Length;
            resp.ContentType = contentType;
            resp.AddHeader("Accept-Ranges", "bytes");
            resp.AddHeader("Access-Control-Allow-Origin", "*");
            resp.AddHeader("Cache-Control", "no-store");

            var rangeHeader = ctx.Request.Headers["Range"];
            if (TryParseRangeHeader(rangeHeader, totalLength, out var start, out var end))
            {
                resp.StatusCode = (int)HttpStatusCode.PartialContent;
                resp.AddHeader("Content-Range", $"bytes {start}-{end}/{totalLength}");
            }
            else
            {
                start = 0;
                end = Math.Max(0, totalLength - 1);
                resp.StatusCode = (int)HttpStatusCode.OK;
            }

            var toSend = totalLength <= 0 ? 0 : Math.Max(0, end - start + 1);
            resp.ContentLength64 = toSend;

            if (string.Equals(ctx.Request.HttpMethod, "HEAD", StringComparison.OrdinalIgnoreCase) || toSend == 0)
            {
                resp.Close();
                return;
            }

            var buffer = new byte[256 * 1024];
            var position = start;
            var remaining = toSend;

            // Serialize each bounded Range chunk cleanly so MonoTorrent's piece picker focuses
            // continuously on one contiguous region at full line speed (zero seek thrashing).
            await _streamReadLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (stream.Position != position)
                    stream.Seek(position, SeekOrigin.Begin);

                while (remaining > 0 && !ct.IsCancellationRequested)
                {
                    var chunk = (int)Math.Min(buffer.Length, remaining);
                    var read = await stream.ReadAsync(buffer.AsMemory(0, chunk), ct).ConfigureAwait(false);
                    if (read <= 0) break;

                    await resp.OutputStream.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    position += read;
                    remaining -= read;
                }
            }
            finally
            {
                _streamReadLock.Release();
            }

            resp.OutputStream.Close();
        }
        catch
        {
            try { ctx.Response.Abort(); } catch { }
        }
    }

    private void StopLoopbackServer()
    {
        try { _httpCts?.Cancel(); } catch { }
        try { _httpListener?.Stop(); _httpListener?.Close(); } catch { }
        _httpListener = null;
        _httpCts?.Dispose();
        _httpCts = null;
        _httpLoopTask = null;
    }

    private static int FindFreeTcpPort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    private static string GuessMimeType(string fileName) => Path.GetExtension(fileName).ToLowerInvariant() switch
    {
        ".mp4" or ".m4v" => "video/mp4",
        ".webm" => "video/webm",
        ".mkv" => "video/x-matroska",
        ".avi" => "video/x-msvideo",
        ".mov" => "video/quicktime",
        _ => "application/octet-stream"
    };

    public async ValueTask DisposeAsync()
    {
        await StopStreamAsync().ConfigureAwait(false);
        if (_engine is not null)
        {
            try { await _engine.StopAllAsync().ConfigureAwait(false); } catch { }
            _engine.Dispose();
            _engine = null;
        }
        _gate.Dispose();
        _streamReadLock.Dispose();
    }
}
