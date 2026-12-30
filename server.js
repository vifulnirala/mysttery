import dotenv from 'dotenv';
dotenv.config();
import express from 'express';
import WebTorrent from 'webtorrent';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3000;
const TORRENT_MAX_PEERS = Math.max(8, Math.min(32, Number(process.env.TORRENT_MAX_PEERS) || 16));
const TORRENT_CACHE_CONFIG_DIR = path.join(os.homedir(), '.mystery-vault');
const TORRENT_CACHE_CONFIG_PATH = path.join(TORRENT_CACHE_CONFIG_DIR, 'torrent-cache-location.json');
function readTorrentCachePath() {
  try {
    const saved = JSON.parse(fs.readFileSync(TORRENT_CACHE_CONFIG_PATH, 'utf8'));
    if (typeof saved.path === 'string' && path.isAbsolute(saved.path)) return path.resolve(saved.path);
  } catch (_) {}
  return path.resolve(process.env.MYSTERY_VAULT_TORRENT_PATH || path.join(os.homedir(), '.mystery-vault', 'torrent-cache'));
}
let torrentCachePath = readTorrentCachePath();
// Lazily initialize WebTorrent only when a user opens a torrent so browsing
// TMDB, Watchlist, or Settings incurs zero DHT/LSD background CPU or sockets.
let torrentClient = null;
let torrentClientIdleTimer = null;
function cancelTorrentClientIdleTeardown() {
  if (torrentClientIdleTimer) {
    clearTimeout(torrentClientIdleTimer);
    torrentClientIdleTimer = null;
  }
}
function scheduleTorrentClientIdleTeardown() {
  cancelTorrentClientIdleTeardown();
  if (!torrentClient || activeTorrents.size > 0) return;
  torrentClientIdleTimer = setTimeout(() => {
    torrentClientIdleTimer = null;
    if (activeTorrents.size === 0 && torrentClient) {
      const clientToClose = torrentClient;
      torrentClient = null;
      try { clientToClose.destroy(); } catch (_) {}
      console.log('[Torrent Lifecycle] Destroyed idle WebTorrent client to free CPU and RAM.');
    }
  }, 60 * 1000);
  torrentClientIdleTimer.unref?.();
}
function getTorrentClient() {
  cancelTorrentClientIdleTeardown();
  if (!torrentClient) {
    torrentClient = new WebTorrent({
      maxConns: TORRENT_MAX_PEERS,
      lsd: false
    });
  }
  return torrentClient;
}
const app = express();

app.use(express.json());
app.use(express.static(path.join(APP_ROOT, 'public'), { etag: true, maxAge: '1h' }));

// Bounded in-memory TTL cache for read-heavy TMDB/discovery endpoints.
const RESPONSE_CACHE_MAX = 60;
const responseCache = new Map();
function getCachedValue(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(key);
    return null;
  }
  return entry.value;
}
function setCachedValue(key, value, ttlMs) {
  if (responseCache.size >= RESPONSE_CACHE_MAX && !responseCache.has(key)) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

// ============================================================================
// 1. CONFIGURATION & TRACKERS
// ============================================================================
const TORZNAB_CONFIG = {
  enabled: false,
  baseUrl: process.env.TORZNAB_URL || 'http://localhost:9696/1/api',
  apiKey: process.env.TORZNAB_API_KEY || 'YOUR_PROWLARR_OR_JACKETT_API_KEY'
};

// YTS movie search API. Override this with YTS_API_BASE if needed.
const YTS_API_BASE =
  process.env.YTS_API_BASE || 'https://yts.lt/api/v2/list_movies.json';

// TMDB search is used to look up title metadata and IDs without exposing credentials
// in the browser. Set TMDB_API_READ_ACCESS_TOKEN in the server environment.
const TMDB_API_READ_ACCESS_TOKEN = process.env.TMDB_API_READ_ACCESS_TOKEN || '';

// Retry transient upstream failures using a bounded logarithmic backoff.
// Delays grow as baseDelayMs * ln(attempt + 1), capped to avoid long stalls.
async function fetchWithLogarithmicBackoff(url, options = {}, label = 'upstream API') {
  const { timeoutMs = 0, signal: callerSignal, maxRetries: optMaxRetries, ...fetchOptions } = options;
  const maxRetries = Number.isInteger(optMaxRetries)
    ? Math.max(0, Math.min(4, optMaxRetries))
    : Math.max(0, Math.min(4, Number(process.env.UPSTREAM_MAX_RETRIES) || 2));
  const baseDelayMs = Math.max(100, Number(process.env.UPSTREAM_RETRY_BASE_MS) || 600);
  const retryableStatuses = [408, 425, 429, 500, 502, 503, 504];
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (callerSignal?.aborted) throw callerSignal.reason || new Error(`${label} request aborted`);

    const controller = new AbortController();
    const forwardAbort = () => controller.abort(callerSignal.reason);
    callerSignal?.addEventListener('abort', forwardAbort, { once: true });
    const timeout = Number(timeoutMs) > 0
      ? setTimeout(() => controller.abort(new Error(`${label} request timed out after ${timeoutMs}ms`)), Number(timeoutMs))
      : null;

    try {
      const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
      if (response.ok || !retryableStatuses.includes(response.status)) return response;
      lastError = new Error(`${label} returned HTTP ${response.status}`);
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason || error;
      lastError = error;
    } finally {
      if (timeout) clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', forwardAbort);
    }

    if (attempt < maxRetries) {
      const delayMs = Math.min(5000, Math.round(baseDelayMs * Math.log(attempt + 2)));
      console.warn(`[${label}] Attempt ${attempt + 1}/${maxRetries + 1} failed; retrying in ${delayMs}ms: ${lastError.message}`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastError || new Error(`${label} request failed`);
}


// Optional licensed external-player adapter. Configure a provider you are authorized
// to embed; the browser never submits an arbitrary iframe URL to the server.
const EMBED_CONFIG_DIR = path.join(os.homedir(), '.mystery-vault');
const EMBED_CONFIG_PATH = path.join(EMBED_CONFIG_DIR, 'embed-servers.json');
let storedEmbedEnvCache;
let storedEmbedEnvLoaded = false;
function readStoredEmbedEnv() {
  if (storedEmbedEnvLoaded) return storedEmbedEnvCache;
  storedEmbedEnvLoaded = true;
  try {
    storedEmbedEnvCache = JSON.parse(fs.readFileSync(EMBED_CONFIG_PATH, 'utf8'));
  } catch (_) {
    storedEmbedEnvCache = null;
  }
  return storedEmbedEnvCache;
}
const BUILTIN_EMBED_PROVIDERS = [
  {
    id: 'vidcore',
    name: 'Vidcore',
    base: new URL('https://vidcore.org'),
    moviePath: '/embed/movie/{id}',
    tvPath: '/embed/tv/{id}/{season}/{episode}',
    idType: ''
  },
  {
    id: 'vidsrc',
    name: 'Vidsrc',
    base: new URL('https://vidsrc.mov'),
    moviePath: '/embed/movie/{id}',
    tvPath: '/embed/tv/{id}/{season}/{episode}',
    idType: ''
  },
  {
    id: 'twoembed',
    name: '2Embed',
    base: new URL('https://www.2embed.cc'),
    moviePath: '/embed/{id}',
    tvPath: '/embedtv/{id}&s={season}&e={episode}',
    idType: ''
  },
  {
    id: 'vsembed',
    name: 'VSEmbed',
    base: new URL('https://vsembed.su'),
    moviePath: '/embed/movie/{id}',
    tvPath: '/embed/tv/{id}/{season}/{episode}',
    idType: ''
  },
  {
    id: 'vidlink',
    name: 'VidLink',
    base: new URL('https://vidlink.pro'),
    moviePath: '/movie/{id}',
    tvPath: '/tv/{id}/{season}/{episode}',
    animePath: '/anime/{id}/{episode}/{subOrDub}?fallback=true',
    idType: ''
  }
];

const ANIME_EMBED_PROVIDERS = [
  {
    id: 'vidlink',
    name: 'VidLink (Anime)',
    base: new URL('https://vidlink.pro'),
    animePath: '/anime/{id}/{episode}/{subOrDub}?fallback=true'
  },
  {
    id: 'animeembed',
    name: 'AnimeEmbed',
    base: new URL('https://animeembed.com'),
    animePath: '/embed/mal/{id}/{episode}?track={subOrDub}'
  }
];

function readEmbedProviders() {
  const env = readStoredEmbedEnv() || process.env;
  const ids = String(env.EMBED_SERVERS || '').split(',').map(value => value.trim()).filter(Boolean);
  const providerIds = ids.length ? ids : ['default'];
  const providers = [];
  const seen = new Set();

  for (const id of providerIds) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(id)) continue;

    const prefix = 'EMBED_' + id.toUpperCase() + '_';
    const legacy = id === 'default';
    const name = env[prefix + 'NAME'] || (legacy ? env.EMBED_PROVIDER_NAME : '') || (legacy ? 'External player' : id);
    const baseUrl = env[prefix + 'BASE_URL'] || (legacy ? env.EMBED_PROVIDER_BASE_URL : '');
    const moviePath = env[prefix + 'MOVIE_PATH_TEMPLATE'] || (legacy ? env.EMBED_MOVIE_PATH_TEMPLATE : '');
    const tvPath = env[prefix + 'TV_PATH_TEMPLATE'] || (legacy ? env.EMBED_TV_PATH_TEMPLATE : '');

    if (!baseUrl || !moviePath || !tvPath || !moviePath.includes('{id}') ||
        !['{id}', '{season}', '{episode}'].every(token => tvPath.includes(token))) continue;

    try {
      const base = new URL(baseUrl);
      if (base.protocol !== 'https:' || base.username || base.password) continue;

      let valid = true;
      for (const template of [moviePath, tvPath]) {
        if (!template.startsWith('/') || template.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(template)) {
          valid = false;
          break;
        }
        const safePath = template.replace(/\{(?:id|season|episode)\}/g, 'placeholder');
        if (new URL(safePath, base).origin !== base.origin) valid = false;
      }

      const idType = String(env[prefix + 'ID_TYPE'] || '').trim().toLowerCase();
      if (valid && !seen.has(id.toLowerCase())) {
        seen.add(id.toLowerCase());
        providers.push({ id, name, base, moviePath, tvPath, idType });
      }
    } catch (_) {
      // Ignore invalid entries; keep valid servers available.
    }
  }

  // Always ensure the hardcoded desktop servers (2Embed, VSEmbed, VidLink, etc.) are present.
  for (const builtin of BUILTIN_EMBED_PROVIDERS) {
    if (!seen.has(builtin.id.toLowerCase())) {
      seen.add(builtin.id.toLowerCase());
      providers.push(builtin);
    }
  }

  return providers;
}
function getEmbedProviderConfig(providerId) {
  const providers = readEmbedProviders();
  return providers.find(provider => provider.id === providerId) || providers[0] || null;
}

const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.openbittorrent.com:6969/announce'
];

const CATALOG = [
  {
    id: 'sintel-sample',
    title: 'Test Stream (Open-Source Sintel)',
    type: 'test',
    mediaType: 'movie',
    tmdbId: '45745',
    year: 2010,
    poster: 'https://images.metahub.space/poster/medium/tt1727587/img',
    magnet: 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fsintel.torrent'
  },
  {
    id: 'scooby-zombie-island',
    title: 'Scooby-Doo on Zombie Island (1998)',
    type: 'movie',
    mediaType: 'movie',
    tmdbId: '16471',
    year: 1998,
    poster: 'https://archive.org/services/img/scooby-doo-on-zombie-island-1998_202309',
    magnet: 'https://archive.org/download/scooby-doo-on-zombie-island-1998_202309/scooby-doo-on-zombie-island-1998_202309_archive.torrent'
  },
  {
    id: 'scooby doo where are you',
    title: 'Scooby-Doo, Where Are You!',
    type: 'tv',
    mediaType: 'tv',
    tmdbId: '926',
    year: 1969,
    poster: '',
    magnet: 'magnet:?xt=urn:btih:965855465B8DEB6D982630F4C40DFBE5C3FB38D4&dn=Scooby-Doo+Where+Are+You+1969+S01-S03+1080p+Blu-Ray+H265+10bit+AAC-Zero00&tr=http%3A%2F%2Fp4p.arenabg.com%3A1337%2Fannounce&tr=udp%3A%2F%2F47.ip-51-68-199.eu%3A6969%2Fannounce&tr=udp%3A%2F%2F9.rarbg.me%3A2780%2Fannounce&tr=udp%3A%2F%2F9.rarbg.to%3A2710%2Fannounce&tr=udp%3A%2F%2F9.rarbg.to%3A2730%2Fannounce&tr=udp%3A%2F%2F9.rarbg.to%3A2920%2Fannounce&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Fopentracker.i2p.rocks%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.cyberia.is%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.internetwarriors.net%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Ftracker.pirateparty.gr%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.tiny-vps.com%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce'
  }
];

// ============================================================================
// 2. RELEASE PARSER & STRICT RELEVANCE ENGINE
// ============================================================================
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from']);

function tokenize(text) {
  return (text || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

function parseReleaseMetadata(rawTitle) {
  const lower = (rawTitle || '').toLowerCase();
  const cleanTitle = rawTitle
    .replace(/\b(19\d{2}|20\d{2}|720p|1080p|2160p|4k|bluray|webrip|web-dl|brrip|dvdrip|x264|x265|hevc|h264|aac|ac3)\b.*$/i, '')
    .replace(/[._-]+/g, ' ')
    .trim();

  const yearMatch = rawTitle.match(/\b(19\d{2}|20\d{2})\b/);

  return {
    cleanTitle: cleanTitle || rawTitle,
    year: yearMatch ? yearMatch[1] : null,
    resolution: lower.includes('2160p') || lower.includes('4k') ? '4K'
      : lower.includes('1080p') ? '1080p'
      : lower.includes('720p') ? '720p' : 'SD',
    isBrowserCompatibleVideo: !(/\b(x265|h265|hevc|10bit|10-bit|avi|wmv)\b/i.test(lower)),
    isPreferredVideo: /\b(mp4|h264|x264|avc)\b/i.test(lower),
    isIncompatibleAudio: /\b(dts|truehd|atmos|eac3|ddp5)\b/i.test(lower),
    isJunkClip: /\b(commercial|commercials|promo|trailer|opening|closing|sample|bumper|podcast|review|cam|hdcam|ts|telesync)\b/i.test(lower)
  };
}

function calculateTitleSimilarity(candidateTitle, userQuery) {
  const queryTokens = tokenize(userQuery);
  const titleTokens = tokenize(candidateTitle);

  if (queryTokens.length === 0 || titleTokens.length === 0) return 0;

  const titleTokenSet = new Set(titleTokens);
  let matchedCount = 0;

  for (const qWord of queryTokens) {
    if (titleTokenSet.has(qWord)) {
      matchedCount++;
    }
  }

  const coverage = matchedCount / queryTokens.length;
  if (coverage < 1.0) {
    if (queryTokens.length >= 4 && coverage >= 0.75) {
      return coverage * 0.7;
    }
    return 0;
  }

  const normalizedTitle = titleTokens.join(' ');
  const normalizedQuery = queryTokens.join(' ');
  const exactPhraseBonus = normalizedTitle.includes(normalizedQuery) ? 0.25 : 0;
  const lengthRatio = Math.min(1, queryTokens.length / Math.max(queryTokens.length, titleTokens.length - 4));

  return Math.min(1.0, (coverage * 0.75) + exactPhraseBonus) * (0.6 + 0.4 * lengthRatio);
}

function scoreTorrentCandidate(candidate, query = '', precomputedMeta = null, precomputedQueryTokens = null) {
  const meta = precomputedMeta || parseReleaseMetadata(candidate.title);
  // Score the title once. Previously the cleaned title and raw title were
  // concatenated, duplicating tokens and making long, unrelated titles score well.
  const queryTokens = precomputedQueryTokens || tokenize(query);
  const titleTokens = tokenize(meta.cleanTitle);
  const similarity = calculateTitleSimilarity(meta.cleanTitle, query);
  const normalizedQuery = queryTokens.join(' ');
  const normalizedTitle = titleTokens.join(' ');
  const startsWithQuery = Boolean(normalizedQuery) &&
    (normalizedTitle === normalizedQuery || normalizedTitle.startsWith(`${normalizedQuery} `));
  const containsPhrase = Boolean(normalizedQuery) && normalizedTitle.includes(normalizedQuery);

  if (query && similarity === 0) return -999;
  if (meta.isJunkClip) return -500;

  let score = Math.round(similarity * 120);
  // Exact/leading title matches should outrank titles that merely mention the phrase.
  if (startsWithQuery) score += 100;
  else if (containsPhrase) score += 15;
  // Penalize long titles such as episode names and making-of featurettes.
  score -= Math.min(90, Math.max(0, titleTokens.length - queryTokens.length) * 7);

  const seeders = Number(candidate.seeders || 0);
  const sizeMB = Number(candidate.sizeMB || 800);

  if (seeders <= 0) score -= 60;
  else score += Math.min(85, Math.round(Math.log10(seeders + 1) * 28));

  if (!meta.isBrowserCompatibleVideo) score -= 120;
  if (meta.isPreferredVideo) score += 45;
  if (meta.isIncompatibleAudio) score -= 45;

  if (meta.resolution === '1080p') score += 35;
  else if (meta.resolution === '720p') score += 40;
  else if (meta.resolution === '4K') score -= 50;

  if (sizeMB >= 200 && sizeMB <= 2500) score += 30;
  else if (sizeMB < 70 || sizeMB > 5000) score -= 60;

  return score;
}

function refineAndRankTorrents(candidates, query) {
  if (!candidates || candidates.length === 0) return { best: null, results: [] };

  const seen = new Set();
  const unique = candidates.filter(c => {
    const key = (c.source || '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const queryTokens = tokenize(query);
  const ranked = unique
    .map(c => {
      const meta = parseReleaseMetadata(c.title);
      const score = scoreTorrentCandidate(c, query, meta, queryTokens);
      return {
        ...c,
        resolution: meta.resolution,
        cleanTitle: meta.cleanTitle,
        score
      };
    })
    .filter(c => c.score > 0)
    .sort((a, b) => {
      // Put YTS releases first, then rank within each provider group by stream score.
      const providerPriority = Number(b.provider === 'YTS') - Number(a.provider === 'YTS');
      return providerPriority || (b.score - a.score);
    });

  console.log(`
[Search Refinement] Kept ${ranked.length} of ${candidates.length} raw results for "${query}":`);
  ranked.slice(0, 5).forEach((c, idx) => {
    console.log(`  #${idx + 1} [Score: ${c.score}] [${c.resolution}] ${c.title} (Seeds: ${c.seeders}, Size: ${c.sizeMB}MB)`);
  });

  return {
    best: ranked[0] || null,
    results: ranked
  };
}

// Search YTS and convert its movie/torrent records into this app's
// existing candidate shape. The returned source is a magnet URI, not a
// direct video URL; the existing server-side WebTorrent routes handle playback.
async function searchYts(query, requestedLimit = 50) {
  const results = [];

  try {
    const url = new URL(YTS_API_BASE);
    url.searchParams.set('query_term', query);
    url.searchParams.set('limit', String(Math.max(1, Math.min(50, Number.parseInt(requestedLimit, 10) || 50))));
    url.searchParams.set('sort_by', 'seeds');
    url.searchParams.set('order_by', 'desc');

    const response = await fetchWithLogarithmicBackoff(url, {
      timeoutMs: Number(process.env.YTS_TIMEOUT_MS) || 7000,
      maxRetries: 1
    }, 'YTS');

    if (!response.ok) {
      throw new Error(`YTS returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (payload?.status !== 'ok') {
      throw new Error(payload?.status_message || 'Unexpected YTS response');
    }

    const movies = payload?.data?.movies || [];
    const trackers = [
      'udp://tracker.opentrackr.org:1337/announce',
      'udp://open.stealth.si:80/announce',
      'udp://tracker.torrent.eu.org:451/announce',
      'udp://tracker.openbittorrent.com:6969/announce'
    ];

    for (const movie of movies) {
      for (const torrent of (movie.torrents || [])) {
        const hash = String(torrent.hash || '').trim();
        if (!/^[a-fA-F0-9]{40}$/.test(hash)) continue;

        const releaseName =
          `${movie.title || 'YTS movie'} (${movie.year || 'Unknown year'}) ` +
          `${torrent.quality || ''} ${torrent.type || ''}`.trim();

        // Keep the exact topic (xt) in its conventional magnet form. Some
        // WebTorrent versions reject a percent-encoded `urn:btih:` prefix,
        // which URLSearchParams would produce (`urn%3Abtih%3A...`). Encode
        // only the display name and tracker values.
        const magnetSource = [
          `xt=urn:btih:${hash}`,
          `dn=${encodeURIComponent(releaseName)}`,
          ...trackers.map(tracker => `tr=${encodeURIComponent(tracker)}`)
        ].join('&');

        let sizeMB = Number(torrent.size_bytes) > 0
          ? Math.round(Number(torrent.size_bytes) / (1024 * 1024))
          : 0;

        // Fallback for API responses that only include a human-readable size.
        if (!sizeMB && torrent.size) {
          const match = String(torrent.size).match(/([\d.]+)\s*(GB|MB|KB)/i);
          if (match) {
            const amount = Number(match[1]);
            const unit = match[2].toUpperCase();
            sizeMB = Math.round(
              unit === 'GB' ? amount * 1024 :
              unit === 'KB' ? amount / 1024 : amount
            );
          }
        }

        results.push({
          title: releaseName,
          year: movie.year || 'YTS',
          seeders: Number(torrent.seeds || 0),
          sizeMB: sizeMB || 800,
          poster: movie.medium_cover_image ||
            movie.large_cover_image ||
            null,
          imdb: movie.imdb_code || null,
          source: `magnet:?${magnetSource}`,
          provider: 'YTS',
          movieId: movie.id,
          quality: torrent.quality || null,
          torrentType: torrent.type || null,
          rating: movie.rating || null,
          genres: Array.isArray(movie.genres) ? movie.genres : []
        });
      }
    }

    console.log(`[YTS Provider] Found ${results.length} torrent variants for "${query}".`);
  } catch (err) {
    // Keep other providers usable if YTS is unavailable.
    const cause = err?.cause?.code || err?.cause?.message;
    console.log(`[YTS Provider Notice] ${err.message}${cause ? ` (cause: ${cause})` : ''}`);
  }

  return results;
}

// ============================================================================
// 3. INDEXER PROVIDERS
// ============================================================================
async function searchApiBay(query, requestedLimit = 50) {
  const results = [];
  const baseUrl = process.env.APIBAY_BASE_URL || 'https://apibay.org';

  try {
    const url = new URL('/q.php', baseUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('cat', '200');
    const torrents = await Promise.race([
      fetchWithLogarithmicBackoff(url, {
        timeoutMs: Number(process.env.APIBAY_TIMEOUT_MS) || 7000,
        maxRetries: 1,
        headers: { 'User-Agent': 'Mystery-Vault/1.0' }
      }, 'APIBay').then(async response => {
        if (!response.ok) throw new Error(`APIBay returned HTTP ${response.status}`);
        return response.json();
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('API Bay request timed out')), Number(process.env.APIBAY_TIMEOUT_MS) || 10000)
      )
    ]);

    const trackers = [
      'udp://tracker.opentrackr.org:1337/announce',
      'udp://tracker.openbittorrent.com:6969/announce',
      'udp://tracker.torrent.eu.org:451/announce'
    ];

    const limit = Math.max(1, Math.min(50, Number.parseInt(requestedLimit, 10) || 50));
    for (const torrent of (Array.isArray(torrents) ? torrents : []).slice(0, limit)) {
      const hash = String(torrent.info_hash || '').trim();
      if (!/^[a-fA-F0-9]{40}$/.test(hash)) continue;

      const sizeBytes = Number(torrent.size || 0);
      const sizeMB = sizeBytes > 0 ? Math.round(sizeBytes / (1024 * 1024)) : 0;
      const releaseName = String(torrent.name || 'API Bay torrent').trim();
      const magnetSource = [
        `xt=urn:btih:${hash}`,
        `dn=${encodeURIComponent(releaseName)}`,
        ...trackers.map(tracker => `tr=${encodeURIComponent(tracker)}`)
      ].join('&');

      const added = Number(torrent.added || 0);
      const year = added > 0 ? new Date(added * 1000).getUTCFullYear() : 'API Bay';

      results.push({
        title: releaseName,
        year,
        seeders: Number(torrent.seeders || 0),
        leechers: Number(torrent.leechers || 0),
        sizeMB: sizeMB || 800,
        poster: null,
        source: `magnet:?${magnetSource}`,
        provider: 'APIBay',
        infoHash: hash,
        imdb: torrent.imdb || null,
        category: Number(torrent.category || 0)
      });
    }

    console.log(`[APIBay Provider] Found ${results.length} results for "${query}".`);
  } catch (err) {
    const cause = err?.cause?.code || err?.cause?.message;
    console.log(`[APIBay Provider Notice] ${err.message}${cause ? ` (cause: ${cause})` : ''}`);
  }

  return results;
}

async function searchTorrentIndexers(query, ytsLimit = 50) {
  const results = [];

  if (query.startsWith('magnet:?') || /^[a-fA-F0-9]{40}$/.test(query.trim())) {
    const source = query.startsWith('magnet:?')
      ? query.trim()
      : `magnet:?xt=urn:btih:${query.trim()}`;
    return [{
      title: `Direct Magnet Stream (${query.slice(0, 24)}...)`,
      year: 'Direct',
      seeders: 100,
      sizeMB: 800,
      poster: 'https://via.placeholder.com/300x450?text=Direct+Magnet',
      source,
      provider: 'Direct magnet'
    }];
  }

  if (TORZNAB_CONFIG.enabled) {
    try {
      const url = `${TORZNAB_CONFIG.baseUrl}?t=search&q=${encodeURIComponent(query)}&cat=2000,5000&apikey=${TORZNAB_CONFIG.apiKey}&extended=1&format=json`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const data = await res.json();
        const items = data?.item || data?.channel?.item || [];
        const list = Array.isArray(items) ? items : [items];
        for (const item of list) {
          const magnetUrl = item.magneturl || item.link;
          if (!magnetUrl) continue;
          results.push({
            title: item.title,
            year: 'Torznab',
            seeders: Number(item.seeders || 20),
            sizeMB: Math.round(Number(item.size || 800000000) / (1024 * 1024)),
            poster: 'https://via.placeholder.com/300x450/1a1b23/facc15?text=Torznab+Stream',
            source: magnetUrl,
            provider: 'Torznab'
          });
        }
      }
    } catch (err) {
      console.log(`[Torznab Notice] Local indexer failed: ${err.message}`);
    }
  }

  // Search providers concurrently so one slow upstream does not delay the others.
  const ytsPromise = searchYts(query, ytsLimit);
  const apiBayPromise = searchApiBay(query, ytsLimit);
  const archivePromise = (async () => {
    const archiveResults = [];
    try {
      const tokens = tokenize(query);
      if (tokens.length > 0) {
        const andTitleClause = tokens.map(t => `"${t}"`).join(' AND ');
        const strictIaQuery = `title:(${andTitleClause}) AND mediatype:(movies) AND -title:(commercial OR promo OR trailer OR podcast OR opening)`;
        const iaUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(strictIaQuery)}&fl[]=identifier,title,year,downloads,item_size&sort[]=downloads+desc&rows=15&page=1&output=json`;
        const res = await fetch(iaUrl, { signal: AbortSignal.timeout(5000) });

        if (res.ok) {
          const data = await res.json();
          const docs = data?.response?.docs || [];
          for (const doc of docs) {
            const sizeMB = Math.round((doc.item_size || 0) / (1024 * 1024));
            if (sizeMB < 50) continue;

            archiveResults.push({
              title: `${doc.title} (${doc.year || 'Classic'}) [MP4 x264]`,
              year: doc.year || 'Archive',
              seeders: doc.downloads || 10,
              sizeMB,
              poster: `https://archive.org/services/img/${doc.identifier}`,
              source: `https://archive.org/download/${doc.identifier}/${doc.identifier}_archive.torrent`,
              provider: 'Internet Archive'
            });
          }
        } else {
          console.log(`[Archive Provider Notice] HTTP ${res.status}`);
        }
      }
    } catch (err) {
      console.error(`[Archive Provider Error] ${err.message}`);
    }
    return archiveResults;
  })();

  const [ytsResults, apiBayResults, archiveResults] = await Promise.all([ytsPromise, apiBayPromise, archivePromise]);
  results.push(...ytsResults, ...apiBayResults, ...archiveResults);
  return results;
}

// ============================================================================
// 4. WEBTORRENT SWARM & LIFECYCLE MANAGER
// ============================================================================
const activeTorrents = new Map();
const curatedIds = new Set(CATALOG.map(item => item.id));

function closeEntryStreams(entry) {
  if (!entry?.openStreams) return;

  // Deselect files before clearing bookkeeping; the caller may then destroy the
  // torrent session to ensure no pieces continue downloading in the background.
  const selectedFiles = new Set(entry.streamFiles?.values?.() || []);
  for (const file of entry.pauseTimers?.keys?.() || []) selectedFiles.add(file);
  for (const timer of entry.pauseTimers?.values?.() || []) clearTimeout(timer);
  entry.pauseTimers?.clear();
  for (const stream of [...entry.openStreams]) {
    try { stream.destroy(); } catch (_) {}
  }
  for (const file of selectedFiles) {
    try { file.deselect(); } catch (_) {}
  }
  entry.openStreams.clear();
  entry.streamFiles?.clear();
}

async function destroyTorrentEntry(key, entry) {
  if (!entry) return;
  if (entry.destroyPromise) return entry.destroyPromise;
  entry.destroyPromise = (async () => {
    if (entry.statsInterval) clearInterval(entry.statsInterval);
    entry.statsInterval = null;
    closeEntryStreams(entry);
    if (entry.torrent && !entry.torrent.destroyed) {
      try {
        await new Promise((resolve, reject) => {
          entry.torrent.destroy({ destroyStore: true }, error => error ? reject(error) : resolve());
        });
      } catch (error) {
        console.error(`[Torrent Cleanup] ${String(key).slice(0, 40)}: ${error.message}`);
      }
    }
    if (activeTorrents.get(key) === entry) activeTorrents.delete(key);
    stopCleanupTimerIfIdle();
  })();
  return entry.destroyPromise;
}

// Any torrent session opened for inspection but not actively streaming is
// removed after a short idle timeout, including curated catalogue items.
const DYNAMIC_IDLE_TIMEOUT_MS = 30 * 1000;
function stopDynamicTorrents() {
  const now = Date.now();
  for (const [key, entry] of activeTorrents.entries()) {
    if (entry.openStreams.size > 0) continue;
    if (now - (entry.lastUsedAt || now) < DYNAMIC_IDLE_TIMEOUT_MS) continue;
    console.log(`[Cleanup] Removing idle torrent session: ${String(key).slice(0, 45)}...`);
    void destroyTorrentEntry(key, entry);
  }
}

function stopActiveStreams() {
  for (const entry of activeTorrents.values()) {
    closeEntryStreams(entry);
    entry.lastUsedAt = Date.now();
  }
}

function resolveTorrentSource(source) {
  // The catalogue is warmed by catalogue ID, while the UI passes magnet URLs.
  // Resolve those URLs back to the warmed entry to avoid adding a second swarm.
  const curated = CATALOG.find(item => item.magnet === source);
  return curated
    ? { key: curated.id, source: curated.magnet, isCurated: true }
    : { key: source, source, isCurated: false };
}

function getReadyTorrent(key, torrentSource, isCurated = curatedIds.has(key)) {
  const existing = activeTorrents.get(key);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing.promise;
  }

  // Keep exactly one swarm resident. Selecting a different title tears down
  // the previous swarm immediately instead of allowing several 30-second idle
  // sessions to overlap on the 512 MB Render instance.
  for (const [otherKey, otherEntry] of [...activeTorrents.entries()]) {
    if (otherKey !== key) void destroyTorrentEntry(otherKey, otherEntry);
  }

  const entry = {
    promise: null,
    torrent: null,
    statsInterval: null,
    openStreams: new Set(),
    streamFiles: new Map(),
    pauseTimers: new Map(),
    isCurated,
    lastUsedAt: Date.now()
  };

  entry.promise = new Promise((resolve, reject) => {
    console.log(`
[Torrent] Opening ${isCurated ? 'curated' : 'search'} source on explicit selection: ${String(torrentSource).slice(0, 80)}`);

    let settled = false;
    let metadataTimeout = null;
    let torrent;
    try {
      torrent = getTorrentClient().add(torrentSource, { announce: DEFAULT_TRACKERS, maxWebConns: 4, path: torrentCachePath, addUID: true, destroyStoreOnDestroy: true });
      entry.torrent = torrent;
    } catch (err) {
      if (activeTorrents.get(key) === entry) activeTorrents.delete(key);
      reject(err);
      return;
    }

    torrent.once('error', (err) => {
      console.error(`[Torrent Error] ${err.message}`);
      if (metadataTimeout) clearTimeout(metadataTimeout);
      if (entry.statsInterval) clearInterval(entry.statsInterval);
      entry.statsInterval = null;
      if (!settled) {
        settled = true;
        reject(err);
      }
      void destroyTorrentEntry(key, entry);
    });

    metadataTimeout = setTimeout(async () => {
      if (settled) return;
      settled = true;
      console.warn('[Torrent] Metadata discovery timed out');
      if (activeTorrents.get(key) === entry) activeTorrents.delete(key);
      try { await new Promise(resolve => torrent.destroy({ destroyStore: true }, () => resolve())); } catch (_) {}
      reject(new Error('Torrent metadata discovery timed out. Try a torrent with more seeders.'));
    }, Math.max(15000, Number(process.env.TORRENT_METADATA_TIMEOUT_MS) || 45000));
    metadataTimeout.unref?.();

    torrent.once('metadata', () => {
      if (settled) return;
      settled = true;
      if (metadataTimeout) clearTimeout(metadataTimeout);
      torrent.setMaxListeners(0);
      console.log(`[Torrent] Metadata ready! Found ${torrent.files.length} files in "${torrent.name}"`);

      // Keep peer discovery alive without downloading files in the background.
      if (torrent.pieces?.length) {
        try { torrent.deselect(0, torrent.pieces.length - 1, false); } catch (_) {}
      }

      entry.statsInterval = setInterval(() => {
        if (!entry.torrent || entry.torrent.destroyed) {
          clearInterval(entry.statsInterval);
          entry.statsInterval = null;
          return;
        }
        if (entry.openStreams.size === 0) return;
        const speedMB = (entry.torrent.downloadSpeed / (1024 * 1024)).toFixed(2);
        const progress = (entry.torrent.progress * 100).toFixed(1);
        console.log(`[Swarm] "${String(entry.torrent.name).slice(0, 25)}" | Peers: ${entry.torrent.numPeers} | Speed: ${speedMB} MB/s | Downloaded: ${progress}% | Active streams: ${entry.openStreams.size} | Curated: ${entry.isCurated}`);
      }, 15000);
      entry.statsInterval.unref?.();
      resolve(torrent);
    });
  });

  activeTorrents.set(key, entry);
  entry.lastUsedAt = Date.now();
  ensureCleanupTimer();
  return entry.promise;
}

// Torrent sessions are created only on explicit user selection; no startup warmup.

// General file-based range streaming
function pipeFileToResponse(key, file, req, res) {
  if (!file) {
    if (!res.headersSent) res.status(404).send('No playable video file found in this torrent');
    return;
  }

  const entry = activeTorrents.get(key);
  if (entry) entry.lastUsedAt = Date.now();
  const ext = String(file.name || '').toLowerCase().split('.').pop();
  const contentType = ext === 'webm' ? 'video/webm' : ext === 'mkv' ? 'video/x-matroska' : 'video/mp4';
  const range = req.headers.range;
  let start = 0;
  let end = file.length - 1;
  let statusCode = 200;

  // Browsers use byte ranges for seeking and often probe with suffix ranges.
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2])) {
      res.setHeader('Content-Range', `bytes */${file.length}`);
      return res.status(416).end();
    }
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
        res.setHeader('Content-Range', `bytes */${file.length}`);
        return res.status(416).end();
      }
      start = Math.max(0, file.length - suffixLength);
    } else {
      start = Number(match[1]);
      if (match[2]) end = Number(match[2]);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= file.length || end < start) {
      res.setHeader('Content-Range', `bytes */${file.length}`);
      return res.status(416).end();
    }
    end = Math.min(end, file.length - 1);
    statusCode = 206;
  }

  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Cache-Control': 'no-store'
  };
  if (statusCode === 206) headers['Content-Range'] = `bytes ${start}-${end}/${file.length}`;
  res.writeHead(statusCode, headers);

  // Explicitly select the requested file so WebTorrent prioritizes the pieces
  // needed by this stream. Metadata discovery alone leaves every piece deselected.
  if (entry?.pauseTimers?.has(file)) {
    clearTimeout(entry.pauseTimers.get(file));
    entry.pauseTimers.delete(file);
  }
  // Avoid selecting the entire movie file: that triggers a full background
  // download. WebTorrent's createReadStream selects the requested byte range
  // and prioritizes pieces needed by the player.
  const stream = file.createReadStream({ start, end, highWaterMark: 256 * 1024 });
  if (entry) {
    entry.openStreams.add(stream);
    entry.streamFiles.set(stream, file);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;

    if (entry) {
      const wasTracked = entry.openStreams.delete(stream);
      entry.streamFiles.delete(stream);
      entry.lastUsedAt = Date.now();
      // Only deselect this file when no other HTTP range/stream is using it.
      const stillInUse = [...entry.streamFiles.values()].some(activeFile => activeFile === file);
      if (wasTracked && !stillInUse) {
        // Browsers often issue a sequence of short range requests while playing.
        // A short grace period prevents deselect/reselect churn between ranges.
        const oldTimer = entry.pauseTimers.get(file);
        if (oldTimer) clearTimeout(oldTimer);
        const timer = setTimeout(() => {
          entry.pauseTimers.delete(file);
          const inUse = [...entry.streamFiles.values()].some(activeFile => activeFile === file);
          if (!inUse) {
            try { file.deselect(); } catch (_) {}
            console.log(`[Bandwidth] Paused file after idle grace period: ${file.name}`);
          }
        }, 15000);
        timer.unref?.();
        entry.pauseTimers.set(file, timer);
      }
    }
    if (!stream.destroyed) {
      try { stream.destroy(); } catch (_) {}
    }
  };

  stream.on('error', (err) => {
    const msg = err?.message || '';
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE' &&
        !msg.includes('Writable stream closed') &&
        !msg.includes('Torrent is removed')) {
      console.error('[Stream Read Error]', msg);
    }
    if (!res.destroyed && !res.writableEnded) {
      if (!res.headersSent) res.status(500).end('Unable to read video stream');
      else res.destroy(err);
    }
    cleanup();
  });

  // IMPORTANT: do not use req.close here. For normal GET requests, IncomingMessage
  // can close after the request has been received, before the response finishes.
  // Listening to it was destroying the media stream prematurely and causing stalls.
  stream.once('close', cleanup);
  res.once('close', cleanup);
  res.once('finish', cleanup);
  stream.pipe(res);
}

// ============================================================================
// 5. EXPRESS API ROUTES
// ============================================================================
function parseCsvRows(content) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const source = String(content || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field.length === 0) quoted = true;
    else if (char === ',') { row.push(field.trim()); field = ''; }
    else if (char === '\n' || char === '\r') {
      row.push(field.trim()); field = '';
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
      if (char === '\r' && source[i + 1] === '\n') i += 1;
    } else field += char;
  }
  row.push(field.trim());
  if (row.some(cell => cell !== '')) rows.push(row);
  if (quoted) throw new Error('CSV contains an unterminated quoted field.');
  return rows;
}

function parseEmbedImport(content) {
  const source = String(content || '').replace(/^\uFEFF/, '').trim();
  const env = {};
  if (!source) throw new Error('The configuration file is empty.');

  // Keep .env support, including values that contain commas.
  if (/^\s*(?:#.*)?(?:EMBED_[A-Z0-9_-]+\s*=)/im.test(source)) {
    for (const rawLine of source.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const equals = line.indexOf('=');
      if (equals <= 0) continue;
      const key = line.slice(0, equals).trim();
      if (!/^EMBED_[A-Z0-9_-]+$/i.test(key)) continue;
      env[key.toUpperCase()] = line.slice(equals + 1).trim().replace(/^(['"])(.*)\1$/, '$2').replace(/\\:/g, ':');
    }
  } else {
    const rows = parseCsvRows(source);
    if (!rows.length) throw new Error('The CSV file contains no rows.');
    const normalize = value => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const headers = rows[0].map(normalize);
    const findColumn = aliases => headers.findIndex(value => aliases.includes(value));
    const idCol = findColumn(['id', 'server_id', 'provider_id']);
    const nameCol = findColumn(['name', 'server_name', 'provider_name']);
    const baseCol = findColumn(['base_url', 'baseurl', 'url']);
    const movieCol = findColumn(['movie_path_template', 'movie_path', 'movie_template']);
    const tvCol = findColumn(['tv_path_template', 'tv_path', 'series_path_template', 'tv_template']);

    if ([idCol, nameCol, baseCol, movieCol, tvCol].every(index => index >= 0)) {
      // Tabular CSV: one provider per row.
      const ids = [];
      for (const cells of rows.slice(1)) {
        const id = String(cells[idCol] || '').trim();
        if (!/^[a-z0-9_-]{1,32}$/i.test(id)) continue;
        const prefix = 'EMBED_' + id.toUpperCase() + '_';
        env[prefix + 'NAME'] = cells[nameCol] || id;
        env[prefix + 'BASE_URL'] = cells[baseCol] || '';
        env[prefix + 'MOVIE_PATH_TEMPLATE'] = cells[movieCol] || '';
        env[prefix + 'TV_PATH_TEMPLATE'] = cells[tvCol] || '';
        ids.push(id);
      }
      env.EMBED_SERVERS = ids.join(',');
    } else {
      // Key/value CSV: EMBED_SERVERS,"vidcore,vidsrc" or EMBED_VIDCORE_NAME,Vidcore.
      const hasHeader = ['key', 'setting', 'variable', 'env', 'environment_variable'].includes(headers[0]) &&
        ['value', 'setting_value'].includes(headers[1]);
      const pairs = hasHeader ? rows.slice(1) : rows;
      for (const cells of pairs) {
        const key = String(cells[0] || '').trim();
        if (!/^EMBED_[A-Z0-9_-]+$/i.test(key)) continue;
        env[key.toUpperCase()] = cells.slice(1).join(',').trim().replace(/^(['"])(.*)\1$/, '$2').replace(/\\:/g, ':');
      }
    }
  }

  if (!env.EMBED_SERVERS) throw new Error('The file must define EMBED_SERVERS or use a provider table with id, name, base_url, movie_path_template and tv_path_template columns.');
  const ids = [...new Set(env.EMBED_SERVERS.split(',').map(value => value.trim()).filter(Boolean))], valid = [];
  for (const id of ids) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(id)) continue;
    const prefix = 'EMBED_' + id.toUpperCase() + '_';
    const base = env[prefix + 'BASE_URL'], movie = env[prefix + 'MOVIE_PATH_TEMPLATE'], tv = env[prefix + 'TV_PATH_TEMPLATE'];
    if (!env[prefix + 'NAME'] || !base || !movie || !tv || !movie.includes('{id}') ||
        !['{id}', '{season}', '{episode}'].every(token => tv.includes(token))) continue;
    try {
      const url = new URL(base);
      const safe = template => template.startsWith('/') && !template.startsWith('//') &&
        new URL(template.replace(/\{(?:id|season|episode)\}/g, 'placeholder'), url).origin === url.origin;
      if (url.protocol === 'https:' && !url.username && !url.password && safe(movie) && safe(tv)) valid.push(id);
    } catch (_) {}
  }
  if (!valid.length) throw new Error('No valid servers found. Each server needs a name, HTTPS base URL, movie path containing {id}, and TV path containing {id}, {season} and {episode}.');
  env.EMBED_SERVERS = valid.join(',');
  return { env, count: valid.length };
}
function saveEmbedEnv(env) { fs.mkdirSync(EMBED_CONFIG_DIR,{recursive:true}); fs.writeFileSync(EMBED_CONFIG_PATH,JSON.stringify(env,null,2),{encoding:'utf8',mode:0o600}); storedEmbedEnvCache = env; storedEmbedEnvLoaded = true; }
app.post('/api/embed-servers/import',(req,res)=>{try{const parsed=parseEmbedImport(req.body?.content);saveEmbedEnv(parsed.env);res.json({count:parsed.count,providers:readEmbedProviders().map(({id,name})=>({id,name}))});}catch(error){res.status(400).json({error:error.message||'Invalid server configuration.'});}});
app.delete('/api/embed-servers/:id',(req,res)=>{const id=String(req.params.id||'');if(!/^[a-z0-9_-]{1,32}$/i.test(id))return res.status(400).json({error:'Invalid server ID.'});const env=readStoredEmbedEnv()||Object.fromEntries(Object.entries(process.env).filter(([key])=>key.startsWith('EMBED_')));const original=String(env.EMBED_SERVERS||'').split(',').map(value=>value.trim()).filter(Boolean);if(!original.includes(id))return res.status(404).json({error:'Server not found.'});env.EMBED_SERVERS=original.filter(value=>value!==id).join(',');saveEmbedEnv(env);res.json({removed:id,providers:readEmbedProviders().map(({id,name})=>({id,name}))});});

app.get('/api/embed-config', (_req, res) => {
  const providers = readEmbedProviders();
  res.json({
    enabled: providers.length > 0,
    providerName: providers[0]?.name || null,
    defaultProviderId: providers[0]?.id || null,
    providers: providers.map(({ id, name }) => ({ id, name })),
    animeProviders: ANIME_EMBED_PROVIDERS.map(({ id, name }) => ({ id, name }))
  });
});

function isTmdbAnimeItem(item) {
  if (!item || typeof item !== 'object') return false;
  const genreIds = Array.isArray(item.genre_ids)
    ? item.genre_ids.map(Number)
    : Array.isArray(item.genres)
      ? item.genres.map(g => Number(g?.id ?? g))
      : [];
  const hasAnimation = genreIds.includes(16);
  if (!hasAnimation) return false;
  const origLang = String(item.original_language || '').toLowerCase();
  const countries = Array.isArray(item.origin_country)
    ? item.origin_country.map(c => String(c).toUpperCase())
    : Array.isArray(item.production_countries)
      ? item.production_countries.map(c => String(c?.iso_3166_1 || '').toUpperCase())
      : [];
  return origLang === 'ja' || countries.includes('JP');
}

function normalizeAnimeTitle(value) {
  return String(value || '')
    .replace(/\s*[·•]\s*S\d+E\d+.*$/i, '')
    .replace(/\(\d{4}\)/g, '')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function resolveMalIdByName(rawTitle, { mediaType = 'tv', year = '', season = 1 } = {}) {
  const cleaned = String(rawTitle || '')
    .replace(/\s*[·•]\s*S\d+E\d+.*$/i, '')
    .replace(/\(\d{4}\)/g, '')
    .trim();
  if (!cleaned) return null;

  const yearNum = Number.parseInt(String(year || '').slice(0, 4), 10) || null;
  const seasonNum = Number.isInteger(Number(season)) ? Number(season) : 1;
  const cacheKey = `jikan-mal:${cleaned.toLowerCase()}:${mediaType}:${yearNum || ''}:${seasonNum}`;
  const cached = getCachedValue(cacheKey);
  if (cached !== null) return cached;

  const queryTerm = mediaType === 'tv' && seasonNum > 1 && seasonNum <= 6 ? `${cleaned} Season ${seasonNum}` : cleaned;

  const fetchJikanCandidates = async q => {
    const url = new URL('https://api.jikan.moe/v4/anime');
    url.searchParams.set('q', q);
    url.searchParams.set('limit', '10');
    const response = await fetchWithLogarithmicBackoff(
      url,
      { headers: { accept: 'application/json', 'User-Agent': 'Mystery-Vault/1.0' }, timeoutMs: 5000, maxRetries: 0 },
      'Jikan MAL lookup'
    );
    if (!response.ok) throw new Error(`Jikan returned HTTP ${response.status}`);
    const payload = await response.json();
    return Array.isArray(payload?.data) ? payload.data : [];
  };

  const fetchMalPrefixCandidates = async q => {
    const url = new URL('https://myanimelist.net/search/prefix.json');
    url.searchParams.set('type', 'anime');
    url.searchParams.set('keyword', q.slice(0, 100));
    const response = await fetchWithLogarithmicBackoff(
      url,
      { headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Mystery-Vault/1.0' }, timeoutMs: 5000, maxRetries: 0 },
      'MAL prefix lookup'
    );
    if (!response.ok) throw new Error(`MAL prefix returned HTTP ${response.status}`);
    const payload = await response.json();
    const cat = Array.isArray(payload?.categories) ? payload.categories.find(c => c?.type === 'anime') : null;
    const items = Array.isArray(cat?.items) ? cat.items : [];
    return items.map(item => ({
      mal_id: Number(item?.id),
      title: String(item?.name || ''),
      title_english: String(item?.name || ''),
      type: String(item?.payload?.media_type || ''),
      year: Number(item?.payload?.start_year) || null,
      members: Math.round(Number(item?.es_score || 0) * 1000)
    }));
  };

  const fetchAniListMalCandidates = async q => {
    const response = await fetchWithLogarithmicBackoff(
      'https://graphql.anilist.co',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mystery-Vault/1.0' },
        body: JSON.stringify({
          query: 'query ($search: String) { Page(perPage: 8) { media(search: $search, type: ANIME) { idMal title { romaji english } format seasonYear popularity } } }',
          variables: { search: q }
        }),
        timeoutMs: 5000,
        maxRetries: 0
      },
      'AniList MAL lookup'
    );
    if (!response.ok) throw new Error(`AniList returned HTTP ${response.status}`);
    const payload = await response.json();
    const list = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : [];
    return list
      .filter(m => Number.isInteger(Number(m?.idMal)) && Number(m.idMal) > 0)
      .map(m => ({
        mal_id: Number(m.idMal),
        title: String(m?.title?.romaji || m?.title?.english || ''),
        title_english: String(m?.title?.english || m?.title?.romaji || ''),
        type: String(m?.format || ''),
        year: Number(m?.seasonYear) || null,
        members: Number(m?.popularity) || 0
      }));
  };

  let candidates = [];
  try {
    candidates = await fetchJikanCandidates(cleaned);
    if (queryTerm !== cleaned) {
      const seasonCandidates = await fetchJikanCandidates(queryTerm).catch(() => []);
      if (seasonCandidates.length) candidates = [...seasonCandidates, ...candidates];
    }
  } catch (error) {
    console.warn(`[Jikan MAL] Lookup failed for "${cleaned}": ${error.message}`);
  }

  if (!candidates.length) {
    try {
      candidates = await fetchMalPrefixCandidates(cleaned);
    } catch (error) {
      console.warn(`[MAL Prefix] Lookup failed for "${cleaned}": ${error.message}`);
    }
  }

  if (!candidates.length) {
    try {
      candidates = await fetchAniListMalCandidates(cleaned);
    } catch (error) {
      console.warn(`[AniList MAL] Lookup failed for "${cleaned}": ${error.message}`);
    }
  }

  if (!candidates.length) {
    return null;
  }

  const targetNorm = normalizeAnimeTitle(queryTerm);
  const baseNorm = normalizeAnimeTitle(cleaned);
  let best = null;
  let bestScore = -Infinity;

  for (const item of candidates) {
    const malId = Number(item?.mal_id);
    if (!Number.isInteger(malId) || malId <= 0) continue;
    const allTitles = [
      item.title,
      item.title_english,
      item.title_japanese,
      ...(Array.isArray(item.titles) ? item.titles.map(t => t?.title) : [])
    ].filter(Boolean).map(normalizeAnimeTitle);

    let score = 0;
    if (allTitles.includes(targetNorm)) score += 120;
    else if (allTitles.includes(baseNorm)) score += 100;
    else if (allTitles.some(t => t.startsWith(baseNorm) || baseNorm.startsWith(t))) score += 65;
    else if (allTitles.some(t => t.includes(baseNorm))) score += 40;

    const itemType = String(item.type || '').toUpperCase();
    if (mediaType === 'movie') {
      if (itemType === 'MOVIE') score += 45;
      else if (itemType === 'TV') score -= 15;
    } else {
      if (itemType === 'TV' || itemType === 'ONA') score += 35;
      else if (itemType === 'MOVIE') score -= 20;
    }

    const itemYear = Number(item.year || item?.aired?.prop?.from?.year) || null;
    if (yearNum && itemYear) {
      const diff = Math.abs(itemYear - yearNum);
      if (diff === 0) score += 30;
      else if (diff === 1) score += 15;
      else if (diff > 4) score -= 10;
    }

    if (Number(item.members) > 0) {
      score += Math.min(20, Math.round(Math.log10(Number(item.members) + 1) * 3));
    }

    if (score > bestScore) {
      bestScore = score;
      best = {
        malId: String(malId),
        title: String(item.title_english || item.title || cleaned),
        type: String(item.type || '')
      };
    }
  }

  return setCachedValue(cacheKey, best, 6 * 60 * 60 * 1000);
}

function buildAnimeEmbedUrl(provider, malId, episodeNumber, subOrDub = 'sub') {
  const ep = Math.max(1, Number.parseInt(String(episodeNumber || 1), 10) || 1);
  const track = String(subOrDub || 'sub').toLowerCase() === 'dub' ? 'dub' : 'sub';
  const relPath = provider.animePath
    .replaceAll('{id}', encodeURIComponent(String(malId)))
    .replaceAll('{episode}', encodeURIComponent(String(ep)))
    .replaceAll('{subOrDub}', encodeURIComponent(track));
  const url = new URL(relPath, provider.base);
  if (url.origin !== provider.base.origin || url.protocol !== 'https:') {
    throw new Error('Invalid anime embed provider URL.');
  }
  return url.toString();
}

async function resolveTmdbDetailsForAnimeCheck(mediaType, id) {
  if (!TMDB_API_READ_ACCESS_TOKEN || !/^\d{1,12}$/.test(String(id || ''))) return null;
  const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
  const cacheKey = `tmdb-anime-meta:${endpoint}:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached !== null) return cached;
  try {
    const response = await fetchWithLogarithmicBackoff(
      `https://api.themoviedb.org/3/${endpoint}/${encodeURIComponent(id)}?language=en-US`,
      { headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' }, timeoutMs: 8000 },
      `TMDB ${endpoint} anime check`
    );
    if (!response.ok) return null;
    const data = await response.json();
    const info = {
      isAnime: isTmdbAnimeItem(data),
      title: String(endpoint === 'movie' ? (data.title || data.original_title || '') : (data.name || data.original_name || '')),
      year: String((endpoint === 'movie' ? data.release_date : data.first_air_date) || '').slice(0, 4)
    };
    return setCachedValue(cacheKey, info, 6 * 60 * 60 * 1000);
  } catch (_) {
    return null;
  }
}

app.get('/api/anime-search', async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.status(400).json({ error: 'Enter at least two characters to search.' });
  if (query.length > 120) return res.status(400).json({ error: 'Search query is too long.' });

  const cacheKey = `jikan-search:${query.toLowerCase()}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=180');
    return res.json(cached);
  }

  let results = [];
  try {
    const url = new URL('https://api.jikan.moe/v4/anime');
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '16');
    const response = await fetchWithLogarithmicBackoff(
      url,
      { headers: { accept: 'application/json', 'User-Agent': 'Mystery-Vault/1.0' }, timeoutMs: 5000, maxRetries: 0 },
      'Jikan anime search'
    );
    if (!response.ok) throw new Error(`Jikan returned HTTP ${response.status}`);
    const data = await response.json();
    const raw = Array.isArray(data?.data) ? data.data : [];
    results = raw
      .filter(item => Number.isInteger(Number(item?.mal_id)) && Number(item.mal_id) > 0)
      .map(item => {
        const typeStr = String(item.type || '').toUpperCase();
        const mediaType = typeStr === 'MOVIE' ? 'movie' : 'tv';
        const yearVal = item.year || item?.aired?.prop?.from?.year || '';
        const poster = item?.images?.webp?.image_url || item?.images?.jpg?.image_url || null;
        const genres = [
          ...(Array.isArray(item.genres) ? item.genres.map(g => g?.name) : []),
          ...(Array.isArray(item.themes) ? item.themes.map(g => g?.name) : [])
        ].filter(Boolean);
        return {
          malId: String(item.mal_id),
          mediaType,
          animeType: item.type || (mediaType === 'movie' ? 'Movie' : 'TV'),
          title: String(item.title_english || item.title || 'Untitled'),
          year: yearVal ? String(yearVal) : '',
          episodes: Number.isInteger(Number(item.episodes)) && Number(item.episodes) > 0 ? Number(item.episodes) : null,
          score: Number.isFinite(Number(item.score)) ? Number(item.score) : null,
          overview: String(item.synopsis || ''),
          posterUrl: poster,
          genres,
          provider: 'Anime',
          isAnime: true
        };
      });
  } catch (jikanError) {
    console.warn('Jikan anime search error, falling back to MAL prefix:', jikanError.message);
    try {
      const url = new URL('https://myanimelist.net/search/prefix.json');
      url.searchParams.set('type', 'anime');
      url.searchParams.set('keyword', query.slice(0, 100));
      const response = await fetchWithLogarithmicBackoff(
        url,
        { headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Mystery-Vault/1.0' }, timeoutMs: 5000, maxRetries: 0 },
        'MAL prefix search'
      );
      if (response.ok) {
        const data = await response.json();
        const cat = Array.isArray(data?.categories) ? data.categories.find(c => c?.type === 'anime') : null;
        const items = Array.isArray(cat?.items) ? cat.items : [];
        results = items
          .filter(item => Number.isInteger(Number(item?.id)) && Number(item.id) > 0)
          .map(item => {
            const typeStr = String(item?.payload?.media_type || '').toUpperCase();
            const mediaType = typeStr === 'MOVIE' ? 'movie' : 'tv';
            return {
              malId: String(item.id),
              mediaType,
              animeType: item?.payload?.media_type || (mediaType === 'movie' ? 'Movie' : 'TV'),
              title: String(item.name || 'Untitled'),
              year: item?.payload?.start_year ? String(item.payload.start_year) : '',
              episodes: null,
              score: Number.isFinite(Number(item?.payload?.score)) ? Number(item.payload.score) : null,
              overview: String(item?.payload?.aired || ''),
              posterUrl: item.image_url || item.thumbnail_url || null,
              genres: ['Animation', 'Anime'],
              provider: 'Anime',
              isAnime: true
            };
          });
      }
    } catch (malError) {
      console.warn('MAL prefix search fallback failed:', malError.message);
      return res.status(502).json({ error: 'Could not search anime right now.' });
    }
  }

  const payload = setCachedValue(cacheKey, { results }, 5 * 60 * 1000);
  res.set('Cache-Control', 'public, max-age=180');
  res.json(payload);
});

app.get('/api/anime/mal-lookup', async (req, res) => {
  const title = String(req.query.title || '').trim();
  const mediaType = req.query.mediaType === 'movie' ? 'movie' : 'tv';
  const year = String(req.query.year || '').trim();
  const season = Number(req.query.season || 1);
  const episode = Number(req.query.episode || 1);
  const subOrDub = String(req.query.subOrDub || 'sub').toLowerCase() === 'dub' ? 'dub' : 'sub';
  if (!title) return res.status(400).json({ error: 'Provide an anime title.' });
  const mal = await resolveMalIdByName(title, { mediaType, year, season });
  if (!mal) return res.status(404).json({ error: 'Could not find a MyAnimeList match via Jikan.' });
  const urls = {};
  for (const provider of ANIME_EMBED_PROVIDERS) {
    urls[provider.id] = buildAnimeEmbedUrl(provider, mal.malId, episode, subOrDub);
  }
  res.json({ ...mal, episode, subOrDub, urls });
});

async function resolveExternalPlaybackId(mediaType, id, idType = '') {
  // TMDB search results contain numeric TMDB IDs, while the configured external
  // players commonly expect IMDb IDs (the old manual player explicitly asked
  // for an IMDb ID). Resolve numeric TMDB IDs to IMDb IDs server-side so the
  // browser never needs to know or expose the TMDB credentials.
  if (String(idType).toLowerCase() !== 'tmdb' && !/^\d{1,12}$/.test(id)) return id;
  if (!TMDB_API_READ_ACCESS_TOKEN) return id;
  const cacheKey = `ext:${mediaType}:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached) return cached;
  const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
  const response = await fetchWithLogarithmicBackoff(
    `https://api.themoviedb.org/3/${endpoint}/${encodeURIComponent(id)}/external_ids`,
    {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 10000
    },
    `TMDB ${mediaType} external IDs`
  );
  if (!response.ok) throw new Error(`TMDB ${mediaType} external ID lookup failed: HTTP ${response.status}`);
  const data = await response.json();
  return setCachedValue(cacheKey, String(data?.imdb_id || id).trim(), 60 * 60 * 1000);
}

// Unwrap Vidcore's outer ad wrapper (vidcore.org) to its clean inner <iframe id="player"> URL.
async function unwrapVidcoreEmbedUrl(rawUrl, providerId = '') {
  try {
    const parsed = new URL(rawUrl);
    if (providerId !== 'vidcore' && !/(?:^|\.)vidcore\.org$/i.test(parsed.hostname)) return rawUrl;
    const cacheKey = `vidcore-unwrap:${rawUrl}`;
    const cached = getCachedValue(cacheKey);
    if (cached) return cached;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(rawUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Referer': `${parsed.origin}/`
        }
      });
      if (response.ok) {
        const html = await response.text();
        const iframeTags = html.match(/<iframe\b[^>]*>/gi) || [];
        for (const tag of iframeTags) {
          const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
          if (!srcMatch) continue;
          const candidate = srcMatch[1].trim();
          if (!/^https:\/\//i.test(candidate) || /1xbet|ads\.html/i.test(candidate)) continue;
          if (/\bid\s*=\s*["']player["']/i.test(tag) || /\/(?:movie|tv)\//i.test(candidate)) {
            const inner = new URL(candidate);
            if (inner.protocol === 'https:') {
              return setCachedValue(cacheKey, inner.toString(), 15 * 60 * 1000);
            }
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (_) {}
  return rawUrl;
}

app.post('/api/external-player', async (req, res) => {
  const requestedServerId = String(req.body?.serverId || '').trim().toLowerCase();
  const mediaType = req.body?.mediaType === 'tv' ? 'tv' : req.body?.mediaType === 'movie' ? 'movie' : null;
  const id = String(req.body?.id || '').trim();
  const idType = String(req.body?.idType || '').trim();
  if (!mediaType || !/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return res.status(400).json({ error: 'Provide a valid IMDb/TMDB-style ID and choose movie or TV.' });
  let season = null, episode = null;
  if (mediaType === 'tv') {
    season = req.body?.season === undefined || req.body?.season === null || req.body?.season === '' ? 1 : Number(req.body.season);
    episode = req.body?.episode === undefined || req.body?.episode === null || req.body?.episode === '' ? 1 : Number(req.body.episode);
    if (!Number.isInteger(season) || season < 0 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999)
      return res.status(400).json({ error: 'TV playback requires a valid season (0–999) and episode (1–9999).' });
  }

  let title = String(req.body?.title || '').trim();
  let year = String(req.body?.year || '').trim();
  let isAnime = req.body?.isAnime === true;
  const directMalId = String(req.body?.malId || (idType.toLowerCase() === 'mal' ? id : '')).trim();
  const hasDirectMalId = /^\d{1,12}$/.test(directMalId);
  if (hasDirectMalId) isAnime = true;
  const subOrDub = String(req.body?.subOrDub || 'sub').toLowerCase() === 'dub' ? 'dub' : 'sub';

  // Auto-detect anime from TMDB metadata if the client did not pass isAnime or title.
  if (!hasDirectMalId && (!isAnime || !title) && /^\d{1,12}$/.test(id)) {
    const tmdbMeta = await resolveTmdbDetailsForAnimeCheck(mediaType, id);
    if (tmdbMeta) {
      if (tmdbMeta.isAnime) isAnime = true;
      if (!title && tmdbMeta.title) title = tmdbMeta.title;
      if (!year && tmdbMeta.year) year = tmdbMeta.year;
    }
  }

  if (isAnime || requestedServerId === 'animeembed') {
    const mal = hasDirectMalId
      ? { malId: directMalId, title: title || `MAL #${directMalId}` }
      : (title ? await resolveMalIdByName(title, { mediaType, year, season: season ?? 1 }) : null);
    if (!mal?.malId) {
      return res.status(404).json({ error: `Could not find a MyAnimeList ID for "${title || id}" via Jikan.` });
    }
    const animeEpisode = mediaType === 'tv' ? (episode ?? 1) : 1;
    const animeQueries = {};
    for (const provider of ANIME_EMBED_PROVIDERS) {
      animeQueries[provider.id] = buildAnimeEmbedUrl(provider, mal.malId, animeEpisode, subOrDub);
    }
    const chosenProvider = ANIME_EMBED_PROVIDERS.find(p => p.id === requestedServerId) || ANIME_EMBED_PROVIDERS[0];
    return res.json({
      url: animeQueries[chosenProvider.id],
      providerName: chosenProvider.name,
      providerId: chosenProvider.id,
      mediaType,
      playbackId: mal.malId,
      isAnime: true,
      malId: mal.malId,
      malTitle: mal.title,
      subOrDub,
      animeQueries,
      providers: ANIME_EMBED_PROVIDERS.map(({ id: pid, name }) => ({ id: pid, name }))
    });
  }

  const config = getEmbedProviderConfig(requestedServerId);
  if (!config) return res.status(503).json({ error: 'No valid external player servers are configured. Check EMBED_SERVERS and EMBED_<ID>_* variables.' });

  let playbackId = id;
  if (config.idType === 'imdb') {
    try {
      playbackId = await resolveExternalPlaybackId(mediaType, id, idType);
    } catch (error) {
      console.error(`[External Player] ID resolution failed for ${mediaType} ${id}: ${error.message}`);
      return res.status(502).json({ error: 'Could not resolve the TMDB title to an external playback ID. Try again in a moment.' });
    }
    if (!playbackId) return res.status(404).json({ error: 'No external playback ID is available for this TMDB title.' });
  }

  const template = mediaType === 'movie' ? config.moviePath : config.tvPath;
  const relPath = template.replaceAll('{id}', encodeURIComponent(playbackId))
    .replaceAll('{season}', encodeURIComponent(String(season ?? '')))
    .replaceAll('{episode}', encodeURIComponent(String(episode ?? '')));
  try {
    const url = new URL(relPath, config.base);
    if (url.origin !== config.base.origin || url.protocol !== 'https:') return res.status(500).json({ error: 'Configured embed path must remain on the configured HTTPS provider origin.' });
    const finalUrl = await unwrapVidcoreEmbedUrl(url.toString(), config.id);
    res.json({ url: finalUrl, providerName: config.name, providerId: config.id, mediaType, playbackId, isAnime });
  } catch (_) { res.status(500).json({ error: 'The configured provider path is invalid.' }); }
});

app.get('/api/title-search', async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.status(400).json({ error: 'Enter at least two characters to search.' });
  if (query.length > 120) return res.status(400).json({ error: 'Search query is too long.' });
  if (!TMDB_API_READ_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'TMDB search is not configured. Set TMDB_API_READ_ACCESS_TOKEN on the server and restart it.' });
  }

  const cacheKey = `title-search:${query.toLowerCase()}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=120');
    return res.json(cached);
  }
  // Search movies and TV shows concurrently so the user never needs to choose a type first.
  try {
    const searchOne = async mediaType => {
      const url = new URL(`https://api.themoviedb.org/3/search/${mediaType}`);
      url.searchParams.set('query', query);
      url.searchParams.set('include_adult', 'false');
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('page', '1');
      const response = await fetchWithLogarithmicBackoff(url, {
        headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
        timeoutMs: 10000
      }, `TMDB ${mediaType} search`);
      if (!response.ok) throw new Error(`TMDB ${mediaType} search failed: HTTP ${response.status}`);
      const data = await response.json();
      const rawResults = Array.isArray(data.results) ? data.results : [];
      // Exclude movies with a release date after today. TV shows are unaffected.
      const today = new Date().toISOString().slice(0, 10);
      const eligibleResults = mediaType === 'movie'
        ? rawResults.filter(item => !item.release_date || item.release_date <= today)
        : rawResults;
      return eligibleResults.slice(0, 10).map(item => ({
        tmdbId: String(item.id),
        mediaType,
        title: String(mediaType === 'movie' ? (item.title || item.original_title || 'Untitled') : (item.name || item.original_name || 'Untitled')),
        year: String((mediaType === 'movie' ? item.release_date : item.first_air_date) || '').slice(0, 4),
        overview: String(item.overview || ''),
        posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w342${item.poster_path}` : null,
        backdropUrl: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
        genreIds: Array.isArray(item.genre_ids) ? item.genre_ids.map(Number).filter(Number.isFinite) : [],
        isAnime: isTmdbAnimeItem(item),
        popularity: Number(item.popularity || 0)
      }));
    };

    const [movieOutcome, showOutcome] = await Promise.allSettled([searchOne('movie'), searchOne('tv')]);
    const movies = movieOutcome.status === 'fulfilled' ? movieOutcome.value : [];
    const shows = showOutcome.status === 'fulfilled' ? showOutcome.value : [];
    if (!movies.length && !shows.length && movieOutcome.status === 'rejected' && showOutcome.status === 'rejected') {
      throw movieOutcome.reason || showOutcome.reason;
    }
    const results = [...movies, ...shows]
      .sort((a, b) => b.popularity - a.popularity)
      .slice(0, 16)
      .map(({ popularity, ...item }) => item);
    const payload = setCachedValue(cacheKey, { results }, 5 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=120');
    res.json(payload);
  } catch (error) {
    console.error('TMDB title search error:', error.message);
    res.status(502).json({ error: 'Could not search both movies and TV shows on TMDB. Try again in a moment.' });
  }
});


function filterReleasedSeasons(rawSeasons) {
  const today = new Date().toISOString().slice(0, 10);
  return (Array.isArray(rawSeasons) ? rawSeasons : [])
    .filter(season => {
      const num = Number(season.season_number);
      const count = Number(season.episode_count || 0);
      if (!Number.isInteger(num) || count <= 0) return false;
      const airDate = String(season.air_date || '').trim();
      // Exclude seasons that have not aired yet (future or TBA air date).
      if (num > 0 && (!airDate || airDate > today)) return false;
      if (num === 0 && airDate && airDate > today) return false;
      return true;
    })
    .map(season => ({
      seasonNumber: Number(season.season_number),
      name: String(season.name || `Season ${season.season_number}`),
      episodeCount: Number(season.episode_count || 0),
      airDate: String(season.air_date || '')
    }))
    .sort((a, b) => {
      if (a.seasonNumber === 0 && b.seasonNumber !== 0) return 1;
      if (b.seasonNumber === 0 && a.seasonNumber !== 0) return -1;
      return a.seasonNumber - b.seasonNumber;
    });
}

// Fetch the season list (only already-released seasons) for a TMDB TV series.
app.get('/api/tv/:id/seasons', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const id = String(req.params.id || '');
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'Invalid TMDB TV ID.' });
  const cacheKey = `tv-seasons-v2:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(`https://api.themoviedb.org/3/tv/${id}?language=en-US`, {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 10000
    }, 'TMDB TV seasons');
    if (!response.ok) throw new Error(`TMDB returned HTTP ${response.status}`);
    const data = await response.json();
    const payload = setCachedValue(cacheKey, {
      seasons: filterReleasedSeasons(data.seasons)
    }, 30 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (error) {
    console.error('TMDB season list error:', error.message);
    res.status(502).json({ error: 'Could not load seasons from TMDB. Please try again.' });
  }
});

// Fetch named episodes (only already-released episodes) for one season of a TMDB TV series.
app.get('/api/tv/:id/seasons/:seasonNumber/episodes', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const id = String(req.params.id || '');
  const seasonNumber = Number(req.params.seasonNumber);
  if (!/^\d{1,12}$/.test(id) || !Number.isInteger(seasonNumber) || seasonNumber < 0 || seasonNumber > 999) {
    return res.status(400).json({ error: 'Invalid TV series or season number.' });
  }
  const cacheKey = `tv-episodes-v2:${id}:${seasonNumber}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(`https://api.themoviedb.org/3/tv/${id}/season/${seasonNumber}?language=en-US`, {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 10000
    }, 'TMDB TV episodes');
    if (!response.ok) throw new Error(`TMDB returned HTTP ${response.status}`);
    const data = await response.json();
    const today = new Date().toISOString().slice(0, 10);
    const episodes = (Array.isArray(data.episodes) ? data.episodes : [])
      .filter(episode => {
        const airDate = String(episode.air_date || '').trim();
        if (seasonNumber > 0 && airDate && airDate > today) return false;
        if (seasonNumber > 0 && !airDate) return false;
        if (seasonNumber === 0 && airDate && airDate > today) return false;
        return true;
      })
      .map(episode => ({
        episodeNumber: Number(episode.episode_number),
        name: String(episode.name || 'Untitled episode'),
        overview: String(episode.overview || ''),
        airDate: String(episode.air_date || ''),
        runtime: Number(episode.runtime || 0) || null,
        stillUrl: episode.still_path ? `https://image.tmdb.org/t/p/w300${episode.still_path}` : null
      }));
    const payload = setCachedValue(cacheKey, { episodes }, 30 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (error) {
    console.error('TMDB episode list error:', error.message);
    res.status(502).json({ error: 'Could not load episode names from TMDB. Please try again.' });
  }
});

// Full movie/TV details endpoint for the Prime Video-style details page.
app.get('/api/title-details/:mediaType/:id', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const mediaType = req.params.mediaType === 'tv' ? 'tv' : req.params.mediaType === 'movie' ? 'movie' : null;
  const id = String(req.params.id || '');
  if (!mediaType || !/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'Invalid media type or TMDB ID.' });
  const cacheKey = `title-details:${mediaType}:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(`https://api.themoviedb.org/3/${mediaType}/${id}?language=en-US`, {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 10000
    }, 'TMDB title details');
    if (!response.ok) throw new Error(`TMDB returned HTTP ${response.status}`);
    const data = await response.json();
    const genres = (Array.isArray(data.genres) ? data.genres : []).map(g => ({
      id: Number(g.id),
      name: String(g.name || '')
    })).filter(g => g.id > 0 && g.name);
    const seasons = mediaType === 'tv' ? filterReleasedSeasons(data.seasons) : [];
    const payload = setCachedValue(cacheKey, {
      tmdbId: String(data.id),
      mediaType,
      title: String(mediaType === 'movie' ? (data.title || data.original_title || 'Untitled') : (data.name || data.original_name || 'Untitled')),
      tagline: String(data.tagline || ''),
      overview: String(data.overview || ''),
      year: String((mediaType === 'movie' ? data.release_date : data.first_air_date) || '').slice(0, 4),
      releaseDate: String((mediaType === 'movie' ? data.release_date : data.first_air_date) || ''),
      rating: Number.isFinite(Number(data.vote_average)) ? Number(Number(data.vote_average).toFixed(1)) : null,
      voteCount: Number(data.vote_count || 0),
      runtime: mediaType === 'movie'
        ? (Number(data.runtime || 0) || null)
        : (Array.isArray(data.episode_run_time) && Number(data.episode_run_time[0]) > 0 ? Number(data.episode_run_time[0]) : null),
      status: String(data.status || ''),
      genres,
      genreIds: genres.map(g => g.id),
      isAnime: isTmdbAnimeItem({ ...data, genre_ids: genres.map(g => g.id) }),
      posterUrl: data.poster_path ? `https://image.tmdb.org/t/p/w342${data.poster_path}` : null,
      backdropUrl: data.backdrop_path ? `https://image.tmdb.org/t/p/w1280${data.backdrop_path}` : null,
      numberOfSeasons: mediaType === 'tv' ? seasons.filter(s => s.seasonNumber > 0).length : null,
      numberOfEpisodes: mediaType === 'tv' ? seasons.reduce((sum, s) => sum + (s.seasonNumber > 0 ? s.episodeCount : 0), 0) : null,
      seasons
    }, 30 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (error) {
    console.error('TMDB title details error:', error.message);
    res.status(502).json({ error: 'Could not load title details from TMDB.' });
  }
});

// Lightweight hybrid recommendation engine combining the current title and the hidden last-50 watch history.
app.post('/api/recommendations', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.json({ results: [] });
  const current = req.body?.current && typeof req.body.current === 'object' ? req.body.current : {};
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(0, 50) : [];
  const curTmdbId = /^\d{1,12}$/.test(String(current.tmdbId || '')) ? String(current.tmdbId) : '';
  const curType = current.mediaType === 'tv' ? 'tv' : 'movie';
  const curIsAnime = Boolean(current.isAnime);
  const curGenreSet = new Set(
    (Array.isArray(current.genreIds) ? current.genreIds : [])
      .map(g => Number(g))
      .filter(g => Number.isInteger(g) && g > 0)
  );

  // Build genre affinity weights from the last 50 watched titles using exponential recency decay.
  const genreAffinity = new Map();
  const watchedKeys = new Set();
  if (curTmdbId) watchedKeys.add(`${curType}:${curTmdbId}`);
  let animeHistoryCount = 0;
  let movieHistoryCount = 0;
  let tvHistoryCount = 0;
  const historySeeds = [];

  history.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const hType = entry.mediaType === 'tv' ? 'tv' : 'movie';
    const hId = /^\d{1,12}$/.test(String(entry.tmdbId || '')) ? String(entry.tmdbId) : '';
    if (hId) watchedKeys.add(`${hType}:${hId}`);
    if (entry.isAnime) animeHistoryCount += 1;
    if (hType === 'tv') tvHistoryCount += 1; else movieHistoryCount += 1;
    const recencyWeight = Math.exp(-idx / 18) * (1 + Math.min(Math.max(0, (Number(entry.watchCount) || 1) - 1), 3) * 0.2);
    const gids = Array.isArray(entry.genreIds) ? entry.genreIds : [];
    gids.forEach(g => {
      const gn = Number(g);
      if (Number.isInteger(gn) && gn > 0) {
        genreAffinity.set(gn, (genreAffinity.get(gn) || 0) + recencyWeight);
      }
    });
    const maxSeeds = curTmdbId ? 2 : 3;
    if (hId && `${hType}:${hId}` !== `${curType}:${curTmdbId}` && historySeeds.length < maxSeeds) {
      historySeeds.push({ tmdbId: hId, mediaType: hType });
    }
  });

  const topAffinityGenres = [...genreAffinity.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([g]) => g);

  const cacheKey = `recs:${curType}:${curTmdbId || current.title || 'none'}:${topAffinityGenres.join(',')}:${historySeeds.map(s => s.tmdbId).join(',')}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(cached);
  }

  const today = new Date().toISOString().slice(0, 10);
  const fetchTmdbList = async (url, label) => {
    try {
      const response = await fetchWithLogarithmicBackoff(url, {
        headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
        timeoutMs: 8000
      }, label);
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data.results) ? data.results : [];
    } catch (_) {
      return [];
    }
  };

  try {
    const tasks = [];
    if (curTmdbId) {
      tasks.push(fetchTmdbList(`https://api.themoviedb.org/3/${curType}/${curTmdbId}/recommendations?language=en-US&page=1`, 'TMDB current recs').then(list => ({ kind: 'curRec', fallbackType: curType, list })));
      tasks.push(fetchTmdbList(`https://api.themoviedb.org/3/${curType}/${curTmdbId}/similar?language=en-US&page=1`, 'TMDB current similar').then(list => ({ kind: 'curSim', fallbackType: curType, list })));
    } else if (curIsAnime) {
      tasks.push(fetchTmdbList(`https://api.themoviedb.org/3/discover/tv?with_genres=16&sort_by=popularity.desc&include_adult=false&language=en-US&page=1`, 'TMDB anime recs').then(list => ({ kind: 'curRec', fallbackType: 'tv', list })));
    }
    historySeeds.forEach(seed => {
      tasks.push(fetchTmdbList(`https://api.themoviedb.org/3/${seed.mediaType}/${seed.tmdbId}/recommendations?language=en-US&page=1`, 'TMDB history recs').then(list => ({ kind: 'histRec', fallbackType: seed.mediaType, list })));
    });
    if (!curTmdbId && topAffinityGenres.length) {
      const discType = tvHistoryCount > movieHistoryCount ? 'tv' : 'movie';
      tasks.push(fetchTmdbList(`https://api.themoviedb.org/3/discover/${discType}?with_genres=${topAffinityGenres[0]}&sort_by=popularity.desc&include_adult=false&language=en-US&page=1`, 'TMDB affinity recs').then(list => ({ kind: 'histRec', fallbackType: discType, list })));
    }

    const batches = await Promise.all(tasks);
    const candidates = new Map();
    const animePref = history.length ? animeHistoryCount / history.length : 0;

    for (const batch of batches) {
      batch.list.forEach((raw, idx) => {
        const mType = raw.media_type === 'tv' || raw.media_type === 'movie' ? raw.media_type : batch.fallbackType;
        if (!raw.id || !['movie', 'tv'].includes(mType)) return;
        const releaseDate = String((mType === 'movie' ? raw.release_date : raw.first_air_date) || '');
        if (mType === 'movie' && releaseDate && releaseDate > today) return;
        const key = `${mType}:${raw.id}`;
        if (curTmdbId && key === `${curType}:${curTmdbId}`) return;

        const gids = Array.isArray(raw.genre_ids) ? raw.genre_ids.map(Number).filter(n => n > 0) : [];
        const isAnimeItem = isTmdbAnimeItem(raw);
        let entry = candidates.get(key);
        if (!entry) {
          entry = {
            item: {
              tmdbId: String(raw.id),
              mediaType: mType,
              title: String(mType === 'movie' ? (raw.title || raw.original_title || 'Untitled') : (raw.name || raw.original_name || 'Untitled')),
              year: releaseDate.slice(0, 4),
              overview: String(raw.overview || ''),
              posterUrl: raw.poster_path ? `https://image.tmdb.org/t/p/w185${raw.poster_path}` : null,
              backdropUrl: raw.backdrop_path ? `https://image.tmdb.org/t/p/w1280${raw.backdrop_path}` : null,
              rating: Number.isFinite(Number(raw.vote_average)) ? Number(Number(raw.vote_average).toFixed(1)) : null,
              genreIds: gids,
              isAnime: isAnimeItem
            },
            score: 0,
            fromCurRec: false,
            fromHistRec: false,
            baseScored: false
          };
          candidates.set(key, entry);
        }

        const posDecay = Math.max(0.35, 1 - idx * 0.03);
        if (batch.kind === 'curRec') {
          entry.score += 4.5 * posDecay;
          entry.fromCurRec = true;
        } else if (batch.kind === 'curSim') {
          entry.score += 3.0 * posDecay;
          entry.fromCurRec = true;
        } else if (batch.kind === 'histRec') {
          entry.score += 2.2 * posDecay;
          entry.fromHistRec = true;
        }

        if (!entry.baseScored) {
          entry.baseScored = true;
          // Boost matching genres with current title.
          let curOverlap = 0;
          gids.forEach(g => { if (curGenreSet.has(g)) curOverlap += 1; });
          entry.score += Math.min(curOverlap, 3) * 1.1;

          // Boost matching genres with secret last-50 history affinity.
          let histScore = 0;
          gids.forEach(g => { histScore += genreAffinity.get(g) || 0; });
          entry.score += Math.min(histScore * 0.6, 3.2);

          if (isAnimeItem && (curIsAnime || animePref >= 0.35)) entry.score += 1.0;
          if (mType === curType) entry.score += 0.4;
          entry.score += Math.min(Number(raw.vote_average || 0), 10) * 0.15;

          // Gently demote already-watched items so fresh picks surface first.
          if (watchedKeys.has(key)) entry.score -= 2.0;
        }
      });
    }

    const results = [...candidates.values()]
      .filter(c => c.item.posterUrl || c.item.backdropUrl)
      .sort((a, b) => b.score - a.score)
      .slice(0, 18)
      .map(c => ({
        ...c.item,
        reason: c.fromCurRec && c.fromHistRec
          ? 'Matches your history'
          : c.fromCurRec
            ? 'Similar title'
            : 'For you'
      }));

    const payload = setCachedValue(cacheKey, { results }, 15 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=300');
    res.json(payload);
  } catch (error) {
    console.error('Recommendations error:', error.message);
    res.json({ results: [] });
  }
});

// Home discovery feeds used by the desktop home page. These mirror the mobile port's TMDB shelves.
app.get('/api/discover', async (req, res) => {
  const genreId = Number.parseInt(String(req.query.genreId || ''), 10);
  if (!Number.isInteger(genreId) || genreId < 1 || genreId > 999999) return res.status(400).json({ error: 'Choose a valid genre.' });
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB discovery is not configured.' });
  const cacheKey = `discover:${genreId}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(cached);
  }
  try {
    const discoverOne = async mediaType => {
      const url = new URL(`https://api.themoviedb.org/3/discover/${mediaType}`);
      url.searchParams.set('with_genres', String(genreId));
      url.searchParams.set('sort_by', 'popularity.desc');
      url.searchParams.set('include_adult', 'false');
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('page', '1');
      const response = await fetchWithLogarithmicBackoff(url, {
        headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
        timeoutMs: 10000
      }, `TMDB ${mediaType} genre discovery`);
      if (!response.ok) throw new Error(`TMDB ${mediaType} discovery failed: HTTP ${response.status}`);
      const data = await response.json();
      const today = new Date().toISOString().slice(0, 10);
      return (Array.isArray(data.results) ? data.results : [])
        .filter(item => mediaType !== 'movie' || !item.release_date || item.release_date <= today)
        .slice(0, 18)
        .map(item => ({
          tmdbId: String(item.id),
          mediaType,
          title: String(mediaType === 'movie' ? (item.title || item.original_title || 'Untitled') : (item.name || item.original_name || 'Untitled')),
          year: String((mediaType === 'movie' ? item.release_date : item.first_air_date) || '').slice(0, 4),
          overview: String(item.overview || ''),
          posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w185${item.poster_path}` : null,
          backdropUrl: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
          isAnime: isTmdbAnimeItem(item),
          popularity: Number(item.popularity || 0)
        }));
    };
    const [movieOutcome, showOutcome] = await Promise.allSettled([discoverOne('movie'), discoverOne('tv')]);
    const movies = movieOutcome.status === 'fulfilled' ? movieOutcome.value : [];
    const shows = showOutcome.status === 'fulfilled' ? showOutcome.value : [];
    if (!movies.length && !shows.length && movieOutcome.status === 'rejected' && showOutcome.status === 'rejected') {
      throw movieOutcome.reason || showOutcome.reason;
    }
    const payload = setCachedValue(cacheKey, { results: [...movies, ...shows].sort((a, b) => b.popularity - a.popularity).slice(0, 24).map(({ popularity, ...item }) => item) }, 15 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=300');
    res.json(payload);
  } catch (error) {
    console.error('TMDB genre discovery error:', error.message);
    res.status(502).json({ error: 'Could not load this genre from TMDB. Try again in a moment.' });
  }
});

app.get('/api/trending', async (_req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const cacheKey = 'trending:week';
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(
      'https://api.themoviedb.org/3/trending/all/week?language=en-US',
      { headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' }, timeoutMs: 10000 },
      'TMDB trending'
    );
    if (!response.ok) throw new Error(`TMDB trending failed: HTTP ${response.status}`);
    const data = await response.json();
    const today = new Date().toISOString().slice(0, 10);
    const results = (Array.isArray(data.results) ? data.results : [])
      .filter(item => ['movie', 'tv'].includes(item.media_type) && (item.media_type !== 'movie' || !item.release_date || item.release_date <= today))
      .slice(0, 20)
      .map(item => ({
        tmdbId: String(item.id),
        mediaType: item.media_type,
        title: String(item.media_type === 'movie' ? (item.title || item.original_title || 'Untitled') : (item.name || item.original_name || 'Untitled')),
        year: String((item.media_type === 'movie' ? item.release_date : item.first_air_date) || '').slice(0, 4),
        overview: String(item.overview || ''),
        posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w185${item.poster_path}` : null,
        backdropUrl: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
        isAnime: isTmdbAnimeItem(item)
      }));
    const payload = setCachedValue(cacheKey, { results }, 15 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=300');
    res.json(payload);
  } catch (error) {
    console.error('TMDB trending error:', error.message);
    res.status(502).json({ error: 'Could not load trending titles.' });
  }
});


// Resolve poster and backdrop artwork from a TMDB ID (or IMDb ID via /find) with a 6-hour cache.
async function fetchTmdbArtworkById(tmdbId, preferredType = '') {
  const cleanId = String(tmdbId || '').trim();
  if (!/^\d{1,12}$/.test(cleanId) || !TMDB_API_READ_ACCESS_TOKEN) return null;
  const types = preferredType === 'tv' ? ['tv', 'movie'] : preferredType === 'movie' ? ['movie', 'tv'] : ['movie', 'tv'];
  const cacheKey = `tmdb-art:${types[0]}:${cleanId}`;
  const cached = getCachedValue(cacheKey);
  if (cached !== null) return cached;

  for (const mediaType of types) {
    try {
      const response = await fetchWithLogarithmicBackoff(
        `https://api.themoviedb.org/3/${mediaType}/${encodeURIComponent(cleanId)}?language=en-US`,
        {
          headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
          timeoutMs: 8000
        },
        `TMDB ${mediaType} artwork`
      );
      if (!response.ok) continue;
      const data = await response.json();
      const result = {
        tmdbId: cleanId,
        mediaType,
        posterUrl: data.poster_path ? `https://image.tmdb.org/t/p/w342${data.poster_path}` : null,
        backdropUrl: data.backdrop_path ? `https://image.tmdb.org/t/p/w1280${data.backdrop_path}` : null,
        overview: String(data.overview || '')
      };
      if (result.posterUrl || result.backdropUrl) {
        return setCachedValue(cacheKey, result, 6 * 60 * 60 * 1000);
      }
    } catch (_) {}
  }
  return setCachedValue(cacheKey, { tmdbId: cleanId, mediaType: types[0], posterUrl: null, backdropUrl: null, overview: '' }, 15 * 60 * 1000);
}

async function fetchTmdbArtworkByImdb(imdbId) {
  const cleanImdb = String(imdbId || '').trim();
  if (!/^tt\d{5,12}$/i.test(cleanImdb) || !TMDB_API_READ_ACCESS_TOKEN) return null;
  const cacheKey = `tmdb-imdb-art:${cleanImdb.toLowerCase()}`;
  const cached = getCachedValue(cacheKey);
  if (cached !== null) return cached;

  try {
    const response = await fetchWithLogarithmicBackoff(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(cleanImdb)}?external_source=imdb_id&language=en-US`,
      {
        headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
        timeoutMs: 8000
      },
      'TMDB IMDb artwork find'
    );
    if (response.ok) {
      const data = await response.json();
      const movie = Array.isArray(data.movie_results) ? data.movie_results[0] : null;
      const tv = Array.isArray(data.tv_results) ? data.tv_results[0] : null;
      const match = movie || tv;
      if (match) {
        return setCachedValue(cacheKey, {
          tmdbId: String(match.id),
          mediaType: movie ? 'movie' : 'tv',
          posterUrl: match.poster_path ? `https://image.tmdb.org/t/p/w342${match.poster_path}` : null,
          backdropUrl: match.backdrop_path ? `https://image.tmdb.org/t/p/w1280${match.backdrop_path}` : null,
          overview: String(match.overview || '')
        }, 6 * 60 * 60 * 1000);
      }
    }
  } catch (_) {}
  return setCachedValue(cacheKey, { tmdbId: null, mediaType: null, posterUrl: null, backdropUrl: null, overview: '' }, 15 * 60 * 1000);
}

app.get('/api/tmdb-image', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const tmdbId = String(req.query.tmdbId || '').trim();
  const imdbId = String(req.query.imdbId || '').trim();
  const mediaType = req.query.mediaType === 'tv' ? 'tv' : req.query.mediaType === 'movie' ? 'movie' : '';

  let result = null;
  if (tmdbId) result = await fetchTmdbArtworkById(tmdbId, mediaType);
  else if (imdbId) result = await fetchTmdbArtworkByImdb(imdbId);
  else return res.status(400).json({ error: 'Provide tmdbId or imdbId.' });

  res.set('Cache-Control', 'public, max-age=3600');
  res.json(result || { tmdbId: tmdbId || null, mediaType: mediaType || null, posterUrl: null, backdropUrl: null });
});

app.get('/api/library', (req, res) => {
  const query = req.query.q ? req.query.q.toLowerCase() : '';
  const filtered = CATALOG.filter(item =>
    item.title.toLowerCase().includes(query)
  );
  res.json(filtered);
});

app.get('/api/torrent-search', async (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) return res.status(400).json({ error: 'Search query is required' });
  const requestedLimit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 50));

  console.log(`
[Search] Querying indexers for: "${query}" (YTS limit ${requestedLimit})...`);
  const candidates = await searchTorrentIndexers(query, requestedLimit);
  const { best, results } = refineAndRankTorrents(candidates, query);

  res.json({ best, results });
});

// NEW ENDPOINT: Inspect torrent and return file-system view of all video files
app.get('/api/torrent-files', async (req, res) => {
  const source = req.query.source;
  if (!source) return res.status(400).json({ error: 'Missing torrent source' });

  try {
    const resolved = resolveTorrentSource(source);
    const torrent = await getReadyTorrent(resolved.key, resolved.source, resolved.isCurated);
    
    // Filter out video files
    const videoFiles = [];
    torrent.files.forEach((file, index) => {
      const lower = file.name.toLowerCase();
      if ((lower.endsWith('.mp4') || lower.endsWith('.mkv') || lower.endsWith('.webm')) && !lower.includes('sample')) {
        videoFiles.push({
          index,
          name: file.name,
          path: file.path,
          sizeMB: Math.round(file.length / (1024 * 1024))
        });
      }
    });

    res.json({
      torrentName: torrent.name,
      files: videoFiles
    });
  } catch (err) {
    console.error('Failed to load torrent files:', err.message);
    res.status(500).json({ error: 'Failed to retrieve torrent file list' });
  }
});

function isLoopbackRequest(req) {
  const address = String(req.socket.remoteAddress || '');
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
app.get('/api/torrent-cache', (req, res) => {
  if (!isLoopbackRequest(req)) return res.sendStatus(403);
  res.json({ path: torrentCachePath, activeSessions: activeTorrents.size });
});
app.post('/api/torrent-cache/location', async (req, res) => {
  if (!isLoopbackRequest(req)) return res.sendStatus(403);
  if (activeTorrents.size) return res.status(409).json({ error: 'Stop playback before changing the torrent cache location.' });
  const parent = String(req.body?.parentDirectory || '').trim();
  if (!path.isAbsolute(parent)) return res.status(400).json({ error: 'Choose a valid absolute folder path.' });
  const nextPath = path.join(path.resolve(parent), 'MysteryVaultTorrentCache');
  try {
    await fs.promises.mkdir(nextPath, { recursive: true });
    await fs.promises.mkdir(TORRENT_CACHE_CONFIG_DIR, { recursive: true });
    const temporaryConfig = TORRENT_CACHE_CONFIG_PATH + '.tmp';
    await fs.promises.writeFile(temporaryConfig, JSON.stringify({ path: nextPath }, null, 2), { mode: 0o600 });
    await fs.promises.rename(temporaryConfig, TORRENT_CACHE_CONFIG_PATH);
    const previousPath = torrentCachePath;
    torrentCachePath = nextPath;
    let previousCacheCleaned = true;
    if (previousPath !== nextPath) {
      // Both locations are dedicated Mystery Vault cache roots; remove old
      // leftovers so moving from C: actually reclaims the previous disk space.
      try {
        await fs.promises.rm(previousPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch (cleanupError) {
        previousCacheCleaned = false;
        console.warn('[Torrent Cache] New location saved, but old cache could not be removed:', cleanupError.message);
      }
    }
    res.json({ path: torrentCachePath, previousCacheCleaned });
  } catch (error) { res.status(400).json({ error: error.message || 'Could not use that folder.' }); }
});
app.post('/api/torrent-cache/clear', async (req, res) => {
  if (!isLoopbackRequest(req)) return res.sendStatus(403);
  try {
    await Promise.all([...activeTorrents.entries()].map(([key, entry]) => destroyTorrentEntry(key, entry)));
    await fs.promises.rm(torrentCachePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    await fs.promises.mkdir(torrentCachePath, { recursive: true });
    res.json({ cleared: true, path: torrentCachePath });
  } catch (error) {
    console.error('[Torrent Cache] Clear failed:', error);
    res.status(500).json({ error: error.message || 'Could not clear torrent cache.' });
  }
});

// Stream a specific curated media item
app.get('/api/stream/:id', async (req, res) => {
  const media = CATALOG.find(item => item.id === req.params.id);
  if (!media) return res.status(404).send('Media item not found');

  try {
    const torrent = await getReadyTorrent(media.id, media.magnet, true);
    const videoFiles = torrent.files.filter(f => f.name.endsWith('.mp4') || f.name.endsWith('.mkv') || f.name.endsWith('.webm'));
    const file = videoFiles.sort((a, b) => b.length - a.length)[0];
    pipeFileToResponse(media.id, file, req, res);
  } catch (err) {
    if (!res.headersSent) res.status(500).send('Failed to load torrent metadata');
  }
});

// Stream a specific file index from a dynamic torrent
app.get('/api/stream-file', async (req, res) => {
  const source = req.query.source;
  const fileIndex = parseInt(req.query.fileIndex, 10);

  if (!source || isNaN(fileIndex)) {
    return res.status(400).send('Missing source or fileIndex parameter');
  }

  try {
    const resolved = resolveTorrentSource(source);
    const torrent = await getReadyTorrent(resolved.key, resolved.source, resolved.isCurated);
    const file = torrent.files[fileIndex];
    if (!file) return res.status(404).send('File index not found in torrent');

    pipeFileToResponse(resolved.key, file, req, res);
  } catch (err) {
    if (!res.headersSent) res.status(500).send('Failed to stream selected file');
  }
});

app.post('/api/stop-stream', async (req, res) => {
  // Closing the player destroys every torrent session so no swarm can continue
  // downloading in the background. A later play action creates a fresh session.
  await Promise.all([...activeTorrents.entries()].map(([key, entry]) => destroyTorrentEntry(key, entry)));
  console.log('[Player Closed] All streams and torrent sessions destroyed; background downloading stopped.');
  res.json({ stopped: true, torrentSessionsRetained: false });
});

// Reap idle dynamic sessions only while at least one torrent session is active.
// When idle, zero background intervals wake the Node event loop.
let dynamicCleanupInterval = null;
function ensureCleanupTimer() {
  if (dynamicCleanupInterval) return;
  dynamicCleanupInterval = setInterval(() => {
    stopDynamicTorrents();
    stopCleanupTimerIfIdle();
  }, 15 * 1000);
  dynamicCleanupInterval.unref?.();
}
function stopCleanupTimerIfIdle() {
  if (activeTorrents.size === 0) {
    if (dynamicCleanupInterval) {
      clearInterval(dynamicCleanupInterval);
      dynamicCleanupInterval = null;
    }
    scheduleTorrentClientIdleTeardown();
  }
}

let memoryLogInterval = null;
if (process.env.DEBUG_MEMORY_LOG === '1') {
  memoryLogInterval = setInterval(() => {
    const m = process.memoryUsage();
    console.log(`[Memory] RSS ${(m.rss / 1048576).toFixed(1)} MB | Heap ${(m.heapUsed / 1048576).toFixed(1)} MB | External ${(m.external / 1048576).toFixed(1)} MB | ArrayBuffers ${(m.arrayBuffers / 1048576).toFixed(1)} MB | Torrents ${activeTorrents.size} | Peer cap ${TORRENT_MAX_PEERS}`);
  }, 30000);
  memoryLogInterval.unref?.();
}

let activeHttpServer = null;

export async function startServer({ host = process.env.HOST || '0.0.0.0', port = Number(process.env.PORT) || DEFAULT_PORT } = {}) {
  if (activeHttpServer?.listening) {
    const address = activeHttpServer.address();
    return { server: activeHttpServer, host, port: address.port, close: closeServer };
  }
  // A previous forced exit may have interrupted store deletion. This directory
  // is exclusively owned by Mystery Vault, so remove its stale contents on boot.
  await fs.promises.rm(torrentCachePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  await fs.promises.mkdir(torrentCachePath, { recursive: true });
  activeHttpServer = await new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('error', reject);
    server.once('listening', () => resolve(server));
  });
  const address = activeHttpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Server listening on http://${host}:${actualPort}`);
  console.log(`[Torrent Lifecycle] Cache: ${torrentCachePath}; one bounded swarm at a time; max peers ${TORRENT_MAX_PEERS}; no startup warmup.`);
  return { server: activeHttpServer, host, port: actualPort, close: closeServer };
}

export async function closeServer() {
  if (dynamicCleanupInterval) { clearInterval(dynamicCleanupInterval); dynamicCleanupInterval = null; }
  if (memoryLogInterval) { clearInterval(memoryLogInterval); memoryLogInterval = null; }
  await Promise.all([...activeTorrents.entries()].map(([key, entry]) => destroyTorrentEntry(key, entry)));
  if (activeHttpServer?.listening) await new Promise(resolve => activeHttpServer.close(() => resolve()));
  activeHttpServer = null;
  cancelTorrentClientIdleTeardown();
  if (torrentClient) {
    try { await torrentClient.destroy(); } catch (_) {}
    torrentClient = null;
  }
}

// Keep the normal web-server command working; importing this module from Electron
// no longer starts a listener as a side effect.
const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  const host = process.env.HOST || '0.0.0.0';
  startServer({ host }).catch(error => { console.error('[Server Startup Error]', error); process.exitCode = 1; });
  const shutdown = async signal => {
    console.log(`[Shutdown] ${signal} received; closing torrent sessions...`);
    await closeServer();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
