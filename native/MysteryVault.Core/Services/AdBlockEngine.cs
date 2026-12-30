using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;
using MysteryVault.Core.Models;

namespace MysteryVault.Core.Services;

public sealed partial class AdBlockEngine
{
    public const string DefaultDohUrl = "https://dns.adguard-dns.com/dns-query";
    public const string PeterLoweHostsUrl = "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext";

    private readonly string _hostsCachePath;
    private readonly HttpClient _http;
    private volatile HashSet<string> _adHosts = new(StringComparer.OrdinalIgnoreCase);
    private long _blockedCount;

    public AdBlockEngine(HttpClient httpClient, string? userDataDirectory = null)
    {
        _http = httpClient;
        var dir = string.IsNullOrWhiteSpace(userDataDirectory)
            ? RuntimeConfigLoader.GetDefaultUserDataDirectory()
            : userDataDirectory;
        _hostsCachePath = Path.Combine(dir, "adblock-hosts.txt");
    }

    public int LoadedHostCount => _adHosts.Count;
    public long BlockedRequestCount => Interlocked.Read(ref _blockedCount);

    public void LoadCachedHostsFromDisk()
    {
        try
        {
            if (!File.Exists(_hostsCachePath))
                return;

            var parsed = ParseHostsText(File.ReadAllText(_hostsCachePath));
            if (parsed.Count > 0)
                _adHosts = parsed;
        }
        catch
        {
            // Ignore corrupt cache; background refresh will rebuild it.
        }
    }

    public async Task RefreshHostsInBackgroundAsync(CancellationToken ct = default)
    {
        try
        {
            if (File.Exists(_hostsCachePath))
            {
                var age = DateTime.UtcNow - File.GetLastWriteTimeUtc(_hostsCachePath);
                if (age < TimeSpan.FromHours(24) && _adHosts.Count > 500)
                    return;
            }

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(8));

            using var resp = await _http.GetAsync(PeterLoweHostsUrl, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return;

            var text = await resp.Content.ReadAsStringAsync(cts.Token);
            var hosts = ParseHostsText(text);
            if (hosts.Count < 500)
                return;

            _adHosts = hosts;
            var dir = Path.GetDirectoryName(_hostsCachePath);
            if (!string.IsNullOrEmpty(dir))
                Directory.CreateDirectory(dir);

            var tmp = $"{_hostsCachePath}.tmp";
            await File.WriteAllLinesAsync(tmp, hosts.OrderBy(h => h, StringComparer.Ordinal), cts.Token);
            File.Move(tmp, _hostsCachePath, overwrite: true);
        }
        catch
        {
            // Keep existing cached hosts on network failure.
        }
    }

    public void LoadHostsFromText(string rawHostsText)
    {
        _adHosts = ParseHostsText(rawHostsText);
    }

    public static HashSet<string> ParseHostsText(string rawHostsText)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(rawHostsText))
            return set;

        foreach (var rawLine in rawHostsText.Split('\n'))
        {
            var host = rawLine.Trim().ToLowerInvariant();
            if (host.Length == 0 || host.StartsWith('#'))
                continue;

            if (ValidHostRegex().IsMatch(host))
                set.Add(host);
        }

        return set;
    }

    public AdBlockDecision EvaluateRequest(string url, string? resourceType = null)
    {
        if (string.IsNullOrWhiteSpace(url))
            return new AdBlockDecision(false, "empty");

        if (url.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase) ||
            url.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase))
        {
            return new AdBlockDecision(false, "localhost");
        }

        if (string.Equals(resourceType, "media", StringComparison.OrdinalIgnoreCase) || MediaStreamRegex().IsMatch(url))
            return new AdBlockDecision(false, "media-stream");

        if (string.Equals(resourceType, "ping", StringComparison.OrdinalIgnoreCase))
            return RecordBlock("ping-beacon");

        if (ServiceWorkerRegex().IsMatch(url))
            return RecordBlock("service-worker");

        if (BlockedDownloadRegex().IsMatch(url))
            return RecordBlock("blocked-download");

        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri))
            return new AdBlockDecision(false, "invalid-uri");

        if (uri.Scheme is not ("http" or "https" or "about" or "blob" or "data"))
            return RecordBlock("disallowed-scheme");

        var host = uri.Host.ToLowerInvariant();
        if (BlockedAdHostRegex().IsMatch(host))
            return RecordBlock("blocked-ad-host");

        if (IsHostInSet(host))
            return RecordBlock("hosts-blocklist");

        if (BlockedAdPathRegex().IsMatch(uri.AbsolutePath))
            return RecordBlock("blocked-ad-path");

        return new AdBlockDecision(false, "allowed");
    }

    public bool IsHostInSet(string host)
    {
        var set = _adHosts;
        if (set.Count == 0 || string.IsNullOrWhiteSpace(host))
            return false;

        var current = host.Trim().ToLowerInvariant();
        while (true)
        {
            if (set.Contains(current))
                return true;

            var dot = current.IndexOf('.');
            if (dot < 0 || dot == current.Length - 1)
                return false;

            current = current[(dot + 1)..];
            if (!current.Contains('.'))
                return false;
        }
    }

    public async Task<DnsVerificationReport> VerifyDohAsync(string? dohEndpoint = null, CancellationToken ct = default)
    {
        var endpoint = string.IsNullOrWhiteSpace(dohEndpoint) ? DefaultDohUrl : dohEndpoint.Trim();
        var probeDomains = new[] { "example.com", "doubleclick.net", "popads.net" };
        var probes = new List<DnsProbeResult>();

        foreach (var domain in probeDomains)
        {
            probes.Add(await ProbeDomainOverDohAsync(endpoint, domain, ct));
        }

        var exampleAllowed = probes.FirstOrDefault(p => p.Domain == "example.com")?.IsBlocked == false;
        var adsBlocked = probes.Where(p => p.Domain != "example.com").All(p => p.IsBlocked);

        return new DnsVerificationReport(
            DohActive: exampleAllowed && adsBlocked,
            DohEndpoint: endpoint,
            Probes: probes,
            CheckedAtUtc: DateTimeOffset.UtcNow);
    }

    private async Task<DnsProbeResult> ProbeDomainOverDohAsync(string endpoint, string domain, CancellationToken ct)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(5));

            var url = $"{endpoint}?name={Uri.EscapeDataString(domain)}&type=A";
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/dns-json"));

            using var resp = await _http.SendAsync(req, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return new DnsProbeResult(domain, false, Array.Empty<string>(), $"HTTP {(int)resp.StatusCode}");

            await using var stream = await resp.Content.ReadAsStreamAsync(cts.Token);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: cts.Token);

            var status = doc.RootElement.TryGetProperty("Status", out var st) && st.TryGetInt32(out var s) ? s : -1;
            var addresses = new List<string>();
            if (doc.RootElement.TryGetProperty("Answer", out var ans) && ans.ValueKind == JsonValueKind.Array)
            {
                foreach (var record in ans.EnumerateArray())
                {
                    if (record.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.String)
                    {
                        var ip = data.GetString();
                        if (!string.IsNullOrWhiteSpace(ip))
                            addresses.Add(ip);
                    }
                }
            }

            // AdGuard DoH returns 0.0.0.0, ::, or NXDOMAIN (Status 3) for blocked ad domains.
            var isBlocked = status == 3 || addresses.Count == 0 || addresses.All(a => a is "0.0.0.0" or "::");
            return new DnsProbeResult(domain, isBlocked, addresses);
        }
        catch (Exception ex)
        {
            return new DnsProbeResult(domain, false, Array.Empty<string>(), ex.Message);
        }
    }

    private AdBlockDecision RecordBlock(string reason)
    {
        Interlocked.Increment(ref _blockedCount);
        return new AdBlockDecision(true, reason);
    }

    public const string EmbedOverlayCleanerJs = """
(() => {
  if (window.__mvOverlayCleanerInstalled) return;
  window.__mvOverlayCleanerInstalled = true;
  try {
    Object.defineProperty(window, 'open', { value: () => null, writable: false, configurable: false });
  } catch (_) {
    try { window.open = () => null; } catch (__) {}
  }
  try {
    if (window.Notification) {
      Object.defineProperty(window.Notification, 'requestPermission', {
        value: () => Promise.resolve('denied'),
        configurable: false
      });
    }
  } catch (_) {}
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.register) {
      navigator.serviceWorker.register = () => Promise.reject(new Error('Blocked'));
    }
  } catch (_) {}
  try {
    const origSubmit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function () {
      if (String(this.target || '').toLowerCase() === '_blank') return;
      return origSubmit.apply(this, arguments);
    };
  } catch (_) {}
  const blockBlankLink = e => {
    try {
      const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      const target = String(a.getAttribute('target') || '').toLowerCase();
      const href = String(a.getAttribute('href') || '');
      if (target === '_blank' || /ads\.html|1xbet|popunder|clickunder/i.test(href)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    } catch (_) {}
  };
  document.addEventListener('click', blockBlankLink, true);
  document.addEventListener('auxclick', blockBlankLink, true);
})();
""";

    [GeneratedRegex(@"^(?:[a-z0-9-]+\.)+[a-z]{2,}$", RegexOptions.IgnoreCase)]
    private static partial Regex ValidHostRegex();

    [GeneratedRegex(@"(?:^|\.)(?:1xbet[^.]*\.[^.]+|antiadblocksystems\.com|d3cod80thn7qnd\.cloudfront\.net|kgkjwsubad\.com|ijysugjcq\.com|afders\.org|createlouisville\.org|tagivi\.com|acscdn\.com|adcash\.com|admaven\.com|ad-maven\.com|adsterra\.com|adspyglass\.com|a-ads\.com|alwingulla\.com|amung\.us|bc\.game|bet365\.com|betterbannerscloud\.com|bidswitch\.net|bongacams\.com|casalemedia\.com|chaturbate\.com|clickadilla\.com|clickadu\.com|cloudflareinsights\.com|criteo\.com|doubleclick\.net|ero-advertising\.com|evadav\.com|exoclick\.com|galaksion\.com|googlesyndication\.com|highperformanceformat\.com|hilltopads\.net|histats\.com|juicyads\.com|linebet\.com|livejasmin\.com|magsrv\.com|mc\.yandex\.ru|melbet\.com|mgid\.com|monetag\.com|mostbet\.com|onclickalgo\.com|onclickperformance\.com|openx\.net|outbrain\.com|parimatch\.com|plugrush\.com|popads\.net|popcash\.net|profitablecpmrate\.com|profitablegate\.com|propellerads\.com|pubmatic\.com|pushground\.com|pushhouse\.com|realsrv\.com|revcontent\.com|richads\.com|rollerads\.com|roobet\.com|rubiconproject\.com|sharethrough\.com|smartadserver\.com|stake\.com|stripchat\.com|taboola\.com|tapad\.com|trafficjunky\.net|trafficstars\.com|tsyndicate\.com|twinrdsrv\.com|yieldmo\.com|zergnet\.com|22bet\.com)$", RegexOptions.IgnoreCase)]
    private static partial Regex BlockedAdHostRegex();

    [GeneratedRegex(@"(?:\/ads\.html|\/popunder|\/clickunder|\/inpage[-_]?push|\/push[-_]?notif|\/pop(?:s|up)?\.js|\/afu\.php|\/pfe\/current\/tag\.min\.js|\/vast\.xml|\/vpaid|\/prebid|\/adserver|\/ad[-_]?tag|\/banner\.php|\/pop\.php|\/redirect\.php|\/track\/click)(?:[?#]|$)", RegexOptions.IgnoreCase)]
    private static partial Regex BlockedAdPathRegex();

    [GeneratedRegex(@"\.(?:exe|msi|msix|bat|cmd|ps1|scr|apk|dmg|zip|rar|7z|iso)(?:[?#]|$)", RegexOptions.IgnoreCase)]
    private static partial Regex BlockedDownloadRegex();

    [GeneratedRegex(@"\.(?:m3u8|mpd|ts|m4s|mp4|webm|mkv|vtt|srt|ass|aac|mp3|key)(?:[?#]|$)", RegexOptions.IgnoreCase)]
    private static partial Regex MediaStreamRegex();

    [GeneratedRegex(@"\/(?:sw|service[-_]?worker)\.js(?:[?#]|$)", RegexOptions.IgnoreCase)]
    private static partial Regex ServiceWorkerRegex();
}
