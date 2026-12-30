namespace MysteryVault.Core.Models;

public sealed record TorrentSearchResult
{
    public string Title { get; init; } = string.Empty;
    public string Year { get; init; } = string.Empty;
    public string Quality { get; init; } = "Unknown";
    public int Seeders { get; init; }
    public long SizeBytes { get; init; }
    public string SizeLabel { get; init; } = string.Empty;
    public string MagnetUri { get; init; } = string.Empty;
    public string Provider { get; init; } = string.Empty;
    public string? PosterUrl { get; init; }
}

public sealed record TorrentVideoFile(
    int Index,
    string Path,
    string Name,
    long SizeBytes,
    string SizeLabel);

public sealed record TorrentStreamSession(
    string StreamUrl,
    string Title,
    string FileName,
    long FileSizeBytes);

public sealed record TorrentStreamStats(
    string State,
    long DownloadRateBytesPerSec,
    int ConnectedPeers,
    double ProgressPercent);

public sealed record TorrentCacheInfo(
    string CacheDirectory,
    long TotalBytes,
    int FileCount,
    bool HasActiveStream);
