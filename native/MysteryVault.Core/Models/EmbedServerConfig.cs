namespace MysteryVault.Core.Models;

public sealed record EmbedProvider(
    string Id,
    string Name,
    Uri BaseUri,
    string MoviePathTemplate,
    string TvPathTemplate,
    string? AnimePathTemplate = null,
    bool SandboxSafe = false);

public sealed record ResolvedPlayerUrl(
    string ServerId,
    string ServerName,
    string RawUrl,
    string EffectiveUrl,
    bool WasUnwrapped);
