import dotenv from 'dotenv';
dotenv.config();
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dns from 'node:dns';

// Prefer IPv4 on dual-stack hosts (fixes Node undici "fetch failed" timeouts on Render/cloud hosts).
try { dns.setDefaultResultOrder('ipv4first'); } catch (_) {}

const JIKAN_COOLDOWN_MS = 5 * 60 * 1000;
let jikanCooldownUntil = 0;

function describeFetchError(error) {
  if (!error) return 'unknown error';
  const cause = error.cause?.code || error.cause?.message || '';
  return cause ? `${error.message} (${cause})` : String(error.message || error);
}

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3000;
const TMDB_API_READ_ACCESS_TOKEN = process.env.TMDB_API_READ_ACCESS_TOKEN || '';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));
app.use(express.static(path.join(APP_ROOT, 'public'), { etag: true, maxAge: '10m' }));

// Bounded in-memory TTL cache for read-heavy TMDB and anime endpoints.
const RESPONSE_CACHE_MAX = 80;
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

// Retry transient upstream failures using a bounded logarithmic backoff.
async function fetchWithLogarithmicBackoff(url, options = {}, label = 'upstream API') {
  const { timeoutMs = 0, signal: callerSignal, maxRetries: optMaxRetries, ...fetchOptions } = options;
  const maxRetries = Number.isInteger(optMaxRetries)
    ? Math.max(0, Math.min(3, optMaxRetries))
    : Math.max(0, Math.min(3, Number(process.env.UPSTREAM_MAX_RETRIES) || 1));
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
      const delayMs = Math.min(4000, Math.round(baseDelayMs * Math.log(attempt + 2)));
      console.warn(`[${label}] Attempt ${attempt + 1}/${maxRetries + 1} failed; retrying in ${delayMs}ms: ${lastError.message}`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastError || new Error(`${label} request failed`);
}

// ============================================================================
// 1. IFRAME EMBED PROVIDERS (MOVIES, TV & ANIME)
// ============================================================================
const EMBED_CONFIG_DIR = path.join(os.tmpdir(), 'mystery-vault-web');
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
    } catch (_) {}
  }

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
  if (!valid.length) throw new Error('No valid servers found.');
  env.EMBED_SERVERS = valid.join(',');
  return { env, count: valid.length };
}

function saveEmbedEnv(env) {
  fs.mkdirSync(EMBED_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(EMBED_CONFIG_PATH, JSON.stringify(env, null, 2), { encoding: 'utf8', mode: 0o600 });
  storedEmbedEnvCache = env;
  storedEmbedEnvLoaded = true;
}

// ============================================================================
// 2. ANIME DETECTION & MAL ID RESOLUTION (JIKAN -> MAL PREFIX -> ANILIST)
// ============================================================================
function isTmdbAnimeItem(item) {
  if (!item || typeof item !== 'object') return false;
  const genreIds = Array.isArray(item.genre_ids)
    ? item.genre_ids.map(Number)
    : Array.isArray(item.genres)
      ? item.genres.map(g => Number(g?.id ?? g))
      : [];
  if (!genreIds.includes(16)) return false;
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
    candidates = await fetchMalPrefixCandidates(cleaned);
    if (queryTerm !== cleaned) {
      const seasonCandidates = await fetchMalPrefixCandidates(queryTerm).catch(() => []);
      if (seasonCandidates.length) candidates = [...seasonCandidates, ...candidates];
    }
  } catch (error) {
    console.warn(`[MAL prefix] Lookup failed for "${cleaned}": ${describeFetchError(error)}`);
  }

  if (!candidates.length && Date.now() >= jikanCooldownUntil) {
    try {
      candidates = await fetchJikanCandidates(cleaned);
      if (queryTerm !== cleaned) {
        const seasonCandidates = await fetchJikanCandidates(queryTerm).catch(() => []);
        if (seasonCandidates.length) candidates = [...seasonCandidates, ...candidates];
      }
    } catch (error) {
      jikanCooldownUntil = Date.now() + JIKAN_COOLDOWN_MS;
      console.warn(`[Jikan MAL] Lookup failed for "${cleaned}" (pausing Jikan 5m): ${describeFetchError(error)}`);
    }
  }

  if (!candidates.length) {
    try {
      candidates = await fetchAniListMalCandidates(cleaned);
    } catch (error) {
      console.warn(`[AniList MAL] Lookup failed for "${cleaned}": ${describeFetchError(error)}`);
    }
  }
  if (!candidates.length) return null;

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

async function resolveExternalPlaybackId(mediaType, id, idType = '') {
  if (String(idType).toLowerCase() !== 'tmdb' && !/^\d{1,12}$/.test(id)) return id;
  if (!TMDB_API_READ_ACCESS_TOKEN) return id;
  const cacheKey = `ext:${mediaType}:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached) return cached;
  const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
  const response = await fetchWithLogarithmicBackoff(
    `https://api.themoviedb.org/3/${endpoint}/${encodeURIComponent(id)}/external_ids`,
    { headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' }, timeoutMs: 8000 },
    `TMDB ${mediaType} external IDs`
  );
  if (!response.ok) throw new Error(`TMDB ${mediaType} external ID lookup failed: HTTP ${response.status}`);
  const data = await response.json();
  return setCachedValue(cacheKey, String(data?.imdb_id || id).trim(), 60 * 60 * 1000);
}

// ============================================================================
// 3. EXPRESS API ROUTES (WEB-ONLY — NO TORRENTS)
// ============================================================================
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'web', tmdbConfigured: Boolean(TMDB_API_READ_ACCESS_TOKEN) });
});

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

app.post('/api/embed-servers/import', (req, res) => {
  try {
    const parsed = parseEmbedImport(req.body?.content);
    saveEmbedEnv(parsed.env);
    res.json({ count: parsed.count, providers: readEmbedProviders().map(({ id, name }) => ({ id, name })) });
  } catch (error) {
    res.status(400).json({ error: error.message || 'Invalid server configuration.' });
  }
});

app.delete('/api/embed-servers/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[a-z0-9_-]{1,32}$/i.test(id)) return res.status(400).json({ error: 'Invalid server ID.' });
  const env = readStoredEmbedEnv() || Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('EMBED_')));
  const original = String(env.EMBED_SERVERS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!original.includes(id)) return res.status(404).json({ error: 'Built-in servers cannot be deleted; only imported servers can be removed.' });
  env.EMBED_SERVERS = original.filter(value => value !== id).join(',');
  saveEmbedEnv(env);
  res.json({ removed: id, providers: readEmbedProviders().map(({ id: pid, name }) => ({ id: pid, name })) });
});

const SANDBOX_BLOCKER_RE = /(?:\/sbx\.js\b|\/sandbox\.php\b|embedded in a sandboxed frame|frameElement\.hasAttribute\(['"]sandbox['"]\)|document\.domain\s*=\s*document\.domain)/i;

// Inspect embed wrapper pages server-side:
// 1. Unwrap Vidcore's ad wrapper to its clean inner <iframe id="player"> URL (sandbox-safe).
// 2. Unwrap Vidsrc's ad wrapper (vidsrc.mov -> vidsrc.sh) and flag sandboxCompatible: false
//    so the client auto-disables sandbox cleanly.
// 3. Auto-detect sandbox blockers (sbx.js / sandbox.php / document.domain traps) on any
//    other embed provider (cached 60m per origin) so future provider changes keep working.
async function inspectAndPrepareEmbedUrl(rawUrl, providerId = '') {
  const parsedUrl = new URL(rawUrl);
  const host = parsedUrl.hostname.toLowerCase();
  const isVidcore = providerId === 'vidcore' || /(?:^|\.)vidcore\.org$/i.test(host);
  const isVidsrc = providerId === 'vidsrc' || /(?:^|\.)vidsrc\.[a-z]+$/i.test(host);

  if (isVidcore) {
    const cacheKey = `embed-prep:vidcore:${rawUrl}`;
    const cached = getCachedValue(cacheKey);
    if (cached) return cached;
    try {
      const response = await fetchWithLogarithmicBackoff(
        rawUrl,
        {
          headers: {
            accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
          },
          timeoutMs: 5000,
          maxRetries: 0
        },
        'Vidcore unwrap'
      );
      if (response.ok) {
        const html = await response.text();
        for (const match of html.matchAll(/<iframe\b[^>]*>/gi)) {
          const tag = match[0];
          const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
          if (!srcMatch) continue;
          const candidate = srcMatch[1].trim();
          if (!/^https:\/\//i.test(candidate) || /1xbet|ads\.html/i.test(candidate)) continue;
          if (/\bid\s*=\s*["']player["']/i.test(tag) || /\/(?:movie|tv)\//i.test(candidate)) {
            const inner = new URL(candidate);
            if (inner.protocol === 'https:') {
              return setCachedValue(cacheKey, { url: inner.toString(), sandboxCompatible: true }, 15 * 60 * 1000);
            }
          }
        }
      }
    } catch (error) {
      console.warn(`[Vidcore unwrap] Falling back to wrapper URL: ${describeFetchError(error)}`);
    }
    return { url: rawUrl, sandboxCompatible: true };
  }

  if (isVidsrc) {
    const cacheKey = `embed-prep:vidsrc:${rawUrl}`;
    const cached = getCachedValue(cacheKey);
    if (cached) return cached;
    try {
      const response = await fetchWithLogarithmicBackoff(
        rawUrl,
        {
          headers: {
            accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
          },
          timeoutMs: 5000,
          maxRetries: 0
        },
        'Vidsrc unwrap'
      );
      if (response.ok) {
        const html = await response.text();
        for (const match of html.matchAll(/<iframe\b[^>]*>/gi)) {
          const tag = match[0];
          const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
          if (!srcMatch) continue;
          const candidate = srcMatch[1].trim();
          if (!/^https:\/\//i.test(candidate) || /ads\.html/i.test(candidate)) continue;
          if (/\/embed\//i.test(candidate)) {
            const inner = new URL(candidate);
            if (inner.protocol === 'https:') {
              return setCachedValue(cacheKey, { url: inner.toString(), sandboxCompatible: false }, 15 * 60 * 1000);
            }
          }
        }
      }
    } catch (error) {
      console.warn(`[Vidsrc unwrap] Falling back to wrapper URL: ${describeFetchError(error)}`);
    }
    return setCachedValue(cacheKey, { url: rawUrl, sandboxCompatible: false }, 15 * 60 * 1000);
  }

  // Generic future-proof sandbox-blocker check cached per origin (60m TTL, fast 2.5s cap).
  const originKey = `embed-sandbox-compat:${parsedUrl.origin}`;
  const cachedCompat = getCachedValue(originKey);
  if (cachedCompat !== null) {
    return { url: rawUrl, sandboxCompatible: Boolean(cachedCompat) };
  }

  let sandboxCompatible = true;
  try {
    const response = await fetchWithLogarithmicBackoff(
      rawUrl,
      {
        headers: {
          accept: 'text/html,application/xhtml+xml',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        },
        timeoutMs: 2500,
        maxRetries: 0
      },
      'Embed compatibility check'
    );
    if (response.ok) {
      const html = (await response.text()).slice(0, 65536);
      if (SANDBOX_BLOCKER_RE.test(html)) sandboxCompatible = false;
    }
  } catch (_) {
    // Non-fatal: default to sandboxCompatible: true if probe times out.
  }
  setCachedValue(originKey, sandboxCompatible, 60 * 60 * 1000);
  return { url: rawUrl, sandboxCompatible };
}

app.post('/api/external-player', async (req, res) => {
  const requestedServerId = String(req.body?.serverId || '').trim().toLowerCase();
  const mediaType = req.body?.mediaType === 'tv' ? 'tv' : req.body?.mediaType === 'movie' ? 'movie' : null;
  const id = String(req.body?.id || '').trim();
  const idType = String(req.body?.idType || '').trim();
  if (!mediaType || !/^[A-Za-z0-9._:-]{1,80}$/.test(id)) {
    return res.status(400).json({ error: 'Provide a valid TMDB/MAL ID and choose movie or TV.' });
  }
  let season = null, episode = null;
  if (mediaType === 'tv') {
    season = req.body?.season === undefined || req.body?.season === null || req.body?.season === '' ? 1 : Number(req.body.season);
    episode = req.body?.episode === undefined || req.body?.episode === null || req.body?.episode === '' ? 1 : Number(req.body.episode);
    if (!Number.isInteger(season) || season < 0 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999) {
      return res.status(400).json({ error: 'TV playback requires a valid season (0–999) and episode (1–9999).' });
    }
  }

  let title = String(req.body?.title || '').trim();
  let year = String(req.body?.year || '').trim();
  let isAnime = req.body?.isAnime === true;
  const directMalId = String(req.body?.malId || (idType.toLowerCase() === 'mal' ? id : '')).trim();
  const hasDirectMalId = /^\d{1,12}$/.test(directMalId);
  if (hasDirectMalId) isAnime = true;
  const subOrDub = String(req.body?.subOrDub || 'sub').toLowerCase() === 'dub' ? 'dub' : 'sub';

  if (!hasDirectMalId && (!isAnime || !title) && /^\d{1,12}$/.test(id)) {
    const tmdbMeta = await resolveTmdbDetailsForAnimeCheck(mediaType, id);
    if (tmdbMeta) {
      if (tmdbMeta.isAnime) isAnime = true;
      if (!title && tmdbMeta.title) title = tmdbMeta.title;
      if (!year && tmdbMeta.year) year = tmdbMeta.year;
    }
  }

  // Strictly route anime to VidLink (Anime) and AnimeEmbed using MAL ID.
  if (isAnime || requestedServerId === 'animeembed') {
    const mal = hasDirectMalId
      ? { malId: directMalId, title: title || `MAL #${directMalId}` }
      : (title ? await resolveMalIdByName(title, { mediaType, year, season: season ?? 1 }) : null);
    if (!mal?.malId) {
      return res.status(404).json({ error: `Could not find a MyAnimeList ID for "${title || id}".` });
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
  if (!config) return res.status(503).json({ error: 'No valid external player servers are configured.' });

  let playbackId = id;
  if (config.idType === 'imdb') {
    try {
      playbackId = await resolveExternalPlaybackId(mediaType, id, idType);
    } catch (error) {
      console.error(`[External Player] ID resolution failed for ${mediaType} ${id}: ${error.message}`);
      return res.status(502).json({ error: 'Could not resolve the TMDB title to an external playback ID.' });
    }
  }

  const template = mediaType === 'movie' ? config.moviePath : config.tvPath;
  const relPath = template.replaceAll('{id}', encodeURIComponent(playbackId))
    .replaceAll('{season}', encodeURIComponent(String(season ?? '')))
    .replaceAll('{episode}', encodeURIComponent(String(episode ?? '')));
  try {
    const url = new URL(relPath, config.base);
    if (url.origin !== config.base.origin || url.protocol !== 'https:') {
      return res.status(500).json({ error: 'Configured embed path must remain on the configured HTTPS provider origin.' });
    }
    const prepared = await inspectAndPrepareEmbedUrl(url.toString(), config.id);
    res.json({
      url: prepared.url,
      providerName: config.name,
      providerId: config.id,
      mediaType,
      playbackId,
      isAnime: false,
      sandboxCompatible: prepared.sandboxCompatible
    });
  } catch (_) {
    res.status(500).json({ error: 'The configured provider path is invalid.' });
  }
});

app.get('/api/anime-search', async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.status(400).json({ error: 'Enter at least two characters to search.' });
  if (query.length > 120) return res.status(400).json({ error: 'Search query is too long.' });

  const cacheKey = `anime-search:${query.toLowerCase()}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=180');
    return res.json(cached);
  }

  let results = [];
  let hadProviderSuccess = false;

  // 1. Primary: Official MyAnimeList search/prefix.json (fast, reliable, real MAL IDs)
  try {
    const url = new URL('https://myanimelist.net/search/prefix.json');
    url.searchParams.set('type', 'anime');
    url.searchParams.set('keyword', query.slice(0, 100));
    const response = await fetchWithLogarithmicBackoff(
      url,
      { headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Mystery-Vault/1.0' }, timeoutMs: 6000, maxRetries: 1 },
      'MAL prefix search'
    );
    if (!response.ok) throw new Error(`MAL prefix returned HTTP ${response.status}`);
    const data = await response.json();
    const cat = Array.isArray(data?.categories) ? data.categories.find(c => c?.type === 'anime') : null;
    const items = Array.isArray(cat?.items) ? cat.items : [];
    hadProviderSuccess = true;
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
          overview: [item?.payload?.aired, item?.payload?.status].filter(Boolean).join(' · '),
          posterUrl: item.image_url || item.thumbnail_url || null,
          genres: ['Animation', 'Anime'],
          provider: 'Anime',
          isAnime: true
        };
      });
  } catch (malError) {
    console.warn('[MAL prefix] Anime search failed:', describeFetchError(malError));
  }

  // 2. Fallback: Jikan v4 (with 5-minute circuit breaker when Jikan is unreachable/503)
  if (!results.length && Date.now() >= jikanCooldownUntil) {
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
      hadProviderSuccess = true;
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
      jikanCooldownUntil = Date.now() + JIKAN_COOLDOWN_MS;
      console.warn('[Jikan] Anime search failed (pausing Jikan 5m):', describeFetchError(jikanError));
    }
  }

  // 3. Fallback: AniList GraphQL (returns idMal + full metadata)
  if (!results.length) {
    try {
      const response = await fetchWithLogarithmicBackoff(
        'https://graphql.anilist.co',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mystery-Vault/1.0' },
          body: JSON.stringify({
            query: 'query ($search: String) { Page(perPage: 16) { media(search: $search, type: ANIME) { idMal title { romaji english } format seasonYear episodes averageScore description(asHtml: false) coverImage { large } genres } } }',
            variables: { search: query }
          }),
          timeoutMs: 5000,
          maxRetries: 0
        },
        'AniList anime search'
      );
      if (!response.ok) throw new Error(`AniList returned HTTP ${response.status}`);
      const data = await response.json();
      const list = Array.isArray(data?.data?.Page?.media) ? data.data.Page.media : [];
      hadProviderSuccess = true;
      results = list
        .filter(item => Number.isInteger(Number(item?.idMal)) && Number(item.idMal) > 0)
        .map(item => {
          const typeStr = String(item.format || '').toUpperCase();
          const mediaType = typeStr === 'MOVIE' ? 'movie' : 'tv';
          return {
            malId: String(item.idMal),
            mediaType,
            animeType: item.format || (mediaType === 'movie' ? 'Movie' : 'TV'),
            title: String(item?.title?.english || item?.title?.romaji || 'Untitled'),
            year: item.seasonYear ? String(item.seasonYear) : '',
            episodes: Number.isInteger(Number(item.episodes)) && Number(item.episodes) > 0 ? Number(item.episodes) : null,
            score: Number.isFinite(Number(item.averageScore)) ? Number((Number(item.averageScore) / 10).toFixed(1)) : null,
            overview: String(item.description || '').replace(/<[^>]+>/g, '').slice(0, 320),
            posterUrl: item?.coverImage?.large || null,
            genres: Array.isArray(item.genres) && item.genres.length ? item.genres : ['Animation', 'Anime'],
            provider: 'Anime',
            isAnime: true
          };
        });
    } catch (aniError) {
      console.warn('[AniList] Anime search fallback failed:', describeFetchError(aniError));
    }
  }

  if (!hadProviderSuccess && !results.length) {
    return res.status(502).json({ error: 'Could not search anime right now.' });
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
  if (!mal) return res.status(404).json({ error: 'Could not find a MyAnimeList match.' });
  const urls = {};
  for (const provider of ANIME_EMBED_PROVIDERS) {
    urls[provider.id] = buildAnimeEmbedUrl(provider, mal.malId, episode, subOrDub);
  }
  res.json({ ...mal, episode, subOrDub, urls });
});

app.get('/api/title-search', async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.status(400).json({ error: 'Enter at least two characters to search.' });
  if (query.length > 120) return res.status(400).json({ error: 'Search query is too long.' });
  if (!TMDB_API_READ_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'TMDB search is not configured. Set TMDB_API_READ_ACCESS_TOKEN in Render environment variables.' });
  }

  const cacheKey = `title-search:${query.toLowerCase()}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=120');
    return res.json(cached);
  }

  try {
    const searchOne = async mediaType => {
      const url = new URL(`https://api.themoviedb.org/3/search/${mediaType}`);
      url.searchParams.set('query', query);
      url.searchParams.set('include_adult', 'false');
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('page', '1');
      const response = await fetchWithLogarithmicBackoff(url, {
        headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
        timeoutMs: 8000
      }, `TMDB ${mediaType} search`);
      if (!response.ok) throw new Error(`TMDB ${mediaType} search failed: HTTP ${response.status}`);
      const data = await response.json();
      const rawResults = Array.isArray(data.results) ? data.results : [];
      const today = new Date().toISOString().slice(0, 10);
      const eligibleResults = mediaType === 'movie'
        ? rawResults.filter(item => !item.release_date || item.release_date <= today)
        : rawResults;
      return eligibleResults.slice(0, 12).map(item => ({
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
      .slice(0, 20)
      .map(({ popularity, ...item }) => item);
    const payload = setCachedValue(cacheKey, { results }, 5 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=120');
    res.json(payload);
  } catch (error) {
    console.error('TMDB title search error:', error.message);
    res.status(502).json({ error: 'Could not search TMDB right now. Try again in a moment.' });
  }
});

app.get('/api/tv/:id/seasons', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const id = String(req.params.id || '');
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: 'Invalid TMDB TV ID.' });
  const cacheKey = `tv-seasons:${id}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(`https://api.themoviedb.org/3/tv/${id}?language=en-US`, {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 8000
    }, 'TMDB TV seasons');
    if (!response.ok) throw new Error(`TMDB returned HTTP ${response.status}`);
    const data = await response.json();
    const payload = setCachedValue(cacheKey, {
      seasons: (Array.isArray(data.seasons) ? data.seasons : []).map(season => ({
        seasonNumber: Number(season.season_number),
        name: String(season.name || `Season ${season.season_number}`),
        episodeCount: Number(season.episode_count || 0)
      }))
    }, 30 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (error) {
    console.error('TMDB season list error:', error.message);
    res.status(502).json({ error: 'Could not load seasons from TMDB.' });
  }
});

app.get('/api/tv/:id/seasons/:seasonNumber/episodes', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const id = String(req.params.id || '');
  const seasonNumber = Number(req.params.seasonNumber);
  if (!/^\d{1,12}$/.test(id) || !Number.isInteger(seasonNumber) || seasonNumber < 0 || seasonNumber > 999) {
    return res.status(400).json({ error: 'Invalid TV series or season number.' });
  }
  const cacheKey = `tv-episodes:${id}:${seasonNumber}`;
  const cached = getCachedValue(cacheKey);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(cached);
  }
  try {
    const response = await fetchWithLogarithmicBackoff(`https://api.themoviedb.org/3/tv/${id}/season/${seasonNumber}?language=en-US`, {
      headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' },
      timeoutMs: 8000
    }, 'TMDB TV episodes');
    if (!response.ok) throw new Error(`TMDB returned HTTP ${response.status}`);
    const data = await response.json();
    const payload = setCachedValue(cacheKey, {
      episodes: (Array.isArray(data.episodes) ? data.episodes : []).map(episode => ({
        episodeNumber: Number(episode.episode_number),
        name: String(episode.name || 'Untitled episode'),
        overview: String(episode.overview || '')
      }))
    }, 30 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (error) {
    console.error('TMDB episode list error:', error.message);
    res.status(502).json({ error: 'Could not load episodes from TMDB.' });
  }
});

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
        timeoutMs: 8000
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
    const payload = setCachedValue(
      cacheKey,
      { results: [...movies, ...shows].sort((a, b) => b.popularity - a.popularity).slice(0, 24).map(({ popularity, ...item }) => item) },
      15 * 60 * 1000
    );
    res.set('Cache-Control', 'public, max-age=300');
    res.json(payload);
  } catch (error) {
    console.error('TMDB genre discovery error:', error.message);
    res.status(502).json({ error: 'Could not load this genre from TMDB.' });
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
      { headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' }, timeoutMs: 8000 },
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
        { headers: { Authorization: `Bearer ${TMDB_API_READ_ACCESS_TOKEN}`, accept: 'application/json' }, timeoutMs: 8000 },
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

app.get('/api/tmdb-image', async (req, res) => {
  if (!TMDB_API_READ_ACCESS_TOKEN) return res.status(503).json({ error: 'TMDB is not configured.' });
  const tmdbId = String(req.query.tmdbId || '').trim();
  const mediaType = req.query.mediaType === 'tv' ? 'tv' : req.query.mediaType === 'movie' ? 'movie' : '';
  if (!tmdbId) return res.status(400).json({ error: 'Provide tmdbId.' });
  const result = await fetchTmdbArtworkById(tmdbId, mediaType);
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(result || { tmdbId, mediaType: mediaType || null, posterUrl: null, backdropUrl: null });
});

let activeHttpServer = null;

export async function startServer({ host = process.env.HOST || '0.0.0.0', port = Number(process.env.PORT) || DEFAULT_PORT } = {}) {
  if (activeHttpServer?.listening) {
    const address = activeHttpServer.address();
    return { server: activeHttpServer, host, port: address.port, close: closeServer };
  }
  activeHttpServer = await new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('error', reject);
    server.once('listening', () => resolve(server));
  });
  const address = activeHttpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Mystery Vault Web listening on http://${host}:${actualPort}`);
  return { server: activeHttpServer, host, port: actualPort, close: closeServer };
}

export async function closeServer() {
  if (activeHttpServer?.listening) await new Promise(resolve => activeHttpServer.close(() => resolve()));
  activeHttpServer = null;
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  const host = process.env.HOST || '0.0.0.0';
  startServer({ host }).catch(error => { console.error('[Server Startup Error]', error); process.exitCode = 1; });
  const shutdown = async signal => {
    console.log(`[Shutdown] ${signal} received; closing server...`);
    await closeServer();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
