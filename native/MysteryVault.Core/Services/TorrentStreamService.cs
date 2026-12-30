using System.Net;
using System.Net.Sockets;
using MonoTorrent;
using MonoTorrent.Client;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed class TorrentStreamService : IAsyncDisposable
{
    private readonly SemaphoreSlim _gate = new(1, 1);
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
        await _gate.WaitAsync(ct);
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
                await _engine.StopAllAsync();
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
        await StopStreamAsync(ct);
        await _gate.WaitAsync(ct);
        try
        {
            if (_engine is not null)
            {
                await _engine.StopAllAsync();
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
        await _gate.WaitAsync(ct);
        try
        {
            var engine = EnsureEngine();
            var magnet = MagnetLink.Parse(magnetUri);
            Directory.CreateDirectory(_cacheDirectory);

            var manager = await engine.AddStreamingAsync(magnet, _cacheDirectory);
            await manager.StartAsync();

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(25));
            await manager.WaitForMetadataAsync(timeoutCts.Token);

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

            await manager.StopAsync();
            await engine.RemoveAsync(manager);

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
        await StopStreamAsync(ct);
        await _gate.WaitAsync(ct);
        try
        {
            var engine = EnsureEngine();
            var magnet = MagnetLink.Parse(magnetUri);
            Directory.CreateDirectory(_cacheDirectory);

            var manager = await engine.AddStreamingAsync(magnet, _cacheDirectory);
            await manager.StartAsync();

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(30));
            await manager.WaitForMetadataAsync(timeoutCts.Token);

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

            // Deprioritize non-selected files so bandwidth focuses on the active video.
            foreach (var f in manager.Files)
            {
                var priority = ReferenceEquals(f, targetFile) ? Priority.High : Priority.DoNotDownload;
                await manager.SetFilePriorityAsync(f, priority);
            }

            var stream = await manager.StreamProvider!.CreateStreamAsync(targetFile, prebuffer: true, ct);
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
        await _gate.WaitAsync(ct);
        try
        {
            StopLoopbackServer();

            if (_activeStream is not null)
            {
                try { await _activeStream.DisposeAsync(); } catch { }
                _activeStream = null;
            }

            if (_activeManager is not null && _engine is not null)
            {
                try
                {
                    await _activeManager.StopAsync();
                    await _engine.RemoveAsync(_activeManager);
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
            AllowPortForwarding = false,
            AutoSaveLoadFastResume = false,
            AutoSaveLoadDhtCache = false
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
                HttpListenerContext? ctx = null;
                try
                {
                    ctx = await listener.GetContextAsync();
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

    private readonly SemaphoreSlim _streamReadLock = new(1, 1);

    private async Task ServeRangeRequestAsync(HttpListenerContext ctx, Stream stream, string contentType, CancellationToken ct)
    {
        try
        {
            var resp = ctx.Response;
            var totalLength = stream.Length;
            resp.ContentType = contentType;
            resp.AddHeader("Accept-Ranges", "bytes");

            long start = 0;
            long end = totalLength - 1;
            var rangeHeader = ctx.Request.Headers["Range"];

            if (!string.IsNullOrWhiteSpace(rangeHeader) && rangeHeader.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase))
            {
                var rangeSpec = rangeHeader[6..].Split(',')[0].Trim();
                var parts = rangeSpec.Split('-');
                if (parts.Length == 2)
                {
                    if (long.TryParse(parts[0], out var parsedStart)) start = parsedStart;
                    if (long.TryParse(parts[1], out var parsedEnd)) end = Math.Min(parsedEnd, totalLength - 1);
                }

                start = Math.Clamp(start, 0, Math.Max(0, totalLength - 1));
                end = Math.Clamp(end, start, Math.Max(0, totalLength - 1));

                resp.StatusCode = (int)HttpStatusCode.PartialContent;
                resp.AddHeader("Content-Range", $"bytes {start}-{end}/{totalLength}");
            }
            else
            {
                resp.StatusCode = (int)HttpStatusCode.OK;
            }

            var toSend = Math.Max(0, end - start + 1);
            resp.ContentLength64 = toSend;

            if (string.Equals(ctx.Request.HttpMethod, "HEAD", StringComparison.OrdinalIgnoreCase))
            {
                resp.Close();
                return;
            }

            var buffer = new byte[64 * 1024];
            var position = start;
            var remaining = toSend;

            while (remaining > 0 && !ct.IsCancellationRequested)
            {
                int read;
                await _streamReadLock.WaitAsync(ct);
                try
                {
                    if (stream.Position != position)
                        stream.Seek(position, SeekOrigin.Begin);

                    var chunk = (int)Math.Min(buffer.Length, remaining);
                    read = await stream.ReadAsync(buffer.AsMemory(0, chunk), ct);
                }
                finally
                {
                    _streamReadLock.Release();
                }

                if (read <= 0) break;
                await resp.OutputStream.WriteAsync(buffer.AsMemory(0, read), ct);
                position += read;
                remaining -= read;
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
        await StopStreamAsync();
        if (_engine is not null)
        {
            try { await _engine.StopAllAsync(); } catch { }
            _engine.Dispose();
            _engine = null;
        }
        _gate.Dispose();
        _streamReadLock.Dispose();
    }
}
