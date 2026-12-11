'use strict';

const resultsGrid = document.getElementById('results-grid');
const searchSection = document.getElementById('search-results-section');
const searchInput = document.getElementById('search');
const statusBanner = document.getElementById('status-banner');
const playerModal = document.getElementById('player-modal');
const nowPlaying = document.getElementById('now-playing');
let externalFrame = document.getElementById('external-player-frame');
const externalPlayerControls = document.getElementById('external-player-controls');
const externalServerControl = document.getElementById('external-server-control');
const externalServerSelect = document.getElementById('external-server-select');
const externalServerStatus = document.getElementById('external-server-status');
const externalEpisodeControl = document.getElementById('external-episode-control');
const playerSeasonLabel = document.getElementById('player-season-label');
const playerSeasonInput = document.getElementById('player-season');
const playerEpisodeInput = document.getElementById('player-episode');
const playerEpisodeStatus = document.getElementById('player-episode-status');
const tvSeasonsCache = new Map();
let activePlayerSeasons = [];

function cleanBaseTitle(raw) {
  return String(raw || '').replace(/\s*[·•]\s*(?:S\d+E\d+|Ep(?:isode)?\s*\d+).*$/i, '').trim();
}

function getLastWatchedForShow(item) {
  if (!window.MysteryVaultContinue || !item) return null;
  const all = window.MysteryVaultContinue.getAll();
  if (item.malId) {
    const hit = all.find(e => String(e.malId || '') === String(item.malId) || e.id === `anime:mal:${item.malId}`);
    if (hit) return hit;
  }
  if (item.tmdbId) {
    const hit = all.find(e => String(e.tmdbId || '') === String(item.tmdbId) && e.mediaType === (item.mediaType || 'tv'));
    if (hit) return hit;
  }
  return null;
}

async function fetchValidTvSeasons(tmdbId) {
  const key = String(tmdbId || '').trim();
  if (!key) return [];
  if (tvSeasonsCache.has(key)) return tvSeasonsCache.get(key);
  try {
    const response = await fetch(`/api/tv/${encodeURIComponent(key)}/seasons`);
    const data = await response.json();
    if (!response.ok) return [];
    const seasons = (Array.isArray(data.seasons) ? data.seasons : [])
      .filter(s => Number.isInteger(Number(s.seasonNumber)) && Number(s.episodeCount) > 0)
      .sort((a, b) => Number(a.seasonNumber) - Number(b.seasonNumber));
    tvSeasonsCache.set(key, seasons);
    return seasons;
  } catch (_) {
    return [];
  }
}

function populateEpisodeDropdown(maxEpisodes, selectedEpisode) {
  if (!playerEpisodeInput) return;
  const total = Math.max(1, Number(maxEpisodes) || 1);
  const target = Math.min(total, Math.max(1, Number(selectedEpisode) || 1));
  playerEpisodeInput.replaceChildren();
  const frag = document.createDocumentFragment();
  for (let ep = 1; ep <= total; ep += 1) {
    const opt = document.createElement('option');
    opt.value = String(ep);
    opt.textContent = `Episode ${ep}`;
    frag.append(opt);
  }
  playerEpisodeInput.append(frag);
  playerEpisodeInput.value = String(target);
}

async function syncPlayerSeasonEpisodeSelects(payload, mergedMeta, usingAnime) {
  if (!playerSeasonInput || !playerEpisodeInput || payload?.mediaType !== 'tv') return;
  const curSeason = Number(payload.season ?? 1);
  const curEpisode = Number(payload.episode ?? 1);
  if (usingAnime) {
    activePlayerSeasons = [];
    playerSeasonLabel?.classList.add('hidden');
    playerSeasonInput.classList.add('hidden');
    playerSeasonInput.replaceChildren();
    const sOpt = document.createElement('option');
    sOpt.value = '1';
    sOpt.textContent = 'Season 1';
    playerSeasonInput.append(sOpt);
    playerSeasonInput.value = '1';
    const knownMax = Number(mergedMeta?.episodes || payload?.episodes || 0);
    const totalEps = knownMax > 0 ? Math.max(knownMax, curEpisode) : Math.max(24, curEpisode + 12);
    populateEpisodeDropdown(totalEps, curEpisode);
    return;
  }

  playerSeasonLabel?.classList.remove('hidden');
  playerSeasonInput.classList.remove('hidden');
  const seasons = await fetchValidTvSeasons(payload.id);
  activePlayerSeasons = seasons;
  playerSeasonInput.replaceChildren();
  if (!seasons.length) {
    const opt = document.createElement('option');
    opt.value = String(curSeason);
    opt.textContent = `Season ${curSeason}`;
    playerSeasonInput.append(opt);
    playerSeasonInput.value = String(curSeason);
    populateEpisodeDropdown(Math.max(24, curEpisode), curEpisode);
    return;
  }
  const frag = document.createDocumentFragment();
  seasons.forEach(s => {
    const opt = document.createElement('option');
    opt.value = String(s.seasonNumber);
    opt.textContent = `${s.name || `Season ${s.seasonNumber}`} (${s.episodeCount} eps)`;
    frag.append(opt);
  });
  playerSeasonInput.append(frag);
  const matched = seasons.find(s => Number(s.seasonNumber) === curSeason) || seasons[0];
  playerSeasonInput.value = String(matched.seasonNumber);
  populateEpisodeDropdown(matched.episodeCount, curEpisode);
}

playerSeasonInput?.addEventListener('change', () => {
  const selectedSeasonNum = Number(playerSeasonInput.value);
  const matched = activePlayerSeasons.find(s => Number(s.seasonNumber) === selectedSeasonNum);
  if (matched) {
    populateEpisodeDropdown(matched.episodeCount, 1);
  }
});
const episodePickerModal = document.getElementById('episode-picker-modal');
const episodePickerContent = document.getElementById('episode-picker-content');
let externalProviders = [];
let animeProviders = [];
let activeExternalPayload = null;
let activeExternalTitle = '';
let activeExternalServerId = null;
let activeAnimeServerId = 'vidlink';
let activeAnimeTrack = 'sub';
let activeExternalUrl = '';
let activeAnimeQueries = null;
const animeTrackLabel = document.getElementById('anime-track-label');
const animeTrackSelect = document.getElementById('anime-track-select');
const playerTip = document.getElementById('player-tip');
const loadMoreButton = document.getElementById('load-more');
const pageSizeSelect = document.getElementById('page-size');
const resultSourceFilter = document.getElementById('result-source-filter');
const genreFilter = document.getElementById('genre-filter');
const timeRangeFilter = document.getElementById('time-range-filter');
let tmdbResults = [];
let animeResults = [];
let unifiedResults = [];
let filteredResults = [];
let visibleCount = 0;
let tmdbController = null;
let animeController = null;
let activeSearchRunId = 0;

const POSTER_FALLBACK = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><rect width="400" height="600" fill="#2b2b2b"/><text x="200" y="285" fill="#60cdff" font-size="54" text-anchor="middle">✦</text><text x="200" y="340" fill="#a8a8a8" font-family="Segoe UI, sans-serif" font-size="20" text-anchor="middle">No poster available</text></svg>');

function setStatus(message, kind = '') {
  statusBanner.textContent = message;
  statusBanner.dataset.kind = kind;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function posterUrl(value) {
  return window.MysteryVaultImages?.hasRealImage(value) ? value : POSTER_FALLBACK;
}

function showModal(modal) {
  modal.classList.add('open');
  document.body.style.overflow = 'hidden';
}

function hideModal(modal) {
  modal.classList.remove('open');
  if (!document.querySelector('.modal.open')) document.body.style.overflow = '';
}

const WATCHLIST_KEY = 'mystery-vault-watchlist-v1';
let watchlistCache = null;
let watchlistIdSet = null;

function setWatchlistCache(items) {
  watchlistCache = Array.isArray(items) ? items : [];
  watchlistIdSet = new Set(watchlistCache.map(item => item.id));
}

function getWatchlist() {
  if (Array.isArray(watchlistCache)) return watchlistCache;
  try {
    const parsed = JSON.parse(localStorage.getItem(WATCHLIST_KEY) || '[]');
    setWatchlistCache(Array.isArray(parsed) ? parsed : []);
  } catch (_) {
    setWatchlistCache([]);
  }
  return watchlistCache;
}

function saveWatchlist(items) {
  setWatchlistCache(items);
  localStorage.setItem(WATCHLIST_KEY, JSON.stringify(watchlistCache));
}

function makeWatchlistItem(item, type) {
  const isAnimeCard = type === 'anime';
  return {
    id: isAnimeCard ? `anime:mal:${item.malId}` : `tmdb:${item.mediaType}:${item.tmdbId}`,
    title: item.title || 'Untitled',
    year: item.year || '',
    poster: posterUrl(item.posterUrl || item.poster),
    type,
    mediaType: item.mediaType || null,
    tmdbId: item.tmdbId || null,
    malId: item.malId || null,
    provider: isAnimeCard ? 'Anime' : 'TMDB'
  };
}

function isWatchlisted(id) {
  if (!watchlistIdSet) getWatchlist();
  return watchlistIdSet.has(id);
}

function toggleWatchlist(item) {
  const items = [...getWatchlist()];
  const index = items.findIndex(existing => existing.id === item.id);
  if (index >= 0) items.splice(index, 1);
  else items.unshift(item);
  saveWatchlist(items);
  return index < 0;
}

function cardMarkup(item, index, type) {
  const title = escapeHtml(item.title);
  const isAnimeCard = type === 'anime';
  const rawPoster = item.posterUrl || item.poster;
  const poster = escapeHtml(posterUrl(rawPoster));
  const provider = isAnimeCard ? 'Anime · MAL' : (item.isAnime ? 'TMDB · Anime' : 'TMDB');
  const metaLeft = isAnimeCard
    ? `${escapeHtml(item.year || item.animeType || 'Anime')}${item.episodes ? ` · ${item.episodes} eps` : ''}`
    : `${escapeHtml(item.year || 'Year unknown')} · ${item.mediaType === 'movie' ? 'Movie' : 'TV show'}`;
  const metaRight = isAnimeCard
    ? (item.mediaType === 'movie' ? 'Play anime' : 'Episodes')
    : (item.mediaType === 'movie' ? 'Play movie' : 'View seasons');
  const watchlistItem = makeWatchlistItem(item, type);
  const watchlisted = isWatchlisted(watchlistItem.id);
  const needsTmdb = !window.MysteryVaultImages?.hasRealImage(rawPoster) && Boolean(item.tmdbId);
  const tmdbAttrs = [
    item.tmdbId ? `data-tmdb-id="${escapeHtml(item.tmdbId)}"` : '',
    item.mediaType ? `data-media-type="${escapeHtml(item.mediaType)}"` : '',
    needsTmdb ? 'data-needs-tmdb-image="1"' : ''
  ].filter(Boolean).join(' ');

  return `<article class="card" tabindex="0" role="button" data-card-type="${type}" data-index="${index}" aria-label="Select ${title}">
    <div class="poster-wrap"><img src="${poster}" alt="" loading="lazy" decoding="async" ${tmdbAttrs} onerror="this.onerror=null;this.src='${POSTER_FALLBACK}'">
      <span class="provider-pill">${escapeHtml(provider)}</span><span class="play-hint" aria-hidden="true">▶</span>
      <button class="watchlist-toggle${watchlisted ? ' active' : ''}" type="button" data-watchlist-id="${escapeHtml(watchlistItem.id)}" aria-label="${watchlisted ? 'Remove from watchlist' : 'Add to watchlist'}" title="${watchlisted ? 'Remove from watchlist' : 'Add to watchlist'}">${watchlisted ? '★' : '☆'}</button></div>
    <div class="card-info"><div class="card-title">${title}</div><div class="meta-row"><span>${metaLeft}</span><span class="meta-tag">${metaRight}</span></div></div>
  </article>`;
}

async function searchTitles() {
  const query = searchInput.value.trim();
  if (!query) {
    searchSection.classList.add('hidden');
    setStatus('Enter a title to search.');
    searchInput.focus();
    return;
  }

  const runId = ++activeSearchRunId;
  tmdbController?.abort();
  animeController?.abort();
  tmdbController = new AbortController();
  animeController = new AbortController();

  const searchFormEl = document.getElementById('search-form');
  searchFormEl?.classList.add('is-searching');
  searchSection.classList.remove('hidden');
  loadMoreButton.classList.add('hidden');
  resultsGrid.innerHTML = Array.from({ length: 8 }, () =>
    '<div class="skeleton-card" aria-hidden="true"><div class="skeleton-poster"></div><div class="skeleton-lines"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div></div>'
  ).join('');
  tmdbResults = [];
  animeResults = [];
  unifiedResults = [];
  setStatus(`Searching TMDB and Anime (MAL) for “${query}”…`);

  const refreshMergedResults = () => {
    if (runId !== activeSearchRunId) return;
    unifiedResults = [
      ...tmdbResults.map((item, index) => ({ type: 'tmdb', index })),
      ...animeResults.map((item, index) => ({ type: 'anime', index }))
    ];
    if (unifiedResults.length) applyResultFilters();
  };

  const tasks = [
    (async () => {
      const response = await fetch(`/api/title-search?q=${encodeURIComponent(query)}`, { signal: tmdbController.signal });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'TMDB search failed.');
      if (runId !== activeSearchRunId) return;
      tmdbResults = Array.isArray(data.results) ? data.results : [];
      refreshMergedResults();
    })(),
    (async () => {
      const response = await fetch(`/api/anime-search?q=${encodeURIComponent(query)}`, { signal: animeController.signal });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Anime search failed.');
      if (runId !== activeSearchRunId) return;
      animeResults = Array.isArray(data.results) ? data.results : [];
      refreshMergedResults();
    })()
  ];

  const outcomes = await Promise.allSettled(tasks);
  if (runId !== activeSearchRunId) return;
  searchFormEl?.classList.remove('is-searching');

  const errors = outcomes
    .filter(result => result.status === 'rejected' && result.reason?.name !== 'AbortError')
    .map(result => result.reason?.message || 'A search source failed.');

  unifiedResults = [
    ...tmdbResults.map((item, index) => ({ type: 'tmdb', index })),
    ...animeResults.map((item, index) => ({ type: 'anime', index }))
  ];
  applyResultFilters();

  if (!unifiedResults.length) {
    resultsGrid.innerHTML = `<div class="empty">${escapeHtml(errors[0] || 'No matching results found.')}</div>`;
  }
  const summary = `${tmdbResults.length} TMDB title${tmdbResults.length === 1 ? '' : 's'}, ${animeResults.length} anime`;
  setStatus(
    errors.length ? `Search completed with notices (${summary}): ${errors.join(' · ')}` : `Search complete for “${query}”: ${summary}.`,
    errors.length && !unifiedResults.length ? 'error' : 'success'
  );
}

const GENRE_MATCHERS = {
  action: { ids: [28, 10759], names: ['action', 'action & adventure'] },
  adventure: { ids: [12, 10759], names: ['adventure', 'action & adventure'] },
  animation: { ids: [16], names: ['animation', 'anime'] },
  comedy: { ids: [35], names: ['comedy'] },
  crime: { ids: [80], names: ['crime'] },
  documentary: { ids: [99], names: ['documentary'] },
  drama: { ids: [18], names: ['drama'] },
  family: { ids: [10751], names: ['family', 'kids'] },
  fantasy: { ids: [14, 10765], names: ['fantasy', 'sci-fi & fantasy'] },
  horror: { ids: [27], names: ['horror'] },
  mystery: { ids: [9648], names: ['mystery'] },
  romance: { ids: [10749], names: ['romance'] },
  'sci-fi': { ids: [878, 10765], names: ['sci-fi', 'science fiction', 'sci-fi & fantasy'] },
  thriller: { ids: [53], names: ['thriller'] }
};

function extractReleaseYear(item) {
  const direct = String(item?.year || '').match(/\b(19\d{2}|20\d{2})\b/);
  if (direct) return Number(direct[1]);
  const fromTitle = String(item?.title || '').match(/\b(19\d{2}|20\d{2})\b/);
  return fromTitle ? Number(fromTitle[1]) : null;
}

function matchesGenre(item, selectedGenre) {
  if (!selectedGenre || selectedGenre === 'all') return true;
  const rule = GENRE_MATCHERS[selectedGenre];
  if (!rule) return true;
  if (Array.isArray(item.genreIds) && item.genreIds.length) {
    return item.genreIds.some(id => rule.ids.includes(Number(id)));
  }
  if (Array.isArray(item.genres) && item.genres.length) {
    const lowerGenres = item.genres.map(g => String(g).toLowerCase());
    return rule.names.some(name => lowerGenres.includes(name));
  }
  return false;
}

function matchesTimeRange(item, range) {
  if (!range || range === 'all') return true;
  const year = extractReleaseYear(item);
  if (!year) return false;
  const currentYear = new Date().getFullYear();
  if (range === 'this-year') return year === currentYear;
  if (range === 'last-2') return year >= currentYear - 1;
  if (range === 'last-5') return year >= currentYear - 4;
  if (range === '2020s') return year >= 2020;
  if (range === '2010s') return year >= 2010 && year <= 2019;
  if (range === '2000s') return year >= 2000 && year <= 2009;
  if (range === '1990s') return year >= 1990 && year <= 1999;
  if (range === 'classic') return year < 1990;
  return true;
}

function resolveEntryItem(entry) {
  return entry.type === 'anime' ? animeResults[entry.index] : tmdbResults[entry.index];
}

function applyResultFilters() {
  const source = resultSourceFilter.value;
  const genre = genreFilter ? genreFilter.value : 'all';
  const timeRange = timeRangeFilter ? timeRangeFilter.value : 'all';
  filteredResults = unifiedResults.filter(entry => {
    const item = resolveEntryItem(entry);
    if (!item) return false;
    if (source === 'tmdb' && entry.type !== 'tmdb') return false;
    if (source === 'anime' && entry.type !== 'anime' && !(entry.type === 'tmdb' && item.isAnime)) return false;
    if (!matchesGenre(item, genre)) return false;
    if (!matchesTimeRange(item, timeRange)) return false;
    return true;
  });
  renderMoreResults(true);
}

function renderMoreResults(reset = false) {
  const batchSize = Number.parseInt(pageSizeSelect.value, 10) || 10;
  if (reset) {
    resultsGrid.innerHTML = '';
    visibleCount = 0;
  }
  const nextCount = Math.min(filteredResults.length, visibleCount + batchSize);
  const slice = filteredResults.slice(visibleCount, nextCount);
  const markup = slice.map(entry => {
    const item = resolveEntryItem(entry);
    return item ? cardMarkup(item, entry.index, entry.type) : '';
  }).join('');
  resultsGrid.insertAdjacentHTML('beforeend', markup);
  const renderedCards = resultsGrid.querySelectorAll('.card:not(.card-reveal)');
  renderedCards.forEach((cardEl, idx) => {
    cardEl.classList.add('card-reveal');
    if (idx < 12) cardEl.style.animationDelay = `${idx * 24}ms`;
  });
  window.MysteryVaultImages?.hydrateMissingImages(resultsGrid);
  visibleCount = nextCount;
  loadMoreButton.classList.toggle('hidden', visibleCount >= filteredResults.length);
  loadMoreButton.textContent = `Load more results (${filteredResults.length - visibleCount} left) ↓`;
  document.getElementById('results-note').textContent = filteredResults.length
    ? `Showing ${visibleCount} of ${filteredResults.length} filtered results (${unifiedResults.length} total).`
    : 'No results match the selected filters.';
  if (!filteredResults.length) {
    resultsGrid.innerHTML = '<div class="empty">No results match these filters. Try changing the source, genre, or time range.</div>';
  }
}

function closePlayer() {
  activeExternalUrl = '';
  activeSandboxOverride = null;
  externalFrame.src = 'about:blank';
  externalFrame.removeAttribute('src');
  hideModal(playerModal);
  renderHomeContinueWatching();
  setStatus('Player closed.', 'success');
}

const externalStatus = document.getElementById('external-provider-status');
const externalConfigPromise = fetch('/api/embed-config')
  .then(response => {
    if (!response.ok) throw new Error('Player configuration request failed (' + response.status + ').');
    return response.json();
  })
  .then(config => {
    externalProviders = Array.isArray(config.providers) ? config.providers : [];
    animeProviders = Array.isArray(config.animeProviders) ? config.animeProviders : [
      { id: 'vidlink', name: 'VidLink (Anime)' },
      { id: 'animeembed', name: 'AnimeEmbed' }
    ];
    externalStatus.textContent = externalProviders.length
      ? 'Servers: ' + externalProviders.map(p => p.name).join(', ')
      : 'No player servers configured.';
    return externalProviders;
  })
  .catch(error => {
    externalStatus.textContent = error.message || 'Could not load player server configuration.';
    externalProviders = [];
    return externalProviders;
  });

function loadExternalFrame(url, { title = 'External video player' } = {}) {
  const nextFrame = document.createElement('iframe');
  nextFrame.id = 'external-player-frame';
  nextFrame.title = title;
  nextFrame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
  nextFrame.allowFullscreen = true;
  nextFrame.setAttribute('referrerpolicy', 'no-referrer');
  nextFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
  externalFrame.replaceWith(nextFrame);
  externalFrame = nextFrame;
  activeExternalUrl = url;
  externalFrame.src = url;
}

async function playExternalPlayer(payload, displayTitle = '', serverId = '', meta = null) {
  const mergedMeta = meta || payload?._meta || activeExternalPayload?._meta || {};
  const isAnimeTitle = Boolean(payload?.isAnime || mergedMeta?.isAnime);
  const requestTitle = payload?.title || mergedMeta?.title || displayTitle || '';
  const requestYear = payload?.year || mergedMeta?.year || '';
  const subOrDub = payload?.subOrDub || activeAnimeTrack || 'sub';
  activeExternalPayload = {
    ...payload,
    title: requestTitle,
    year: requestYear,
    isAnime: isAnimeTitle,
    subOrDub,
    _meta: mergedMeta
  };
  activeExternalTitle = displayTitle;
  await externalConfigPromise;
  const requestedServer = serverId || (isAnimeTitle ? activeAnimeServerId : (activeExternalServerId || externalProviders[0]?.id || ''));
  externalStatus.textContent = isAnimeTitle ? 'Looking up MAL ID…' : 'Preparing player…';
  externalServerStatus.textContent = '';
  playerEpisodeStatus.textContent = '';
  try {
    const { _meta, ...cleanPayload } = activeExternalPayload;
    const response = await fetch('/api/external-player', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...cleanPayload, serverId: requestedServer })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not prepare playback.');
    const usingAnime = Boolean(result.isAnime && result.malId);
    activeAnimeQueries = usingAnime ? (result.animeQueries || null) : null;
    if (usingAnime) {
      activeAnimeServerId = result.providerId;
      activeAnimeTrack = result.subOrDub || subOrDub;
      activeExternalPayload.isAnime = true;
      activeExternalPayload.subOrDub = activeAnimeTrack;
    } else {
      activeExternalServerId = result.providerId;
    }
    nowPlaying.textContent = displayTitle || `Now playing · ${payload.id}`;
    playerTip.textContent = usingAnime
      ? `Provider: ${result.providerName} · MAL #${result.malId} (${activeAnimeTrack.toUpperCase()}). Player sandbox is locked on to block popups.`
      : `Provider: ${result.providerName}. Player sandbox is locked on to block popups.`;

    const dropdownProviders = usingAnime
      ? (Array.isArray(result.providers) && result.providers.length ? result.providers : animeProviders)
      : (externalProviders.length ? externalProviders : [{ id: result.providerId, name: result.providerName }]);
    externalServerSelect.replaceChildren();
    dropdownProviders.forEach(provider => {
      const option = document.createElement('option');
      option.value = provider.id;
      option.textContent = provider.name;
      externalServerSelect.append(option);
    });
    externalServerSelect.value = result.providerId;
    animeTrackLabel?.classList.toggle('hidden', !usingAnime);
    animeTrackSelect?.classList.toggle('hidden', !usingAnime);
    if (animeTrackSelect && usingAnime) animeTrackSelect.value = activeAnimeTrack;

    const isTv = payload.mediaType === 'tv';
    externalPlayerControls.classList.remove('hidden');
    externalServerControl.classList.toggle('hidden', externalServerSelect.options.length < 2);
    externalEpisodeControl.classList.toggle('hidden', !isTv);
    if (isTv) {
      void syncPlayerSeasonEpisodeSelects(payload, mergedMeta, usingAnime);
    }
    showModal(playerModal);
    loadExternalFrame(result.url, { title: `${result.providerName} player` });
    externalStatus.textContent = usingAnime
      ? `Opened ${result.providerName} (MAL #${result.malId}).`
      : `Opened ${result.providerName}.`;
    if (externalServerStatus) {
      externalServerStatus.textContent = `Using ${result.providerName}.`;
    }

    if (window.MysteryVaultContinue && (payload?.id || result.malId) && payload?.mediaType) {
      const cleanTitle = cleanBaseTitle(mergedMeta.title || displayTitle) || `Title ${payload.id || result.malId}`;
      window.MysteryVaultContinue.upsert({
        id: usingAnime ? `anime:mal:${result.malId}` : `tmdb:${payload.mediaType}:${payload.id}`,
        mode: 'external',
        title: cleanTitle,
        year: mergedMeta.year || '',
        poster: mergedMeta.posterUrl || mergedMeta.poster || '',
        backdropUrl: mergedMeta.backdropUrl || '',
        tmdbId: usingAnime ? (mergedMeta.tmdbId || '') : String(payload.id),
        malId: usingAnime ? String(result.malId) : '',
        isAnime: usingAnime,
        subOrDub: usingAnime ? activeAnimeTrack : '',
        episodes: Number(mergedMeta.episodes || payload.episodes || 0) || null,
        mediaType: payload.mediaType,
        season: payload.mediaType === 'tv' ? Number(payload.season ?? 1) : null,
        episode: payload.mediaType === 'tv' ? Number(payload.episode ?? 1) : null,
        serverId: result.providerId || '',
        provider: result.providerName || (usingAnime ? 'Anime' : 'TMDB')
      });
    }
  } catch (error) {
    externalStatus.textContent = error.message || 'Could not open player.';
    setStatus(error.message || 'Could not open player.', 'error');
  }
}

externalServerSelect.addEventListener('change', async () => {
  if (!activeExternalPayload || !externalServerSelect.value) return;
  const nextServer = externalServerSelect.value;
  if (activeAnimeQueries && activeAnimeQueries[nextServer]) {
    activeAnimeServerId = nextServer;
    const label = externalServerSelect.options[externalServerSelect.selectedIndex]?.text || nextServer;
    loadExternalFrame(activeAnimeQueries[nextServer], { title: `${label} player` });
    externalServerStatus.textContent = `Using ${label}.`;
    return;
  }
  externalServerStatus.textContent = 'Switching server…';
  await playExternalPlayer(activeExternalPayload, activeExternalTitle, nextServer);
});

animeTrackSelect?.addEventListener('change', async () => {
  if (!activeExternalPayload) return;
  activeAnimeTrack = animeTrackSelect.value === 'dub' ? 'dub' : 'sub';
  externalServerStatus.textContent = `Switching to ${activeAnimeTrack.toUpperCase()}…`;
  await playExternalPlayer({ ...activeExternalPayload, subOrDub: activeAnimeTrack }, activeExternalTitle, externalServerSelect.value || activeAnimeServerId);
});

document.getElementById('player-episode-apply').addEventListener('click', async () => {
  if (!activeExternalPayload || activeExternalPayload.mediaType !== 'tv') return;
  const season = Number(playerSeasonInput.value);
  const episode = Number(playerEpisodeInput.value);
  if (!Number.isInteger(season) || season < 0 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999) {
    playerEpisodeStatus.textContent = 'Enter a season from 0–999 and episode from 1–9999.';
    return;
  }
  playerEpisodeStatus.textContent = 'Loading selected episode…';
  const targetServer = activeExternalPayload.isAnime
    ? (externalServerSelect.value || activeAnimeServerId || 'vidlink')
    : (externalServerSelect.value || activeExternalServerId || '');
  await playExternalPlayer({ ...activeExternalPayload, season, episode }, activeExternalTitle, targetServer);
  playerEpisodeStatus.textContent = activeExternalPayload.isAnime
    ? `Selected Episode ${episode}.`
    : `Selected Season ${season}, Episode ${episode}.`;
});

document.querySelectorAll('.query-chip').forEach(button => {
  button.addEventListener('click', () => {
    searchInput.value = button.dataset.query || button.textContent.trim();
    void searchTitles();
  });
});

document.querySelectorAll('[data-source-filter]').forEach(button => {
  button.addEventListener('click', () => {
    resultSourceFilter.value = button.dataset.sourceFilter;
    document.querySelectorAll('[data-source-filter]').forEach(item => item.classList.toggle('active', item === button));
    applyResultFilters();
  });
});

document.getElementById('search-form').addEventListener('submit', event => {
  event.preventDefault();
  void searchTitles();
});

loadMoreButton.addEventListener('click', () => renderMoreResults(false));
pageSizeSelect.addEventListener('change', () => renderMoreResults(true));
resultSourceFilter.addEventListener('change', () => {
  document.querySelectorAll('[data-source-filter]').forEach(item => item.classList.toggle('active', item.dataset.sourceFilter === resultSourceFilter.value));
  applyResultFilters();
});
genreFilter?.addEventListener('change', applyResultFilters);
timeRangeFilter?.addEventListener('change', applyResultFilters);

document.getElementById('episode-picker-close').addEventListener('click', () => hideModal(episodePickerModal));
episodePickerModal.addEventListener('click', event => { if (event.target === episodePickerModal) hideModal(episodePickerModal); });
document.getElementById('player-close').addEventListener('click', closePlayer);
playerModal.addEventListener('click', event => { if (event.target === playerModal) closePlayer(); });

async function loadTmdbSeasonEpisodes(item, seasonNumber, episodesContainer) {
  episodesContainer.innerHTML = '<div class="empty">Loading episodes…</div>';
  try {
    const response = await fetch(`/api/tv/${encodeURIComponent(item.tmdbId)}/seasons/${encodeURIComponent(seasonNumber)}/episodes`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load this season.');
    episodesContainer.replaceChildren();
    if (!data.episodes?.length) {
      episodesContainer.innerHTML = '<div class="empty">No episodes are listed for this season.</div>';
      return;
    }
    const lastWatched = getLastWatchedForShow(item);
    const epFragment = document.createDocumentFragment();
    data.episodes.forEach(episode => {
      const isLast = Boolean(
        lastWatched &&
        Number(lastWatched.season) === Number(seasonNumber) &&
        Number(lastWatched.episode) === Number(episode.episodeNumber)
      );
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'episode-choice' + (isLast ? ' is-last-watched' : '');
      const number = document.createElement('span');
      number.className = 'episode-number';
      number.textContent = `E${String(episode.episodeNumber).padStart(2, '0')}`;
      const copy = document.createElement('span');
      copy.className = 'episode-copy';
      const name = document.createElement('strong');
      name.className = 'episode-name';
      name.textContent = episode.name || 'Untitled episode';
      if (isLast) {
        const badge = document.createElement('span');
        badge.className = 'episode-last-badge';
        badge.textContent = 'Last watched';
        name.append(badge);
      }
      const overview = document.createElement('span');
      overview.className = 'episode-overview';
      overview.textContent = episode.overview || 'Select to play this episode';
      copy.append(name, overview);
      const play = document.createElement('span');
      play.className = 'episode-play';
      play.setAttribute('aria-hidden', 'true');
      play.textContent = '▶';
      button.append(number, copy, play);
      button.title = episode.overview || episode.name || '';
      button.addEventListener('click', async clickEvent => {
        clickEvent.stopPropagation();
        hideModal(episodePickerModal);
        await playExternalPlayer({
          mediaType: 'tv',
          id: item.tmdbId,
          idType: 'tmdb',
          season: seasonNumber,
          episode: episode.episodeNumber,
          isAnime: Boolean(item.isAnime),
          title: item.title,
          year: item.year
        }, `${item.title} · S${seasonNumber}E${episode.episodeNumber} · ${episode.name || ''}`, '', item);
      });
      epFragment.append(button);
    });
    episodesContainer.append(epFragment);
  } catch (error) {
    episodesContainer.innerHTML = `<div class="empty">${escapeHtml(error.message || 'Could not load episodes.')}</div>`;
  }
}

function openAnimeEpisodePicker(item) {
  episodePickerContent.replaceChildren();
  const details = document.createElement('div');
  details.className = 'tmdb-series-details episode-picker-details';

  const jumpForm = document.createElement('form');
  jumpForm.className = 'settings-row-form';
  const jumpLabel = document.createElement('label');
  jumpLabel.className = 'season-label';
  jumpLabel.style.flex = '1 1 180px';
  jumpLabel.textContent = item.episodes ? `Jump to episode (1–${item.episodes})` : 'Jump to any episode (ongoing series)';
  const lastAnimeWatched = getLastWatchedForShow(item);
  const jumpInput = document.createElement('input');
  jumpInput.type = 'number';
  jumpInput.className = 'select-control';
  jumpInput.min = '1';
  jumpInput.max = String(item.episodes && Number(item.episodes) > 0 ? Number(item.episodes) : 9999);
  jumpInput.value = String(lastAnimeWatched?.episode || 1);
  jumpInput.inputMode = 'numeric';
  jumpLabel.append(jumpInput);
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'submit';
  jumpBtn.className = 'btn btn-primary';
  jumpBtn.textContent = 'Play episode';
  jumpForm.append(jumpLabel, jumpBtn);
  jumpForm.addEventListener('submit', async event => {
    event.preventDefault();
    const ep = Number(jumpInput.value);
    if (!Number.isInteger(ep) || ep < 1 || ep > 9999) return;
    hideModal(episodePickerModal);
    await playExternalPlayer(
      { mediaType: 'tv', id: item.malId, malId: item.malId, idType: 'mal', isAnime: true, season: 1, episode: ep, title: item.title, year: item.year },
      `${item.title} · Episode ${ep}`,
      activeAnimeServerId || 'vidlink',
      item
    );
  });
  details.append(jumpForm);

  const total = Number(item.episodes) > 0 ? Math.min(Number(item.episodes), 200) : 24;
  const list = document.createElement('div');
  list.className = 'episode-list';
  const frag = document.createDocumentFragment();
  for (let ep = 1; ep <= total; ep += 1) {
    const isLast = Boolean(lastAnimeWatched && Number(lastAnimeWatched.episode) === ep);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'episode-choice' + (isLast ? ' is-last-watched' : '');
    const number = document.createElement('span');
    number.className = 'episode-number';
    number.textContent = `E${String(ep).padStart(2, '0')}`;
    const copy = document.createElement('span');
    copy.className = 'episode-copy';
    const name = document.createElement('strong');
    name.className = 'episode-name';
    name.textContent = `Episode ${ep}`;
    if (isLast) {
      const badge = document.createElement('span');
      badge.className = 'episode-last-badge';
      badge.textContent = 'Last watched';
      name.append(badge);
    }
    const overview = document.createElement('span');
    overview.className = 'episode-overview';
    overview.textContent = `Play via VidLink / AnimeEmbed (MAL #${item.malId})`;
    copy.append(name, overview);
    const play = document.createElement('span');
    play.className = 'episode-play';
    play.setAttribute('aria-hidden', 'true');
    play.textContent = '▶';
    button.append(number, copy, play);
    button.addEventListener('click', async clickEvent => {
      clickEvent.stopPropagation();
      hideModal(episodePickerModal);
      await playExternalPlayer(
        { mediaType: 'tv', id: item.malId, malId: item.malId, idType: 'mal', isAnime: true, season: 1, episode: ep, title: item.title, year: item.year },
        `${item.title} · Episode ${ep}`,
        '',
        item
      );
    });
    frag.append(button);
  }
  list.append(frag);
  details.append(list);
  episodePickerContent.append(details);
  document.getElementById('episode-picker-title').textContent = item.title || 'Choose an episode';
  showModal(episodePickerModal);
}

async function expandTmdbShow(item) {
  episodePickerContent.replaceChildren();
  const details = document.createElement('div');
  details.className = 'tmdb-series-details episode-picker-details';
  details.innerHTML = '<div class="section-note">Loading seasons…</div>';
  episodePickerContent.append(details);
  document.getElementById('episode-picker-title').textContent = item.title || 'Choose an episode';
  showModal(episodePickerModal);
  try {
    const response = await fetch(`/api/tv/${encodeURIComponent(item.tmdbId)}/seasons`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load seasons.');
    const seasons = (Array.isArray(data.seasons) ? data.seasons : [])
      .filter(s => Number.isInteger(Number(s.seasonNumber)) && Number(s.episodeCount) > 0)
      .sort((a, b) => Number(a.seasonNumber) - Number(b.seasonNumber));
    if (item.tmdbId) tvSeasonsCache.set(String(item.tmdbId), seasons);
    details.replaceChildren();
    if (!seasons.length) {
      details.innerHTML = '<div class="section-note">No seasons are listed for this show.</div>';
      return;
    }
    const lastWatched = getLastWatchedForShow(item);
    const label = document.createElement('label');
    label.className = 'season-label';
    label.textContent = 'Choose season';
    const select = document.createElement('select');
    select.className = 'select-control season-select';
    seasons.forEach(season => {
      const option = document.createElement('option');
      option.value = season.seasonNumber;
      option.textContent = `${season.name || `Season ${season.seasonNumber}`} · ${season.episodeCount} episodes`;
      select.append(option);
    });
    if (lastWatched?.season != null && seasons.some(s => Number(s.seasonNumber) === Number(lastWatched.season))) {
      select.value = String(lastWatched.season);
    }
    const episodes = document.createElement('div');
    episodes.className = 'episode-list';
    label.append(select);
    details.append(label, episodes);
    const loadSelected = () => loadTmdbSeasonEpisodes(item, select.value, episodes);
    select.addEventListener('change', event => {
      event.stopPropagation();
      loadSelected();
    });
    await loadSelected();
  } catch (error) {
    details.innerHTML = `<div class="section-note">${escapeHtml(error.message || 'Could not load seasons.')}</div>`;
  }
}

document.addEventListener('click', event => {
  const button = event.target.closest('.watchlist-toggle');
  if (!button || button.dataset.homeWatchlist) return;
  event.stopPropagation();
  const card = button.closest('[data-card-type]');
  if (!card) return;
  const index = Number(card.dataset.index);
  const type = card.dataset.cardType;
  const items = type === 'anime' ? animeResults : tmdbResults;
  const item = items?.[index];
  if (!item) return;
  const saved = toggleWatchlist(makeWatchlistItem(item, type));
  button.classList.toggle('active', saved);
  button.textContent = saved ? '★' : '☆';
  button.setAttribute('aria-label', saved ? 'Remove from watchlist' : 'Add to watchlist');
  button.title = saved ? 'Remove from watchlist' : 'Add to watchlist';
  setStatus(saved ? 'Added to watchlist.' : 'Removed from watchlist.', 'success');
});

document.addEventListener('click', event => {
  if (event.target.closest('.watchlist-toggle')) return;
  if (event.target.closest('.tmdb-series-details')) return;
  const card = event.target.closest('[data-card-type]');
  if (!card) return;
  const index = Number(card.dataset.index);
  const type = card.dataset.cardType;
  if (type === 'anime') {
    const item = animeResults[index];
    if (!item) return;
    if (item.mediaType === 'movie' || item.episodes === 1) {
      void playExternalPlayer(
        { mediaType: 'movie', id: item.malId, malId: item.malId, idType: 'mal', isAnime: true, title: item.title, year: item.year },
        item.title,
        '',
        item
      );
    } else {
      openAnimeEpisodePicker(item);
    }
    return;
  }
  const item = tmdbResults[index];
  if (!item) return;
  if (item.mediaType === 'movie') {
    void playExternalPlayer({ mediaType: 'movie', id: item.tmdbId, idType: 'tmdb', isAnime: Boolean(item.isAnime), title: item.title, year: item.year }, item.title, '', item);
  } else {
    void expandTmdbShow(item);
  }
});

document.addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.card')) {
    event.preventDefault();
    event.target.click();
  }
  if (event.key === 'Escape') {
    if (playerModal.classList.contains('open')) closePlayer();
    else if (episodePickerModal.classList.contains('open')) hideModal(episodePickerModal);
  }
});

window.MysteryVault = window.MysteryVault || {};
window.MysteryVault.isWatchlisted = isWatchlisted;
window.MysteryVault.toggleWatchlistItem = (item, type) => {
  const saved = toggleWatchlist(makeWatchlistItem(item, type));
  setStatus(saved ? 'Added to watchlist.' : 'Removed from watchlist.', 'success');
  return saved;
};
window.MysteryVault.openItem = item => {
  if (!item?.tmdbId || !item?.mediaType) return;
  if (item.mediaType === 'movie') {
    void playExternalPlayer({ mediaType: 'movie', id: item.tmdbId, idType: 'tmdb', isAnime: Boolean(item.isAnime), title: item.title || 'Movie', year: item.year || '' }, item.title || 'Movie', '', item);
  } else {
    void expandTmdbShow(item);
  }
};

const continueSection = document.getElementById('continue-watching-section');
const homeContinueGrid = document.getElementById('home-continue-grid');

function resumeContinueItem(entry) {
  if (!entry) return;
  const baseTitle = cleanBaseTitle(entry.title) || 'Untitled';
  if (entry.isAnime && entry.malId) {
    const ep = entry.episode ?? 1;
    const payload = entry.mediaType === 'tv'
      ? { mediaType: 'tv', id: entry.tmdbId || entry.malId, malId: entry.malId, idType: entry.tmdbId ? 'tmdb' : 'mal', isAnime: true, subOrDub: entry.subOrDub || activeAnimeTrack || 'sub', season: 1, episode: ep, title: baseTitle, year: entry.year }
      : { mediaType: 'movie', id: entry.tmdbId || entry.malId, malId: entry.malId, idType: entry.tmdbId ? 'tmdb' : 'mal', isAnime: true, subOrDub: entry.subOrDub || activeAnimeTrack || 'sub', title: baseTitle, year: entry.year };
    const title = payload.mediaType === 'tv' ? `${baseTitle} · Ep ${ep}` : baseTitle;
    void playExternalPlayer(payload, title, entry.serverId || activeAnimeServerId, { ...entry, title: baseTitle });
    return;
  }
  if (entry.tmdbId && entry.mediaType) {
    const s = entry.season ?? 1;
    const e = entry.episode ?? 1;
    const payload = entry.mediaType === 'tv'
      ? { mediaType: 'tv', id: entry.tmdbId, idType: 'tmdb', season: s, episode: e, isAnime: Boolean(entry.isAnime), title: baseTitle, year: entry.year }
      : { mediaType: 'movie', id: entry.tmdbId, idType: 'tmdb', isAnime: Boolean(entry.isAnime), title: baseTitle, year: entry.year };
    const title = entry.mediaType === 'tv' ? `${baseTitle} · S${s}E${e}` : baseTitle;
    void playExternalPlayer(payload, title, entry.serverId || '', { ...entry, title: baseTitle });
  }
}

function openContinueOptions(entry) {
  if (!entry) return;
  const baseTitle = cleanBaseTitle(entry.title) || 'Untitled';
  if (entry.isAnime && entry.malId && entry.mediaType !== 'movie') {
    openAnimeEpisodePicker({
      malId: entry.malId,
      tmdbId: entry.tmdbId || '',
      title: baseTitle,
      year: entry.year || '',
      posterUrl: entry.poster || '',
      backdropUrl: entry.backdropUrl || '',
      episodes: entry.episodes || null,
      mediaType: 'tv',
      isAnime: true
    });
    return;
  }
  if (entry.mediaType === 'tv' && entry.tmdbId) {
    void expandTmdbShow({
      tmdbId: entry.tmdbId,
      title: baseTitle,
      year: entry.year || '',
      posterUrl: entry.poster || '',
      backdropUrl: entry.backdropUrl || '',
      mediaType: 'tv'
    });
    return;
  }
  if (baseTitle) {
    searchInput.value = baseTitle;
    void searchTitles();
    searchSection?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function renderHomeContinueWatching() {
  if (!continueSection || !homeContinueGrid || !window.MysteryVaultContinue) return;
  const items = window.MysteryVaultContinue.getAll().filter(i => i.mode !== 'torrent').slice(0, 6);
  continueSection.classList.toggle('hidden', items.length === 0);
  homeContinueGrid.replaceChildren();
  if (!items.length) return;
  const frag = document.createDocumentFragment();
  items.forEach(item => {
    const baseTitle = cleanBaseTitle(item.title) || 'Untitled';
    const isShow = item.mediaType === 'tv';
    const card = document.createElement('article');
    card.className = 'continue-card clickable';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', 'Resume ' + baseTitle);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'continue-thumb-wrap';
    const img = document.createElement('img');
    img.className = 'continue-thumb';
    const initialArt = window.MysteryVaultImages?.hasRealImage(item.backdropUrl)
      ? item.backdropUrl
      : window.MysteryVaultImages?.hasRealImage(item.poster)
        ? item.poster
        : POSTER_FALLBACK;
    img.src = initialArt;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    if (item.tmdbId) {
      img.dataset.tmdbId = item.tmdbId;
      img.dataset.mediaType = item.mediaType || '';
      img.dataset.imageKind = 'backdrop';
      if (initialArt === POSTER_FALLBACK) img.dataset.needsTmdbImage = '1';
    }
    img.onerror = () => {
      img.onerror = null;
      img.src = POSTER_FALLBACK;
    };

    const badge = document.createElement('span');
    badge.className = 'provider-pill';
    if (isShow && item.isAnime && item.episode != null) {
      badge.textContent = `Ep ${item.episode}`;
    } else if (isShow && item.season != null && item.episode != null) {
      badge.textContent = `S${item.season} · E${item.episode}`;
    } else {
      badge.textContent = item.provider || 'Movie';
    }
    thumbWrap.append(img, badge);

    const info = document.createElement('div');
    info.className = 'continue-info';
    const titleEl = document.createElement('div');
    titleEl.className = 'continue-title';
    titleEl.textContent = baseTitle;
    const metaEl = document.createElement('div');
    metaEl.className = 'continue-meta';
    const epLabel = isShow
      ? (item.isAnime && item.episode != null ? `Last: Ep ${item.episode}` : (item.season != null && item.episode != null ? `Last: S${item.season} E${item.episode}` : 'TV Series'))
      : 'Movie';
    metaEl.textContent = [item.year, epLabel].filter(Boolean).join(' · ');

    const actions = document.createElement('div');
    actions.className = 'continue-card-actions';

    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'btn btn-primary';
    resumeBtn.textContent = isShow
      ? (item.isAnime && item.episode != null ? `▶ Ep ${item.episode}` : (item.season != null && item.episode != null ? `▶ S${item.season} E${item.episode}` : '▶ Resume'))
      : '▶ Resume';
    resumeBtn.addEventListener('click', event => {
      event.stopPropagation();
      resumeContinueItem(item);
    });

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'btn btn-secondary';
    pickBtn.textContent = isShow ? 'Episodes' : 'Choose';
    pickBtn.addEventListener('click', event => {
      event.stopPropagation();
      openContinueOptions(item);
    });

    actions.append(resumeBtn, pickBtn);
    info.append(titleEl, metaEl, actions);
    card.append(thumbWrap, info);

    const open = () => resumeContinueItem(item);
    card.addEventListener('click', open);
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
    });
    frag.append(card);
  });
  homeContinueGrid.append(frag);
  window.MysteryVaultImages?.hydrateMissingImages(homeContinueGrid);
}

window.addEventListener('mystery-vault:continue-watching-updated', () => {
  if (!playerModal.classList.contains('open')) renderHomeContinueWatching();
});

async function initializeApp() {
  renderHomeContinueWatching();
  const params = new URLSearchParams(location.search);
  const initialQuery = params.get('q');
  const resumeId = params.get('resume');
  const pickId = params.get('pick');
  if (initialQuery) {
    searchInput.value = initialQuery;
    void searchTitles();
  } else if (pickId && window.MysteryVaultContinue) {
    const target = window.MysteryVaultContinue.getAll().find(item => item.id === pickId);
    if (target) openContinueOptions(target);
  } else if (resumeId && window.MysteryVaultContinue) {
    const target = window.MysteryVaultContinue.getAll().find(item => item.id === resumeId);
    if (target) resumeContinueItem(target);
  }
}

void initializeApp();
