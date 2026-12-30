using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed partial class EmbedServerRegistry
{
    private readonly HttpClient _http;
    private readonly ConcurrentDictionary<string, (DateTimeOffset ExpiresAt, string UnwrappedUrl)> _unwrapCache = new();

    public IReadOnlyList<EmbedProvider> Providers { get; } = new List<EmbedProvider>
    {
        new("vidcore", "Vidcore", new Uri("https://vidcore.org"), "/embed/movie/{id}", "/embed/tv/{id}/{season}/{episode}", SandboxSafe: true),
        new("vidsrc", "Vidsrc", new Uri("https://vidsrc.mov"), "/embed/movie/{id}", "/embed/tv/{id}/{season}/{episode}", SandboxSafe: false),
        new("twoembed", "2Embed", new Uri("https://www.2embed.cc"), "/embed/{id}", "/embedtv/{id}&s={season}&e={episode}", SandboxSafe: false),
        new("vsembed", "VSEmbed", new Uri("https://vsembed.su"), "/embed/movie/{id}", "/embed/tv/{id}/{season}/{episode}", SandboxSafe: false),
        new("vidlink", "VidLink", new Uri("https://vidlink.pro"), "/movie/{id}", "/tv/{id}/{season}/{episode}", "/anime/{id}/{episode}/{subOrDub}?fallback=true", SandboxSafe: true)
    };

    public EmbedServerRegistry(HttpClient httpClient)
    {
        _http = httpClient;
    }

    public EmbedProvider GetProvider(string? serverId)
    {
        if (!string.IsNullOrWhiteSpace(serverId))
        {
            var match = Providers.FirstOrDefault(p => string.Equals(p.Id, serverId.Trim(), StringComparison.OrdinalIgnoreCase));
            if (match is not null)
                return match;
        }

        return Providers[0];
    }

    public string BuildRawUrl(EmbedProvider provider, string mediaType, string id, int season = 1, int episode = 1, string subOrDub = "sub")
    {
        var safeId = Uri.EscapeDataString(id.Trim());
        string template;
        if (string.Equals(mediaType, "anime", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(provider.AnimePathTemplate))
        {
            template = provider.AnimePathTemplate
                .Replace("{id}", safeId, StringComparison.Ordinal)
                .Replace("{episode}", Math.Max(1, episode).ToString(), StringComparison.Ordinal)
                .Replace("{subOrDub}", string.Equals(subOrDub, "dub", StringComparison.OrdinalIgnoreCase) ? "dub" : "sub", StringComparison.Ordinal);
        }
        else if (string.Equals(mediaType, "tv", StringComparison.OrdinalIgnoreCase))
        {
            template = provider.TvPathTemplate
                .Replace("{id}", safeId, StringComparison.Ordinal)
                .Replace("{season}", Math.Max(1, season).ToString(), StringComparison.Ordinal)
                .Replace("{episode}", Math.Max(1, episode).ToString(), StringComparison.Ordinal);
        }
        else
        {
            template = provider.MoviePathTemplate.Replace("{id}", safeId, StringComparison.Ordinal);
        }

        return new Uri(provider.BaseUri, template).ToString();
    }

    public async Task<ResolvedPlayerUrl> ResolvePlayerUrlAsync(
        string? serverId,
        string mediaType,
        string id,
        int season = 1,
        int episode = 1,
        string subOrDub = "sub",
        CancellationToken ct = default)
    {
        var provider = GetProvider(serverId);
        var rawUrl = BuildRawUrl(provider, mediaType, id, season, episode, subOrDub);
        var effectiveUrl = await UnwrapVidcoreEmbedUrlAsync(rawUrl, provider.Id, ct);

        return new ResolvedPlayerUrl(
            ServerId: provider.Id,
            ServerName: provider.Name,
            RawUrl: rawUrl,
            EffectiveUrl: effectiveUrl,
            WasUnwrapped: !string.Equals(rawUrl, effectiveUrl, StringComparison.Ordinal));
    }

    public async Task<string> UnwrapVidcoreEmbedUrlAsync(string rawUrl, string providerId = "", CancellationToken ct = default)
    {
        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var parsed))
            return rawUrl;

        var isVidcore = string.Equals(providerId, "vidcore", StringComparison.OrdinalIgnoreCase)
            || parsed.Host.Equals("vidcore.org", StringComparison.OrdinalIgnoreCase)
            || parsed.Host.EndsWith(".vidcore.org", StringComparison.OrdinalIgnoreCase);

        if (!isVidcore)
            return rawUrl;

        if (_unwrapCache.TryGetValue(rawUrl, out var cached) && cached.ExpiresAt > DateTimeOffset.UtcNow)
            return cached.UnwrappedUrl;

        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(5));

            using var req = new HttpRequestMessage(HttpMethod.Get, rawUrl);
            req.Headers.TryAddWithoutValidation("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
            req.Headers.TryAddWithoutValidation("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
            req.Headers.Referrer = new Uri($"{parsed.Scheme}://{parsed.Host}/");

            using var resp = await _http.SendAsync(req, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return rawUrl;

            var html = await resp.Content.ReadAsStringAsync(cts.Token);
            var extracted = ExtractCleanInnerIframeUrl(html);
            if (!string.IsNullOrWhiteSpace(extracted))
            {
                _unwrapCache[rawUrl] = (DateTimeOffset.UtcNow.AddMinutes(15), extracted);
                return extracted;
            }
        }
        catch
        {
            // Fall back cleanly to raw URL on network timeout/error.
        }

        return rawUrl;
    }

    public static string? ExtractCleanInnerIframeUrl(string html)
    {
        if (string.IsNullOrWhiteSpace(html))
            return null;

        foreach (Match tagMatch in IframeTagRegex().Matches(html))
        {
            var tag = tagMatch.Value;
            var srcMatch = IframeSrcRegex().Match(tag);
            if (!srcMatch.Success)
                continue;

            var candidate = srcMatch.Groups[1].Value.Trim();
            if (!candidate.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                continue;

            if (AdIframeRegex().IsMatch(candidate))
                continue;

            var isPlayerTag = PlayerIdRegex().IsMatch(tag) || MediaPathRegex().IsMatch(candidate);
            if (!isPlayerTag)
                continue;

            if (Uri.TryCreate(candidate, UriKind.Absolute, out var inner) && inner.Scheme == Uri.UriSchemeHttps)
                return inner.ToString();
        }

        return null;
    }

    [GeneratedRegex(@"<iframe\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex IframeTagRegex();

    [GeneratedRegex(@"\bsrc\s*=\s*[""']([^""']+)[""']", RegexOptions.IgnoreCase)]
    private static partial Regex IframeSrcRegex();

    [GeneratedRegex(@"1xbet|ads\.html", RegexOptions.IgnoreCase)]
    private static partial Regex AdIframeRegex();

    [GeneratedRegex(@"\bid\s*=\s*[""']player[""']", RegexOptions.IgnoreCase)]
    private static partial Regex PlayerIdRegex();

    [GeneratedRegex(@"\/(?:movie|tv)\/", RegexOptions.IgnoreCase)]
    private static partial Regex MediaPathRegex();
}
