'use strict';
    const catalogGrid = document.getElementById('catalog-grid');
    const torrentGrid = document.getElementById('torrent-grid');
    const searchSection = document.getElementById('search-results-section');
    const searchInput = document.getElementById('search');
    const statusBanner = document.getElementById('status-banner');
    const fileModal = document.getElementById('file-modal');
    const modalTorrentTitle = document.getElementById('modal-torrent-title');
    const fileListContainer = document.getElementById('file-list-container');
    const playerModal = document.getElementById('player-modal');
    const nowPlaying = document.getElementById('now-playing');
    const video = document.getElementById('video-element');
    const externalFrame = document.getElementById('external-player-frame');
    const externalPlayerControls = document.getElementById('external-player-controls');
    const externalServerControl = document.getElementById('external-server-control');
    const externalServerSelect = document.getElementById('external-server-select');
    const externalServerStatus = document.getElementById('external-server-status');
    const externalEpisodeControl = document.getElementById('external-episode-control');
    const sandboxToggle = document.getElementById('external-sandbox-toggle');
    const SANDBOX_KEY = 'mystery-vault-player-sandbox';
    let sandboxEnabled = localStorage.getItem(SANDBOX_KEY) !== 'false';
    if (sandboxToggle) sandboxToggle.checked = sandboxEnabled;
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
    let activeAnimeQueries = null;
    const animeTrackLabel = document.getElementById('anime-track-label');
    const animeTrackSelect = document.getElementById('anime-track-select');
    const playerTip = document.getElementById('player-tip');
    let currentPlaybackMode = 'torrent';
    let activeTorrentMeta = null;
    let lastProgressSaveAt = 0;
    const loadMoreButton = document.getElementById('load-more');
    const pageSizeSelect = document.getElementById('page-size');
    const resultSourceFilter = document.getElementById('result-source-filter');
    const mediaTypeFilter = document.getElementById('media-type-filter');
    const genreFilter = document.getElementById('genre-filter');
    const timeRangeFilter = document.getElementById('time-range-filter');
    const qualityFilter = document.getElementById('quality-filter');
    const qualityFilterWrap = document.getElementById('quality-filter-wrap');
    let searchResults = [];
    let tmdbResults = [];
    let animeResults = [];
    let unifiedResults = [];
    let filteredResults = [];
    let visibleCount = 0;
    let currentSource = null;
    let searchController = null;
    let tmdbController = null;
    let animeController = null;
    let selectionController = null;
    const POSTER_FALLBACK = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><rect width="400" height="600" fill="#2b2b2b"/><text x="200" y="285" fill="#60cdff" font-size="54" text-anchor="middle">✦</text><text x="200" y="340" fill="#a8a8a8" font-family="Segoe UI, sans-serif" font-size="20" text-anchor="middle">No poster available</text></svg>');

    function setStatus(message, kind = '') {
      statusBanner.textContent = message;
      statusBanner.dataset.kind = kind;
    }
    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
    }
    function posterUrl(value) {
      return window.MysteryVaultImages?.hasRealImage(value) ? value : POSTER_FALLBACK;
    }
    function showModal(modal) { modal.classList.add('open'); document.body.style.overflow = 'hidden'; }
    function hideModal(modal) {
      modal.classList.remove('open');
      if (!document.querySelector('.modal.open')) document.body.style.overflow = '';
    }
    function formatSize(size) {
      const n = Number(size);
      return Number.isFinite(n) && n > 0 ? `${n.toLocaleString()} MB` : 'Size unknown';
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
      if (window.mysteryVault?.saveWatchlist) {
        void window.mysteryVault.saveWatchlist(watchlistCache).catch(error => console.warn('Could not persist watchlist:', error));
      }
    }
    function makeWatchlistItem(item, type) {
      const isTmdb = type === 'tmdb';
      const isAnimeCard = type === 'anime';
      return {
        id: isTmdb ? `tmdb:${item.mediaType}:${item.tmdbId}` : isAnimeCard ? `anime:mal:${item.malId}` : `${type}:${item.id || item.source || item.magnet}`,
        title: item.title || 'Untitled',
        year: item.year || '',
        poster: posterUrl((isTmdb || isAnimeCard) ? item.posterUrl : item.poster),
        type,
        mediaType: item.mediaType || null,
        tmdbId: item.tmdbId || null,
        malId: item.malId || null,
        source: item.source || item.magnet || null,
        provider: item.provider || (isTmdb ? 'TMDB' : isAnimeCard ? 'Anime' : type === 'catalog' ? 'Curated' : 'Torrent'),
        quality: item.quality || null,
        torrentType: item.torrentType || null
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
      const isTmdb = type === 'tmdb';
      const isAnimeCard = type === 'anime';
      const rawPoster = (isTmdb || isAnimeCard) ? item.posterUrl : item.poster;
      const poster = escapeHtml(posterUrl(rawPoster));
      const provider = type === 'catalog' ? 'Curated' : isTmdb ? 'TMDB' : isAnimeCard ? 'Anime · MAL' : (item.provider || 'Torrent');
      const metaLeft = type === 'catalog'
        ? escapeHtml(item.year || '')
        : isTmdb
          ? `${escapeHtml(item.year || 'Year unknown')} · ${item.mediaType === 'movie' ? 'Movie' : 'TV show'}`
          : isAnimeCard
            ? `${escapeHtml(item.year || item.animeType || 'Anime')}${item.episodes ? ` · ${item.episodes} eps` : ''}`
            : `Seeds: ${Number(item.seeders || 0).toLocaleString()}`;
      const metaRight = type === 'catalog'
        ? 'Quick pick'
        : isTmdb
          ? (item.mediaType === 'movie' ? 'Play movie' : 'View seasons')
          : isAnimeCard
            ? (item.mediaType === 'movie' ? 'Play anime' : 'Episodes')
            : (item.quality ? escapeHtml(item.quality) : `${Number(item.score || 0)} score`);
      const watchlistItem = makeWatchlistItem(item, type);
      const watchlisted = isWatchlisted(watchlistItem.id);
      const needsTmdb = !window.MysteryVaultImages?.hasRealImage(rawPoster) && Boolean(item.tmdbId || item.imdb);
      const tmdbAttrs = [
        item.tmdbId ? `data-tmdb-id="${escapeHtml(item.tmdbId)}"` : '',
        item.imdb ? `data-imdb-id="${escapeHtml(item.imdb)}"` : '',
        item.mediaType ? `data-media-type="${escapeHtml(item.mediaType)}"` : '',
        needsTmdb ? 'data-needs-tmdb-image="1"' : ''
      ].filter(Boolean).join(' ');
      return `<article class="card" tabindex="0" role="button" data-card-type="${type}" data-index="${index}" aria-label="Select ${title}">
        <div class="poster-wrap"><img src="${poster}" alt="" loading="lazy" decoding="async" ${tmdbAttrs} onerror="this.onerror=null;this.src='${POSTER_FALLBACK}'"><div class="poster-overlay"></div>
          <span class="provider-pill">${escapeHtml(provider)}</span><span class="play-hint" aria-hidden="true">▶</span>
          <button class="watchlist-toggle${watchlisted ? ' active' : ''}" type="button" data-watchlist-id="${escapeHtml(watchlistItem.id)}" aria-label="${watchlisted ? 'Remove from watchlist' : 'Add to watchlist'}" title="${watchlisted ? 'Remove from watchlist' : 'Add to watchlist'}">${watchlisted ? '★' : '☆'}</button></div>
        <div class="card-info"><div class="card-title">${title}</div><div class="meta-row"><span>${metaLeft}</span><span class="meta-tag">${metaRight}</span></div></div>
      </article>`;
    }

    async function loadCatalog() {
      try {
        const response = await fetch('/api/library');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const items = await response.json();
        catalogGrid.innerHTML = items.length
          ? items.map((item, index) => cardMarkup(item, index, 'catalog')).join('')
          : '<div class="empty">No curated titles are available right now.</div>';
        catalogGrid._items = items;
        window.MysteryVaultImages?.hydrateMissingImages(catalogGrid);
      } catch (error) {
        catalogGrid.innerHTML = '<div class="empty">Could not load the curated library. Check that the server is running.</div>';
      }
    }

    let activeSearchRunId = 0;

    async function searchTorrents() {
      const query = searchInput.value.trim();
      const wantsTorrents = true;
      const wantsTmdb = true;
      const wantsAnime = true;

      if (!query) {
        searchSection.classList.add('hidden');
        setStatus('Enter a title to search.');
        searchInput.focus();
        return;
      }

      const runId = ++activeSearchRunId;
      searchController?.abort();
      tmdbController?.abort();
      animeController?.abort();
      searchController = wantsTorrents ? new AbortController() : null;
      tmdbController = wantsTmdb ? new AbortController() : null;
      animeController = wantsAnime ? new AbortController() : null;
      const searchFormEl = document.getElementById('search-form');
      searchFormEl?.classList.add('is-searching');
      searchSection.classList.remove('hidden');
      loadMoreButton.classList.add('hidden');
      torrentGrid.innerHTML = Array.from({ length: 8 }, () =>
        '<div class="skeleton-card" aria-hidden="true"><div class="skeleton-poster"></div><div class="skeleton-lines"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div></div>'
      ).join('');
      searchResults = [];
      tmdbResults = [];
      animeResults = [];
      unifiedResults = [];
      setStatus(`Searching torrent sources, APIBay, TMDB, and Anime (MAL) for “${query}”…`);

      const refreshMergedResults = () => {
        if (runId !== activeSearchRunId) return;
        unifiedResults = [
          ...searchResults.map((item, index) => ({ type: 'search', index })),
          ...tmdbResults.map((item, index) => ({ type: 'tmdb', index })),
          ...animeResults.map((item, index) => ({ type: 'anime', index }))
        ];
        if (unifiedResults.length) {
          populateQualityFilter();
          applyResultFilters();
        }
      };

      const tasks = [];
      if (wantsTorrents) {
        tasks.push((async () => {
          const response = await fetch(`/api/torrent-search?q=${encodeURIComponent(query)}&limit=50`, { signal: searchController.signal });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || `Torrent search failed (HTTP ${response.status})`);
          if (runId !== activeSearchRunId) return;
          searchResults = Array.isArray(data.results) ? data.results : [];
          refreshMergedResults();
        })());
      }
      if (wantsTmdb) {
        tasks.push((async () => {
          const response = await fetch(`/api/title-search?q=${encodeURIComponent(query)}`, { signal: tmdbController.signal });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || 'TMDB search failed.');
          if (runId !== activeSearchRunId) return;
          tmdbResults = Array.isArray(data.results) ? data.results : [];
          refreshMergedResults();
        })());
      }
      if (wantsAnime) {
        tasks.push((async () => {
          const response = await fetch(`/api/anime-search?q=${encodeURIComponent(query)}`, { signal: animeController.signal });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || 'Anime search failed.');
          if (runId !== activeSearchRunId) return;
          animeResults = Array.isArray(data.results) ? data.results : [];
          refreshMergedResults();
        })());
      }

      const outcomes = await Promise.allSettled(tasks);
      if (runId !== activeSearchRunId) return;
      searchFormEl?.classList.remove('is-searching');

      const errors = outcomes
        .filter(result => result.status === 'rejected' && result.reason?.name !== 'AbortError')
        .map(result => result.reason?.message || 'A search source failed.');
      unifiedResults = [
        ...searchResults.map((item, index) => ({ type: 'search', index })),
        ...tmdbResults.map((item, index) => ({ type: 'tmdb', index })),
        ...animeResults.map((item, index) => ({ type: 'anime', index }))
      ];
      populateQualityFilter();
      applyResultFilters();

      if (!unifiedResults.length) {
        torrentGrid.innerHTML = `<div class="empty">${escapeHtml(errors[0] || 'No matching results found.')}</div>`;
      }
      const summary = [
        wantsTorrents ? `${searchResults.length} torrent${searchResults.length === 1 ? '' : 's'}` : null,
        wantsTmdb ? `${tmdbResults.length} TMDB title${tmdbResults.length === 1 ? '' : 's'}` : null,
        wantsAnime ? `${animeResults.length} anime` : null
      ].filter(Boolean).join(', ');
      setStatus(errors.length
        ? `Search completed with notices (${summary}): ${errors.join(' · ')}`
        : `Search complete for “${query}”: ${summary}.`,
        errors.length && !unifiedResults.length ? 'error' : 'success');
    }

    function qualityKey(item) {
      const text = String(item.quality || item.resolution || '').toLowerCase();
      const match = text.match(/(2160|1440|1080|720|480|360)p?/);
      return match ? `${match[1]}p` : 'unknown';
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
      if (entry.type === 'tmdb') return tmdbResults[entry.index];
      if (entry.type === 'anime') return animeResults[entry.index];
      return searchResults[entry.index];
    }

    function matchesMediaType(item, entry, wanted) {
      if (!wanted || wanted === 'all') return true;
      if (entry.type === 'tmdb') {
        return (item.mediaType === 'tv' ? 'tv' : 'movie') === wanted;
      }
      if (entry.type === 'anime') {
        const isMovie = item.mediaType === 'movie' || Number(item.episodes) === 1;
        return (isMovie ? 'movie' : 'tv') === wanted;
      }
      if (item.provider === 'YTS') return wanted === 'movie';
      const title = String(item.title || '');
      const looksLikeTv = item.mediaType === 'tv' || /\bS\d{1,2}(?:E\d{1,2})?\b|\bSeason\s*\d+\b|\bComplete\s+Series\b|\bEpisode\s*\d+\b/i.test(title);
      return (looksLikeTv ? 'tv' : 'movie') === wanted;
    }

    function applyResultFilters() {
      const source = resultSourceFilter.value;
      const mediaType = mediaTypeFilter ? mediaTypeFilter.value : 'all';
      const quality = qualityFilter.value;
      const genre = genreFilter ? genreFilter.value : 'all';
      const timeRange = timeRangeFilter ? timeRangeFilter.value : 'all';
      filteredResults = unifiedResults.filter(entry => {
        const item = resolveEntryItem(entry);
        if (!item) return false;
        if (source !== 'all') {
          if (source === 'yts' && item.provider !== 'YTS') return false;
          if (source === 'archive' && item.provider !== 'Internet Archive') return false;
          if (source === 'tmdb' && entry.type !== 'tmdb') return false;
          if (source === 'anime' && entry.type !== 'anime' && !(entry.type === 'tmdb' && item.isAnime)) return false;
          if (source === 'apibay' && (entry.type !== 'search' || item.provider !== 'APIBay')) return false;
        }
        if (!matchesMediaType(item, entry, mediaType)) return false;
        if (entry.type === 'search' && quality !== 'all' && qualityKey(item) !== quality) return false;
        if (!matchesGenre(item, genre)) return false;
        if (!matchesTimeRange(item, timeRange)) return false;
        return true;
      });
      renderMoreResults(true);
      qualityFilterWrap.classList.toggle('filter-disabled', source === 'tmdb' || source === 'anime' || !searchResults.length);
    }

    function populateQualityFilter() {
      const qualities = [...new Set(searchResults.map(qualityKey))];
      const ordered = ['2160p', '1440p', '1080p', '720p', '480p', '360p', 'unknown'];
      const available = ordered.filter(value => qualities.includes(value));
      qualityFilter.innerHTML = '<option value="all">All qualities</option>' +
        available.map(value => `<option value="${value}">${value === 'unknown' ? 'Unspecified' : value}</option>`).join('');
      qualityFilter.value = 'all';
      qualityFilterWrap.classList.toggle('filter-disabled', resultSourceFilter.value === 'tmdb' || !searchResults.length);
    }

    function renderMoreResults(reset = false) {
      const batchSize = Number.parseInt(pageSizeSelect.value, 10) || 10;
      if (reset) {
        torrentGrid.innerHTML = '';
        visibleCount = 0;
      }
      const nextCount = Math.min(filteredResults.length, visibleCount + batchSize);
      const slice = filteredResults.slice(visibleCount, nextCount);
      const markup = slice.map(entry => {
        const item = resolveEntryItem(entry);
        return item ? cardMarkup(item, entry.index, entry.type) : '';
      }).join('');
      torrentGrid.insertAdjacentHTML('beforeend', markup);
      const renderedCards = torrentGrid.querySelectorAll('.card:not(.card-reveal)');
      renderedCards.forEach((cardEl, idx) => {
        cardEl.classList.add('card-reveal');
        if (idx < 12) cardEl.style.animationDelay = `${idx * 24}ms`;
      });
      window.MysteryVaultImages?.hydrateMissingImages(torrentGrid);
      visibleCount = nextCount;
      loadMoreButton.classList.toggle('hidden', visibleCount >= filteredResults.length);
      loadMoreButton.textContent = `Load more results (${filteredResults.length - visibleCount} left) ↓`;
      document.getElementById('results-note').textContent =
        filteredResults.length
          ? `Showing ${visibleCount} of ${filteredResults.length} filtered results (${unifiedResults.length} total).`
          : 'No results match the selected filters.';
      if (!filteredResults.length) torrentGrid.innerHTML = '<div class="empty">No results match these filters. Try changing the source or picture quality.</div>';
    }

    async function handleTorrentSelection(source, title, meta = null) {
      currentSource = source;
      activeTorrentMeta = meta ? { ...meta, source, title } : { source, title };
      if (selectionController) selectionController.abort();
      selectionController = new AbortController();
      setStatus(`Inspecting available video files for “${title}”…`);
      try {
        const response = await fetch(`/api/torrent-files?source=${encodeURIComponent(source)}`, { signal: selectionController.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not inspect this source.');
        if (!Array.isArray(data.files) || !data.files.length) {
          setStatus('No supported video files (.mp4, .mkv, .webm) were found in this source.', 'error');
          return;
        }
        setStatus('');
        if (data.files.length === 1) {
          playFile(source, data.files[0].index, data.files[0].name, activeTorrentMeta);
        } else {
          modalTorrentTitle.textContent = data.torrentName || title;
          fileListContainer.innerHTML = data.files.map(file =>
            `<button type="button" class="file-item" data-file-index="${Number(file.index)}">
              <span class="file-name">▣ &nbsp;${escapeHtml(file.path || file.name)}</span><span class="file-size">${escapeHtml(formatSize(file.sizeMB))}</span>
            </button>`
          ).join('');
          fileListContainer._source = source;
          fileListContainer._files = data.files;
          showModal(fileModal);
        }
      } catch (error) {
        if (error.name === 'AbortError') return;
        console.error('Error inspecting torrent files:', error);
        setStatus(error.message || 'Failed to inspect torrent metadata.', 'error');
      }
    }

    function saveTorrentProgress(force = false) {
      if (currentPlaybackMode !== 'torrent' || !activeTorrentMeta || !window.MysteryVaultContinue) return;
      const now = Date.now();
      if (!force && now - lastProgressSaveAt < 30000) return;
      lastProgressSaveAt = now;
      window.MysteryVaultContinue.upsert({
        id: activeTorrentMeta.id || `torrent:${activeTorrentMeta.source}:${activeTorrentMeta.fileIndex ?? 0}`,
        mode: 'torrent',
        title: activeTorrentMeta.title || activeTorrentMeta.fileName || 'Torrent stream',
        year: activeTorrentMeta.year || '',
        poster: activeTorrentMeta.poster || '',
        backdropUrl: activeTorrentMeta.backdropUrl || '',
        tmdbId: activeTorrentMeta.tmdbId || '',
        imdbId: activeTorrentMeta.imdb || activeTorrentMeta.imdbId || '',
        mediaType: activeTorrentMeta.mediaType || '',
        provider: activeTorrentMeta.provider || 'Torrent',
        source: activeTorrentMeta.source,
        fileIndex: activeTorrentMeta.fileIndex,
        fileName: activeTorrentMeta.fileName || '',
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0
      });
    }

    video.addEventListener('timeupdate', () => saveTorrentProgress(false));
    video.addEventListener('pause', () => saveTorrentProgress(true));

    function playFile(source, fileIndex, fileName, meta = null, startTime = 0) {
      hideModal(fileModal);
      currentPlaybackMode = 'torrent';
      activeTorrentMeta = {
        ...(meta || activeTorrentMeta || {}),
        source,
        fileIndex,
        fileName: fileName || '',
        id: (meta && meta.id) || `torrent:${source}:${fileIndex}`
      };
      externalFrame.src = 'about:blank';
      externalFrame.removeAttribute('src');
      externalFrame.classList.add('hidden');
      externalPlayerControls.classList.add('hidden');
      externalServerControl.classList.add('hidden');
      externalServerStatus.textContent = '';
      activeExternalPayload = null;
      video.classList.remove('hidden');
      playerTip.textContent = 'Tip: use a smaller 720p release with healthy seed availability for faster starts.';
      nowPlaying.textContent = fileName ? `Streaming · ${fileName}` : 'Now playing';
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.src = `/api/stream-file?source=${encodeURIComponent(source)}&fileIndex=${encodeURIComponent(fileIndex)}`;
      if (Number(startTime) > 5) {
        const seekOnLoad = () => {
          if (Number.isFinite(video.duration) && startTime < video.duration - 10) {
            try { video.currentTime = startTime; } catch (_) {}
          }
        };
        video.addEventListener('loadedmetadata', seekOnLoad, { once: true });
      }
      saveTorrentProgress(true);
      showModal(playerModal);
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => setStatus('Press play in the video controls to begin playback.'));
      }
    }

    async function closePlayer() {
      const closingMode = currentPlaybackMode;
      if (closingMode === 'torrent') saveTorrentProgress(true);
      video.pause();
      video.removeAttribute('src');
      video.load();
      externalFrame.src = 'about:blank';
      externalFrame.removeAttribute('src');
      externalFrame.classList.add('hidden');
      video.classList.remove('hidden');
      hideModal(playerModal);
      renderHomeContinueWatching();
      if (closingMode === 'external') {
        setStatus('External player closed.', 'success');
        return;
      }
      // Server-side endpoint destroys all active torrent sessions, not just the HTTP stream.
      try {
        await fetch('/api/stop-stream', { method: 'POST', keepalive: true });
        setStatus('Player closed. All torrent sessions have been stopped.', 'success');
      } catch (error) {
        setStatus('Player closed, but the server could not confirm torrent cleanup. Check the server log.', 'error');
      }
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
          ? 'Configured servers: ' + externalProviders.map(provider => provider.name).join(', ') + '.'
          : 'No valid external servers found. Check EMBED_SERVERS and each EMBED_<ID>_* setting.';
        return externalProviders;
      })
      .catch(error => {
        externalStatus.textContent = error.message || 'Could not load player server configuration.';
        externalProviders = [];
        return externalProviders;
      });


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
      externalStatus.textContent = isAnimeTitle ? 'Looking up MAL ID via Jikan…' : 'Preparing external player…';
      externalPlayerControls.classList.add('hidden'); externalServerStatus.textContent = ''; playerEpisodeStatus.textContent = '';
      try {
        const { _meta, ...cleanPayload } = activeExternalPayload;
        const response = await fetch('/api/external-player', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...cleanPayload, serverId: requestedServer })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not prepare external playback.');
        currentPlaybackMode = 'external';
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
        video.pause(); video.removeAttribute('src'); video.load(); video.classList.add('hidden');
        externalFrame.classList.remove('hidden'); externalFrame.title = `${result.providerName} external player`;
        applyExternalSandbox();
        nowPlaying.textContent = displayTitle || `External player · ${payload.id}`;
        playerTip.textContent = usingAnime
          ? `Embedded provider: ${result.providerName} · MAL #${result.malId} (${activeAnimeTrack.toUpperCase()}). Switch between VidLink and AnimeEmbed above.`
          : `Embedded provider: ${result.providerName}. The provider controls playback and availability.`;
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
        // Set src only after opening the modal so a fast iframe load cannot beat the load handler.
        externalFrame.src = result.url;
        externalStatus.textContent = usingAnime
          ? `Opened ${result.providerName} (MAL #${result.malId})${displayTitle ? ` for ${displayTitle}` : ''}.`
          : `Opened ${result.providerName}${displayTitle ? ` for ${displayTitle}` : ''}.`;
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
            episodes: Number(mergedMeta.episodes || 0) || null,
            mediaType: payload.mediaType,
            season: payload.mediaType === 'tv' ? Number(payload.season ?? 1) : null,
            episode: payload.mediaType === 'tv' ? Number(payload.episode ?? 1) : null,
            serverId: result.providerId || '',
            provider: result.providerName || (usingAnime ? 'Anime' : 'TMDB')
          });
        }
        if (window.MysteryVaultSecretHistory && (payload?.id || result.malId) && payload?.mediaType) {
          const cleanTitle = cleanBaseTitle(mergedMeta.title || displayTitle) || `Title ${payload.id || result.malId}`;
          window.MysteryVaultSecretHistory.record({
            id: usingAnime ? `anime:mal:${result.malId}` : `tmdb:${payload.mediaType}:${payload.id}`,
            tmdbId: usingAnime ? (mergedMeta.tmdbId || '') : String(payload.id),
            malId: usingAnime ? String(result.malId) : '',
            mediaType: payload.mediaType,
            title: cleanTitle,
            year: mergedMeta.year || '',
            isAnime: usingAnime,
            genreIds: Array.isArray(mergedMeta.genreIds)
              ? mergedMeta.genreIds
              : (Array.isArray(mergedMeta.genres) ? mergedMeta.genres.map(g => (g && typeof g === 'object' ? g.id : null)).filter(Boolean) : []),
            genres: Array.isArray(mergedMeta.genres)
              ? mergedMeta.genres.map(g => (g && typeof g === 'object' ? g.name : g)).filter(Boolean)
              : [],
            poster: mergedMeta.posterUrl || mergedMeta.poster || '',
            backdropUrl: mergedMeta.backdropUrl || ''
          });
        }
      } catch (error) {
        externalStatus.textContent = error.message || 'Could not open external player.';
        setStatus(error.message || 'Could not open external player.', 'error');
      }
    }

    function applyExternalSandbox() {
      if (sandboxEnabled) externalFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
      else externalFrame.removeAttribute('sandbox');
    }
    sandboxToggle?.addEventListener('change', async () => {
      sandboxEnabled = sandboxToggle.checked;
      localStorage.setItem(SANDBOX_KEY, String(sandboxEnabled));
      if (activeExternalPayload && currentPlaybackMode === 'external') await playExternalPlayer(activeExternalPayload, activeExternalTitle, activeExternalServerId || externalServerSelect.value || '');
    });
    externalFrame.addEventListener('load', () => {
      if (currentPlaybackMode === 'external' && playerModal.classList.contains('open')) {
        externalPlayerControls.classList.remove('hidden');
        externalServerControl.classList.toggle('hidden', externalServerSelect.options.length < 2);
      }
    });
    externalServerSelect.addEventListener('change', async () => {
      if (!activeExternalPayload || !externalServerSelect.value) return;
      const nextServer = externalServerSelect.value;
      if (activeAnimeQueries && activeAnimeQueries[nextServer]) {
        activeAnimeServerId = nextServer;
        externalFrame.src = activeAnimeQueries[nextServer];
        const label = externalServerSelect.options[externalServerSelect.selectedIndex]?.text || nextServer;
        externalServerStatus.textContent = `Using ${label}.`;
        return;
      }
      externalServerStatus.textContent = 'Switching server…';
      await playExternalPlayer(activeExternalPayload, activeExternalTitle, nextServer);
      externalServerStatus.textContent = `Using ${externalServerSelect.options[externalServerSelect.selectedIndex]?.text || 'selected server'}.`;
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
      if (!Number.isInteger(season) || season < 0 || season > 999 ||
          !Number.isInteger(episode) || episode < 1 || episode > 9999) {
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
        void searchTorrents();
      });
    });
    document.querySelectorAll('[data-source-filter]').forEach(button => {
      button.addEventListener('click', () => {
        const value = button.dataset.sourceFilter;
        if (value === 'apibay') {
          resultSourceFilter.value = 'apibay';
        } else {
          resultSourceFilter.value = value;
        }
        document.querySelectorAll('[data-source-filter]').forEach(item => item.classList.toggle('active', item === button));
        applyResultFilters();
      });
    });
    document.getElementById('search-form').addEventListener('submit', event => {
      event.preventDefault();
      searchTorrents();
    });
    loadMoreButton.addEventListener('click', () => renderMoreResults(false));
    pageSizeSelect.addEventListener('change', () => renderMoreResults(true));
    resultSourceFilter.addEventListener('change', () => {
      document.querySelectorAll('[data-source-filter]').forEach(item => item.classList.toggle('active', item.dataset.sourceFilter === resultSourceFilter.value));
      applyResultFilters();
    });
    qualityFilter.addEventListener('change', applyResultFilters);
    mediaTypeFilter?.addEventListener('change', applyResultFilters);
    genreFilter?.addEventListener('change', applyResultFilters);
    timeRangeFilter?.addEventListener('change', applyResultFilters);
    document.getElementById('file-close').addEventListener('click', () => hideModal(fileModal));
    document.getElementById('file-cancel').addEventListener('click', () => hideModal(fileModal));
    document.getElementById('episode-picker-close').addEventListener('click', () => hideModal(episodePickerModal));
    episodePickerModal.addEventListener('click', event => { if (event.target === episodePickerModal) hideModal(episodePickerModal); });
    document.getElementById('player-close').addEventListener('click', closePlayer);
    fileListContainer.addEventListener('click', event => {
      const button = event.target.closest('[data-file-index]');
      if (!button) return;
      const index = Number(button.dataset.fileIndex);
      const file = (fileListContainer._files || []).find(item => Number(item.index) === index);
      if (file) playFile(fileListContainer._source, index, file.name, activeTorrentMeta);
    });
    async function loadTmdbSeasonEpisodes(card, item, seasonNumber, episodesContainer) {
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
              mediaType: 'tv', id: item.tmdbId, idType: 'tmdb',
              season: seasonNumber, episode: episode.episodeNumber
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

      // Direct episode jump form (especially useful for long-running/ongoing anime like One Piece)
      const jumpForm = document.createElement('form');
      jumpForm.className = 'settings-row-form';
      const jumpLabel = document.createElement('label');
      jumpLabel.className = 'season-label';
      jumpLabel.style.flex = '1 1 180px';
      jumpLabel.textContent = item.episodes ? `Jump to episode (1–${item.episodes})` : 'Jump to any episode (ongoing series)';
      const jumpInput = document.createElement('input');
      jumpInput.type = 'number';
      jumpInput.className = 'select-control';
      const lastAnimeWatched = getLastWatchedForShow(item);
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
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'episode-choice';
        const number = document.createElement('span');
        number.className = 'episode-number';
        number.textContent = `E${String(ep).padStart(2, '0')}`;
        const copy = document.createElement('span');
        copy.className = 'episode-copy';
        const name = document.createElement('strong');
        name.className = 'episode-name';
        name.textContent = `Episode ${ep}`;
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

    async function expandTmdbShow(card, item) {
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
        const loadSelected = () => loadTmdbSeasonEpisodes(card, item, select.value, episodes);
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
      const items = type === 'catalog' ? catalogGrid._items : type === 'tmdb' ? tmdbResults : type === 'anime' ? animeResults : searchResults;
      const item = items?.[index];
      if (!item) return;
      const saved = toggleWatchlist(makeWatchlistItem(item, type));
      button.classList.toggle('active', saved);
      button.textContent = saved ? '★' : '☆';
      button.setAttribute('aria-label', saved ? 'Remove from watchlist' : 'Add to watchlist');
      button.title = saved ? 'Remove from watchlist' : 'Add to watchlist';
      setStatus(saved ? 'Added to watchlist.' : 'Removed from watchlist.', 'success');
    });
    
    // Prime Video-style Details Page + Hybrid Recommendations
    const detailsModal = document.getElementById('details-modal');
    const detailsScroll = document.getElementById('details-scroll');
    const detailsBackBtn = document.getElementById('details-back');
    const detailsCloseBtn = document.getElementById('details-close');
    const detailsBackdrop = document.getElementById('details-backdrop');
    const detailsPoster = document.getElementById('details-poster');
    const detailsMetaEl = document.getElementById('details-meta');
    const detailsTitleEl = document.getElementById('details-title');
    const detailsTaglineEl = document.getElementById('details-tagline');
    const detailsGenresEl = document.getElementById('details-genres');
    const detailsOverviewEl = document.getElementById('details-overview');
    const detailsPlayBtn = document.getElementById('details-play-btn');
    const detailsWatchlistBtn = document.getElementById('details-watchlist-btn');
    const detailsEpisodesSection = document.getElementById('details-episodes-section');
    const detailsSeasonWrap = document.getElementById('details-season-wrap');
    const detailsSeasonSelect = document.getElementById('details-season-select');
    const detailsEpisodeSelect = document.getElementById('details-episode-select');
    const detailsEpisodePlayBtn = document.getElementById('details-episode-play');
    const detailsEpisodeList = document.getElementById('details-episode-list');
    const detailsRecsSection = document.getElementById('details-recs-section');
    const detailsRecsGrid = document.getElementById('details-recs-grid');

    let detailsActiveItem = null;
    let detailsSeasons = [];
    let detailsBackStack = [];
    let detailsRequestRunId = 0;
    const titleDetailsCache = new Map();
    const seasonEpisodesCache = new Map();
    const titleRecsCache = new Map();

    function closeDetailsPage() {
      detailsBackStack = [];
      document.body.classList.remove('details-open');
      hideModal(detailsModal);
    }

    detailsCloseBtn?.addEventListener('click', closeDetailsPage);
    detailsBackBtn?.addEventListener('click', () => {
      if (!detailsBackStack.length) {
        closeDetailsPage();
        return;
      }
      const prev = detailsBackStack.pop();
      void openTitleDetails(prev, { pushHistory: false });
    });

    function syncDetailsWatchlistButton(item) {
      if (!detailsWatchlistBtn || !item) return;
      const wlType = item.isAnime && item.malId && !item.tmdbId ? 'anime' : 'tmdb';
      const active = isWatchlisted(makeWatchlistItem(item, wlType).id);
      detailsWatchlistBtn.textContent = active ? '★ In Watchlist' : '☆ Watchlist';
      detailsWatchlistBtn.classList.toggle('active', active);
    }

    detailsWatchlistBtn?.addEventListener('click', () => {
      if (!detailsActiveItem) return;
      const wlType = detailsActiveItem.isAnime && detailsActiveItem.malId && !detailsActiveItem.tmdbId ? 'anime' : 'tmdb';
      toggleWatchlist(makeWatchlistItem(detailsActiveItem, wlType));
      syncDetailsWatchlistButton(detailsActiveItem);
    });

    function populateDetailsEpisodeSelect(episodes, selectedEp) {
      if (!detailsEpisodeSelect) return;
      detailsEpisodeSelect.replaceChildren();
      const frag = document.createDocumentFragment();
      episodes.forEach(ep => {
        const opt = document.createElement('option');
        opt.value = String(ep.episodeNumber);
        opt.textContent = ep.name ? `E${String(ep.episodeNumber).padStart(2, '0')} · ${ep.name}` : `Episode ${ep.episodeNumber}`;
        frag.append(opt);
      });
      detailsEpisodeSelect.append(frag);
      const target = episodes.some(e => Number(e.episodeNumber) === Number(selectedEp))
        ? String(selectedEp)
        : (episodes[0] ? String(episodes[0].episodeNumber) : '1');
      detailsEpisodeSelect.value = target;
    }

    async function loadDetailsTmdbEpisodes(item, seasonNumber, runId) {
      if (!detailsEpisodeList) return;
      detailsEpisodeList.innerHTML = '<div class="empty">Loading released episodes…</div>';
      try {
        const epCacheKey = `${item.tmdbId}:${seasonNumber}`;
        let episodes = seasonEpisodesCache.get(epCacheKey);
        if (!episodes) {
          const response = await fetch(`/api/tv/${encodeURIComponent(item.tmdbId)}/seasons/${encodeURIComponent(seasonNumber)}/episodes`);
          const data = await response.json();
          if (runId !== detailsRequestRunId) return;
          if (!response.ok) throw new Error(data.error || 'Could not load episodes.');
          episodes = Array.isArray(data.episodes) ? data.episodes : [];
          seasonEpisodesCache.set(epCacheKey, episodes);
        }
        if (!episodes.length) {
          detailsEpisodeList.innerHTML = '<div class="empty">No released episodes yet for this season.</div>';
          populateDetailsEpisodeSelect([], 1);
          return;
        }
        const lastWatched = getLastWatchedForShow(item);
        const preferredEp = lastWatched && Number(lastWatched.season) === Number(seasonNumber)
          ? Number(lastWatched.episode || 1)
          : episodes[0].episodeNumber;
        populateDetailsEpisodeSelect(episodes, preferredEp);

        detailsEpisodeList.replaceChildren();
        const frag = document.createDocumentFragment();
        episodes.forEach(ep => {
          const isLast = Boolean(
            lastWatched &&
            Number(lastWatched.season) === Number(seasonNumber) &&
            Number(lastWatched.episode) === Number(ep.episodeNumber)
          );
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'details-ep-card' + (isLast ? ' is-last-watched' : '');

          const still = document.createElement('img');
          still.className = 'details-ep-still';
          still.src = ep.stillUrl || item.backdropUrl || item.posterUrl || POSTER_FALLBACK;
          still.alt = '';
          still.loading = 'lazy';
          still.decoding = 'async';
          still.onerror = () => { still.onerror = null; still.src = item.backdropUrl || POSTER_FALLBACK; };

          const copy = document.createElement('div');
          copy.className = 'details-ep-copy';

          const title = document.createElement('div');
          title.className = 'details-ep-title';
          title.textContent = `E${String(ep.episodeNumber).padStart(2, '0')} · ${ep.name || 'Untitled episode'}`;
          if (isLast) {
            const badge = document.createElement('span');
            badge.className = 'episode-last-badge';
            badge.textContent = 'Last watched';
            title.append(badge);
          }

          const meta = document.createElement('div');
          meta.className = 'details-ep-meta';
          meta.textContent = [ep.airDate, ep.runtime ? `${ep.runtime} min` : ''].filter(Boolean).join(' · ');

          const overview = document.createElement('div');
          overview.className = 'details-ep-overview';
          overview.textContent = ep.overview || 'Click to play this episode.';

          copy.append(title, meta, overview);
          card.append(still, copy);
          card.addEventListener('click', () => {
            void playExternalPlayer(
              {
                mediaType: 'tv',
                id: item.tmdbId,
                idType: 'tmdb',
                season: Number(seasonNumber),
                episode: Number(ep.episodeNumber),
                isAnime: Boolean(item.isAnime),
                title: item.title,
                year: item.year
              },
              `${item.title} · S${seasonNumber}E${ep.episodeNumber}`,
              '',
              item
            );
          });
          frag.append(card);
        });
        detailsEpisodeList.append(frag);
      } catch (err) {
        if (runId !== detailsRequestRunId) return;
        detailsEpisodeList.innerHTML = `<div class="empty">${escapeHtml(err.message || 'Could not load episodes.')}</div>`;
      }
    }

    detailsSeasonSelect?.addEventListener('change', () => {
      if (!detailsActiveItem || detailsActiveItem.isAnime && !detailsActiveItem.tmdbId) return;
      const sn = Number(detailsSeasonSelect.value);
      if (Number.isInteger(sn)) {
        void loadDetailsTmdbEpisodes(detailsActiveItem, sn, detailsRequestRunId);
      }
    });

    detailsEpisodePlayBtn?.addEventListener('click', () => {
      if (!detailsActiveItem) return;
      const ep = Number(detailsEpisodeSelect?.value || 1);
      if (detailsActiveItem.isAnime && detailsActiveItem.malId && !detailsActiveItem.tmdbId) {
        void playExternalPlayer(
          {
            mediaType: 'tv',
            id: detailsActiveItem.malId,
            malId: detailsActiveItem.malId,
            idType: 'mal',
            isAnime: true,
            season: 1,
            episode: ep,
            title: detailsActiveItem.title,
            year: detailsActiveItem.year
          },
          `${detailsActiveItem.title} · Ep ${ep}`,
          activeAnimeServerId || 'vidlink',
          detailsActiveItem
        );
        return;
      }
      const sn = Number(detailsSeasonSelect?.value || 1);
      void playExternalPlayer(
        {
          mediaType: 'tv',
          id: detailsActiveItem.tmdbId,
          idType: 'tmdb',
          season: sn,
          episode: ep,
          isAnime: Boolean(detailsActiveItem.isAnime),
          title: detailsActiveItem.title,
          year: detailsActiveItem.year
        },
        `${detailsActiveItem.title} · S${sn}E${ep}`,
        '',
        detailsActiveItem
      );
    });

    detailsPlayBtn?.addEventListener('click', () => {
      if (!detailsActiveItem) return;
      const last = getLastWatchedForShow(detailsActiveItem);
      if (detailsActiveItem.mediaType === 'tv') {
        if (detailsActiveItem.isAnime && detailsActiveItem.malId && !detailsActiveItem.tmdbId) {
          const ep = Number(last?.episode || detailsEpisodeSelect?.value || 1);
          void playExternalPlayer(
            {
              mediaType: 'tv',
              id: detailsActiveItem.malId,
              malId: detailsActiveItem.malId,
              idType: 'mal',
              isAnime: true,
              season: 1,
              episode: ep,
              title: detailsActiveItem.title,
              year: detailsActiveItem.year
            },
            `${detailsActiveItem.title} · Ep ${ep}`,
            last?.serverId || activeAnimeServerId || 'vidlink',
            detailsActiveItem
          );
          return;
        }
        const sn = Number(last?.season || detailsSeasonSelect?.value || (detailsSeasons[0]?.seasonNumber ?? 1));
        const ep = Number(last?.episode || detailsEpisodeSelect?.value || 1);
        void playExternalPlayer(
          {
            mediaType: 'tv',
            id: detailsActiveItem.tmdbId,
            idType: 'tmdb',
            season: sn,
            episode: ep,
            isAnime: Boolean(detailsActiveItem.isAnime),
            title: detailsActiveItem.title,
            year: detailsActiveItem.year
          },
          `${detailsActiveItem.title} · S${sn}E${ep}`,
          last?.serverId || '',
          detailsActiveItem
        );
        return;
      }
      // Movie
      if (detailsActiveItem.isAnime && detailsActiveItem.malId && !detailsActiveItem.tmdbId) {
        void playExternalPlayer(
          {
            mediaType: 'movie',
            id: detailsActiveItem.malId,
            malId: detailsActiveItem.malId,
            idType: 'mal',
            isAnime: true,
            title: detailsActiveItem.title,
            year: detailsActiveItem.year
          },
          detailsActiveItem.title,
          last?.serverId || activeAnimeServerId || 'vidlink',
          detailsActiveItem
        );
        return;
      }
      void playExternalPlayer(
        {
          mediaType: 'movie',
          id: detailsActiveItem.tmdbId,
          idType: 'tmdb',
          isAnime: Boolean(detailsActiveItem.isAnime),
          title: detailsActiveItem.title,
          year: detailsActiveItem.year
        },
        detailsActiveItem.title,
        last?.serverId || '',
        detailsActiveItem
      );
    });

    async function loadDetailsRecommendations(item, runId) {
      if (!detailsRecsSection || !detailsRecsGrid) return;
      detailsRecsGrid.replaceChildren();
      detailsRecsSection.classList.add('hidden');
      try {
        const history = window.MysteryVaultSecretHistory ? window.MysteryVaultSecretHistory.getAll() : [];
        const recCacheKey = `${item.mediaType || 'movie'}:${item.tmdbId || item.malId || item.title}:${history[0]?.id || ''}:${history.length}`;
        let recs = titleRecsCache.get(recCacheKey);
        if (!recs) {
          const response = await fetch('/api/recommendations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              current: {
                tmdbId: item.tmdbId || '',
                malId: item.malId || '',
                mediaType: item.mediaType === 'tv' ? 'tv' : 'movie',
                title: item.title || '',
                genreIds: Array.isArray(item.genreIds) ? item.genreIds : [],
                isAnime: Boolean(item.isAnime)
              },
              history
            })
          });
          const data = await response.json();
          if (runId !== detailsRequestRunId) return;
          recs = Array.isArray(data.results) ? data.results : [];
          if (recs.length) titleRecsCache.set(recCacheKey, recs);
        }
        if (!recs.length) return;
        const frag = document.createDocumentFragment();
        recs.forEach(rec => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'details-rec-card';
          const img = document.createElement('img');
          img.className = 'details-rec-poster';
          img.src = rec.posterUrl || rec.backdropUrl || POSTER_FALLBACK;
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.onerror = () => { img.onerror = null; img.src = POSTER_FALLBACK; };
          const info = document.createElement('div');
          info.className = 'details-rec-info';
          const t = document.createElement('div');
          t.className = 'details-rec-title';
          t.textContent = rec.title || 'Untitled';
          const m = document.createElement('div');
          m.className = 'details-rec-meta';
          m.textContent = [rec.year, rec.mediaType === 'tv' ? 'TV' : 'Movie', rec.rating ? `★ ${rec.rating}` : ''].filter(Boolean).join(' · ');
          info.append(t, m);
          if (rec.reason) {
            const r = document.createElement('span');
            r.className = 'details-rec-reason';
            r.textContent = rec.reason;
            info.append(r);
          }
          btn.append(img, info);
          btn.addEventListener('click', () => {
            void openTitleDetails(rec, { pushHistory: true });
          });
          frag.append(btn);
        });
        detailsRecsGrid.append(frag);
        detailsRecsSection.classList.remove('hidden');
      } catch (_) {}
    }

    function renderDetailsHeroMeta(item) {
      if (!detailsMetaEl || !detailsGenresEl) return;
      detailsMetaEl.replaceChildren();
      const pills = [];
      if (item.year) pills.push({ text: item.year });
      if (item.rating && Number(item.rating) > 0) pills.push({ text: `★ ${item.rating}`, cls: 'is-rating' });
      pills.push({ text: item.isAnime ? 'Anime' : (item.mediaType === 'tv' ? 'TV Series' : 'Movie') });
      if (item.runtime) pills.push({ text: `${item.runtime} min` });
      if (item.mediaType === 'tv' && item.numberOfSeasons) {
        pills.push({ text: `${item.numberOfSeasons} Season${item.numberOfSeasons === 1 ? '' : 's'}` });
      }
      if (item.status) pills.push({ text: item.status });
      pills.forEach(p => {
        const span = document.createElement('span');
        span.className = 'details-meta-pill' + (p.cls ? ' ' + p.cls : '');
        span.textContent = p.text;
        detailsMetaEl.append(span);
      });

      detailsGenresEl.replaceChildren();
      const genreNames = Array.isArray(item.genres)
        ? item.genres.map(g => (g && typeof g === 'object' ? g.name : g)).filter(Boolean)
        : [];
      genreNames.forEach(name => {
        const chip = document.createElement('span');
        chip.className = 'details-genre-chip';
        chip.textContent = name;
        detailsGenresEl.append(chip);
      });

      const last = getLastWatchedForShow(item);
      if (detailsPlayBtn) {
        if (item.mediaType === 'tv' && last?.episode != null) {
          detailsPlayBtn.textContent = item.isAnime && !item.tmdbId
            ? `▶ Resume Ep ${last.episode}`
            : `▶ Resume S${last.season ?? 1} E${last.episode}`;
        } else {
          detailsPlayBtn.textContent = '▶ Play Now';
        }
      }
    }

    async function openTitleDetails(rawItem, { pushHistory = true } = {}) {
      if (!rawItem || !detailsModal) return;
      if (pushHistory && detailsModal.classList.contains('open') && detailsActiveItem) {
        detailsBackStack.push(detailsActiveItem);
      } else if (pushHistory) {
        detailsBackStack = [];
      }

      const runId = ++detailsRequestRunId;
      const baseItem = {
        ...rawItem,
        title: cleanBaseTitle(rawItem.title) || 'Untitled',
        mediaType: rawItem.mediaType === 'tv' ? 'tv' : 'movie'
      };
      detailsActiveItem = baseItem;
      detailsSeasons = [];

      // Immediate paint with card metadata before TMDB details finish.
      detailsTitleEl.textContent = baseItem.title;
      detailsTaglineEl.classList.add('hidden');
      detailsTaglineEl.textContent = '';
      detailsOverviewEl.textContent = baseItem.overview || 'Loading details…';
      detailsPoster.decoding = 'async';
      detailsPoster.src = baseItem.posterUrl || baseItem.poster || POSTER_FALLBACK;
      detailsPoster.onerror = () => { detailsPoster.onerror = null; detailsPoster.src = POSTER_FALLBACK; };
      const bg = baseItem.backdropUrl || baseItem.posterUrl || baseItem.poster || '';
      if (bg) {
        detailsBackdrop.src = bg;
        detailsBackdrop.classList.remove('hidden');
      } else {
        detailsBackdrop.removeAttribute('src');
        detailsBackdrop.classList.add('hidden');
      }
      renderDetailsHeroMeta(baseItem);
      syncDetailsWatchlistButton(baseItem);
      detailsEpisodesSection.classList.add('hidden');
      detailsEpisodeList.replaceChildren();
      detailsRecsSection.classList.add('hidden');
      detailsRecsGrid.replaceChildren();
      document.body.classList.add('details-open');
      showModal(detailsModal);
      if (detailsScroll) detailsScroll.scrollTop = 0;

      // Anime (MAL-only) path
      if (baseItem.isAnime && baseItem.malId && !baseItem.tmdbId) {
        if (baseItem.mediaType === 'tv') {
          detailsEpisodesSection.classList.remove('hidden');
          detailsSeasonWrap.classList.add('hidden');
          const total = Number(baseItem.episodes) > 0 ? Number(baseItem.episodes) : 24;
          const epObjs = Array.from({ length: total }, (_, i) => ({ episodeNumber: i + 1, name: '' }));
          const last = getLastWatchedForShow(baseItem);
          populateDetailsEpisodeSelect(epObjs, last?.episode || 1);
          const listFrag = document.createDocumentFragment();
          const renderLimit = Math.min(total, 200);
          for (let ep = 1; ep <= renderLimit; ep += 1) {
            const isLast = Boolean(last && Number(last.episode) === ep);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'details-ep-card' + (isLast ? ' is-last-watched' : '');
            const copy = document.createElement('div');
            copy.className = 'details-ep-copy';
            const title = document.createElement('div');
            title.className = 'details-ep-title';
            title.textContent = `Episode ${ep}`;
            if (isLast) {
              const badge = document.createElement('span');
              badge.className = 'episode-last-badge';
              badge.textContent = 'Last watched';
              title.append(badge);
            }
            const meta = document.createElement('div');
            meta.className = 'details-ep-meta';
            meta.textContent = `MAL #${baseItem.malId}`;
            copy.append(title, meta);
            btn.append(copy);
            btn.addEventListener('click', () => {
              void playExternalPlayer(
                { mediaType: 'tv', id: baseItem.malId, malId: baseItem.malId, idType: 'mal', isAnime: true, season: 1, episode: ep, title: baseItem.title, year: baseItem.year },
                `${baseItem.title} · Ep ${ep}`,
                activeAnimeServerId || 'vidlink',
                baseItem
              );
            });
            listFrag.append(btn);
          }
          detailsEpisodeList.append(listFrag);
        }
        void loadDetailsRecommendations(baseItem, runId);
        return;
      }

      // TMDB Movie / TV path
      if (!baseItem.tmdbId) return;
      try {
        const detailsKey = `${baseItem.mediaType}:${baseItem.tmdbId}`;
        let full = titleDetailsCache.get(detailsKey);
        if (!full) {
          const resp = await fetch(`/api/title-details/${encodeURIComponent(baseItem.mediaType)}/${encodeURIComponent(baseItem.tmdbId)}`);
          if (resp.ok) {
            full = await resp.json();
            titleDetailsCache.set(detailsKey, full);
          }
        }
        if (full) {
          if (runId !== detailsRequestRunId) return;
          detailsActiveItem = { ...baseItem, ...full };
          detailsTitleEl.textContent = detailsActiveItem.title || baseItem.title;
          if (detailsActiveItem.tagline) {
            detailsTaglineEl.textContent = detailsActiveItem.tagline;
            detailsTaglineEl.classList.remove('hidden');
          }
          detailsOverviewEl.textContent = detailsActiveItem.overview || 'No description available.';
          if (detailsActiveItem.posterUrl) detailsPoster.src = detailsActiveItem.posterUrl;
          if (detailsActiveItem.backdropUrl) {
            detailsBackdrop.src = detailsActiveItem.backdropUrl;
            detailsBackdrop.classList.remove('hidden');
          }
          renderDetailsHeroMeta(detailsActiveItem);
          syncDetailsWatchlistButton(detailsActiveItem);

          if (detailsActiveItem.mediaType === 'tv') {
            detailsSeasons = Array.isArray(detailsActiveItem.seasons) ? detailsActiveItem.seasons : [];
            if (detailsSeasons.length) {
              tvSeasonsCache.set(String(detailsActiveItem.tmdbId), detailsSeasons);
              detailsEpisodesSection.classList.remove('hidden');
              detailsSeasonWrap.classList.remove('hidden');
              detailsSeasonSelect.replaceChildren();
              detailsSeasons.forEach(s => {
                const opt = document.createElement('option');
                opt.value = String(s.seasonNumber);
                opt.textContent = `${s.name || `Season ${s.seasonNumber}`} (${s.episodeCount} eps)`;
                detailsSeasonSelect.append(opt);
              });
              const last = getLastWatchedForShow(detailsActiveItem);
              const matchedSeason = last?.season != null && detailsSeasons.some(s => Number(s.seasonNumber) === Number(last.season))
                ? Number(last.season)
                : detailsSeasons[0].seasonNumber;
              detailsSeasonSelect.value = String(matchedSeason);
              void loadDetailsTmdbEpisodes(detailsActiveItem, matchedSeason, runId);
            } else {
              detailsEpisodesSection.classList.remove('hidden');
              detailsSeasonWrap.classList.add('hidden');
              detailsEpisodeList.innerHTML = '<div class="empty">No released seasons are available yet.</div>';
            }
          }
        }
      } catch (_) {}

      if (runId !== detailsRequestRunId) return;
      setTimeout(() => { if (runId === detailsRequestRunId) void loadDetailsRecommendations(detailsActiveItem, runId); }, 60);
    }

    function handleCardActivation(event) {
      // A watchlist star is an independent control inside a clickable result card.
      // Do not let its click also launch the movie/series/torrent.
      if (event.target.closest('.watchlist-toggle')) return;
      if (event.target.closest('.tmdb-series-details')) return;
      const card = event.target.closest('[data-card-type]');
      if (!card) return;
      const index = Number(card.dataset.index);
      const type = card.dataset.cardType;
      if (type === 'anime') {
        const item = animeResults[index];
        if (!item) return;
        void openTitleDetails(item);
        return;
      }
      if (type === 'tmdb') {
        const item = tmdbResults[index];
        if (!item) return;
        void openTitleDetails(item);
        return;
      }
      const items = type === 'catalog' ? catalogGrid._items : searchResults;
      const item = items && items[index];
      if (item) handleTorrentSelection(type === 'catalog' ? item.magnet : item.source, item.title, item);
    }
    document.addEventListener('click', handleCardActivation);
    document.addEventListener('keydown', event => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.card')) {
        event.preventDefault();
        event.target.click();
      }
      if (event.key === 'Escape') {
        if (playerModal.classList.contains('open')) closePlayer();
        else if (episodePickerModal.classList.contains('open')) hideModal(episodePickerModal);
        else if (fileModal.classList.contains('open')) hideModal(fileModal);
        else if (detailsModal?.classList.contains('open')) closeDetailsPage();
      }
    });
    [fileModal, playerModal].forEach(modal => modal.addEventListener('click', event => {
      if (event.target === modal) {
        if (modal === playerModal) closePlayer();
        else hideModal(modal);
      }
    }));

    window.MysteryVault = window.MysteryVault || {};
    window.MysteryVault.isWatchlisted = isWatchlisted;
    window.MysteryVault.toggleWatchlistItem = (item, type) => {
      const saved = toggleWatchlist(makeWatchlistItem(item, type));
      setStatus(saved ? 'Added to watchlist.' : 'Removed from watchlist.', 'success');
      return saved;
    };
    window.MysteryVault.openItem = item => {
      if (!item?.mediaType || (!item?.tmdbId && !item?.malId)) return;
      void openTitleDetails(item);
    };

    const continueSection = document.getElementById('continue-watching-section');
    const homeContinueGrid = document.getElementById('home-continue-grid');

    function resumeContinueItem(entry) {
      if (!entry) return;
      if (entry.mode === 'torrent' && entry.source) {
        if (entry.fileIndex != null) {
          playFile(entry.source, entry.fileIndex, entry.fileName || entry.title, entry, entry.currentTime || 0);
        } else {
          void handleTorrentSelection(entry.source, entry.title, entry);
        }
        return;
      }
      const baseTitle = cleanBaseTitle(entry.title) || 'Untitled';
      if (entry.isAnime && entry.malId) {
        const ep = entry.episode ?? 1;
        const payload = {
          mediaType: entry.mediaType === 'movie' ? 'movie' : 'tv',
          id: entry.tmdbId || entry.malId,
          idType: entry.tmdbId ? 'tmdb' : 'mal',
          malId: entry.malId,
          isAnime: true,
          subOrDub: entry.subOrDub || activeAnimeTrack || 'sub',
          season: 1,
          episode: ep
        };
        const label = payload.mediaType === 'tv' ? `${baseTitle} · Ep ${ep}` : baseTitle;
        void playExternalPlayer(payload, label, entry.serverId || activeAnimeServerId, { ...entry, title: baseTitle });
        return;
      }
      if (entry.tmdbId && entry.mediaType) {
        const s = entry.season ?? 1;
        const e = entry.episode ?? 1;
        const payload = entry.mediaType === 'tv'
          ? { mediaType: 'tv', id: entry.tmdbId, idType: 'tmdb', season: s, episode: e }
          : { mediaType: 'movie', id: entry.tmdbId, idType: 'tmdb' };
        const title = entry.mediaType === 'tv' ? `${baseTitle} · S${s}E${e}` : baseTitle;
        void playExternalPlayer(payload, title, entry.serverId || '', { ...entry, title: baseTitle });
      }
    }

    function openContinueOptions(entry) {
      if (!entry) return;
      const baseTitle = cleanBaseTitle(entry.title) || 'Untitled';
      if (entry.isAnime && entry.malId) {
        void openTitleDetails({
          malId: entry.malId,
          tmdbId: entry.tmdbId || '',
          title: baseTitle,
          year: entry.year || '',
          posterUrl: entry.poster || '',
          backdropUrl: entry.backdropUrl || '',
          episodes: entry.episodes || null,
          mediaType: entry.mediaType === 'tv' ? 'tv' : 'movie',
          isAnime: true
        });
        return;
      }
      if (entry.tmdbId && entry.mediaType) {
        void openTitleDetails({
          tmdbId: entry.tmdbId,
          title: baseTitle,
          year: entry.year || '',
          posterUrl: entry.poster || '',
          backdropUrl: entry.backdropUrl || '',
          mediaType: entry.mediaType === 'tv' ? 'tv' : 'movie'
        });
        return;
      }
      // For movies or torrents, search the title so the user can pick between servers/movies/torrents.
      if (baseTitle) {
        searchInput.value = baseTitle;
        void searchTorrents();
        searchSection?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    function renderHomeContinueWatching() {
      if (!continueSection || !homeContinueGrid || !window.MysteryVaultContinue) return;
      const items = window.MysteryVaultContinue.getAll().slice(0, 6);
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
        if (initialArt === POSTER_FALLBACK && (item.tmdbId || item.imdbId)) {
          img.dataset.hydrateTmdbId = item.tmdbId || '';
          img.dataset.hydrateMediaType = item.mediaType || '';
          img.dataset.hydrateImdbId = item.imdbId || '';
          img.dataset.hydrateKind = 'backdrop';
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
        } else if (item.mode === 'torrent') {
          badge.textContent = item.duration > 0 ? `${Math.round((item.currentTime / item.duration) * 100)}%` : 'Stream';
        } else {
          badge.textContent = item.provider || 'Movie';
        }
        thumbWrap.append(img, badge);

        if (item.mode === 'torrent' && item.duration > 0 && item.currentTime > 0) {
          const pct = Math.max(2, Math.min(100, Math.round((item.currentTime / item.duration) * 100)));
          const bar = document.createElement('div');
          bar.className = 'continue-progress';
          bar.innerHTML = `<span style="width:${pct}%"></span>`;
          thumbWrap.append(bar);
        }

        const info = document.createElement('div');
        info.className = 'continue-info';
        const titleEl = document.createElement('div');
        titleEl.className = 'continue-title';
        titleEl.textContent = baseTitle;
        const metaEl = document.createElement('div');
        metaEl.className = 'continue-meta';
        const epLabel = isShow
          ? (item.isAnime && item.episode != null ? `Last: Ep ${item.episode}` : (item.season != null && item.episode != null ? `Last: S${item.season} E${item.episode}` : 'TV Series'))
          : (item.mediaType === 'movie' ? 'Movie' : item.provider);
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
      if (window.mysteryVault?.getWatchlist) {
        try {
          const storedWatchlist = await window.mysteryVault.getWatchlist();
          const items = Array.isArray(storedWatchlist)
            ? storedWatchlist
            : getWatchlist(); // Migrate any existing browser-local entries on first desktop launch.
          setWatchlistCache(items);
          localStorage.setItem(WATCHLIST_KEY, JSON.stringify(items));
          if (!Array.isArray(storedWatchlist) && items.length) saveWatchlist(items);
        } catch (error) {
          console.warn('Could not load persistent watchlist:', error);
        }
      }
      await window.MysteryVaultContinue?.sync();
      await window.MysteryVaultSecretHistory?.sync();
      renderHomeContinueWatching();
      loadCatalog();
      const params = new URLSearchParams(location.search);
      const initialQuery = params.get('q');
      const resumeId = params.get('resume');
      const pickId = params.get('pick');
      if (initialQuery) { searchInput.value = initialQuery; void searchTorrents(); }
      else if (pickId && window.MysteryVaultContinue) {
        const target = window.MysteryVaultContinue.getAll().find(item => item.id === pickId);
        if (target) openContinueOptions(target);
      } else if (resumeId && window.MysteryVaultContinue) {
        const target = window.MysteryVaultContinue.getAll().find(item => item.id === resumeId);
        if (target) resumeContinueItem(target);
      }
    }
    void initializeApp();
