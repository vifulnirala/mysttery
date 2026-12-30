'use strict';

(() => {
  const FALLBACK_POSTER = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#2b2b2b"/><text x="200" y="305" fill="#60cdff" font-size="48" text-anchor="middle">✦</text></svg>'
  );

  // Featured Spotlight Carousel (curated Scooby Vault + top trending TMDB titles)
  const spotlightBanner = document.getElementById('featured-spotlight');
  const spotlightBackdrop = document.getElementById('spotlight-backdrop');
  const spotlightBadgeText = document.getElementById('spotlight-badge-text');
  const spotlightLead = document.getElementById('spotlight-title-lead');
  const spotlightAccent = document.getElementById('spotlight-title-accent');
  const spotlightDesc = document.getElementById('spotlight-desc');
  const spotlightCta = document.getElementById('spotlight-cta');
  const spotlightCtaLabel = document.getElementById('spotlight-cta-label');
  const spotlightDots = document.getElementById('spotlight-dots');
  const spotlightPrev = document.getElementById('spotlight-prev');
  const spotlightNext = document.getElementById('spotlight-next');

  const spotlightSlides = [
    {
      badge: 'SCOOBY VAULT',
      lead: 'The New',
      accent: 'Scooby-Doo Movies',
      desc: 'Discover curated Scooby-Doo mysteries, monsters, and midnight stories handpicked for the vault.',
      cta: 'Explore Now',
      tmdbId: '1068',
      mediaType: 'tv',
      title: 'The New Scooby-Doo Movies',
      backdropUrl: '',
      action: 'search',
      query: 'Scooby-Doo'
    },
    {
      badge: 'SCOOBY VAULT',
      lead: 'Scooby-Doo,',
      accent: 'Where Are You!',
      desc: 'Follow Mystery Inc. through classic haunted castles, ghostly amusement parks, and unmasked villains.',
      cta: 'Explore Now',
      tmdbId: '926',
      mediaType: 'tv',
      title: 'Scooby-Doo, Where Are You!',
      backdropUrl: '',
      action: 'open'
    },
    {
      badge: 'VAULT CLASSIC',
      lead: 'Scooby-Doo on',
      accent: 'Zombie Island',
      desc: 'The gang reunites on Moonscar Island in Louisiana where the monsters are more real than ever.',
      cta: 'Play Now',
      tmdbId: '16471',
      mediaType: 'movie',
      title: 'Scooby-Doo on Zombie Island',
      backdropUrl: '',
      action: 'open'
    }
  ];

  let activeSlideIndex = 0;
  let spotlightTimer = null;
  let spotlightPaused = false;

  function splitHeadline(title) {
    const words = String(title || 'Featured Title').trim().split(/\s+/);
    if (words.length <= 2) return { lead: words[0] || '', accent: words.slice(1).join(' ') || words[0] || '' };
    const splitAt = Math.ceil(words.length / 2);
    return { lead: words.slice(0, splitAt).join(' '), accent: words.slice(splitAt).join(' ') };
  }

  function renderSpotlightDots() {
    if (!spotlightDots) return;
    spotlightDots.replaceChildren();
    const frag = document.createDocumentFragment();
    spotlightSlides.forEach((slide, idx) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'spotlight-dot' + (idx === activeSlideIndex ? ' active' : '');
      dot.setAttribute('role', 'tab');
      dot.setAttribute('aria-selected', String(idx === activeSlideIndex));
      dot.setAttribute('aria-label', `Show featured slide ${idx + 1}: ${slide.title}`);
      dot.addEventListener('click', () => showSpotlightSlide(idx));
      frag.append(dot);
    });
    spotlightDots.append(frag);
  }

  function applySpotlightBackdrop(url) {
    if (!spotlightBackdrop) return;
    if (window.MysteryVaultImages?.hasRealImage(url)) {
      spotlightBackdrop.classList.remove('loaded');
      spotlightBackdrop.onload = () => spotlightBackdrop.classList.add('loaded');
      spotlightBackdrop.onerror = () => spotlightBackdrop.classList.remove('loaded');
      spotlightBackdrop.src = url;
    } else {
      spotlightBackdrop.classList.remove('loaded');
      spotlightBackdrop.removeAttribute('src');
    }
  }

  function showSpotlightSlide(index) {
    if (!spotlightBanner || !spotlightSlides.length) return;
    activeSlideIndex = (index + spotlightSlides.length) % spotlightSlides.length;
    const slide = spotlightSlides[activeSlideIndex];
    const spotlightContent = spotlightBanner.querySelector('.spotlight-content');
    if (spotlightContent) {
      spotlightContent.classList.remove('is-switching');
      requestAnimationFrame(() => spotlightContent.classList.add('is-switching'));
    }
    if (spotlightBadgeText) spotlightBadgeText.textContent = slide.badge || 'FEATURED';
    if (spotlightLead) spotlightLead.textContent = slide.lead || '';
    if (spotlightAccent) spotlightAccent.textContent = slide.accent || slide.title || '';
    if (spotlightDesc) spotlightDesc.textContent = slide.desc || '';
    if (spotlightCtaLabel) spotlightCtaLabel.textContent = slide.cta || 'Explore Now';
    renderSpotlightDots();

    if (window.MysteryVaultImages?.hasRealImage(slide.backdropUrl)) {
      applySpotlightBackdrop(slide.backdropUrl);
    } else if (slide.tmdbId && window.MysteryVaultImages?.resolveTmdbArtwork) {
      applySpotlightBackdrop('');
      const targetIndex = activeSlideIndex;
      void window.MysteryVaultImages.resolveTmdbArtwork({
        tmdbId: slide.tmdbId,
        mediaType: slide.mediaType
      }).then(art => {
        const resolved = art?.backdropUrl || art?.posterUrl || '';
        if (resolved) {
          slide.backdropUrl = resolved;
          if (!slide.desc && art?.overview) slide.desc = art.overview;
          if (activeSlideIndex === targetIndex) applySpotlightBackdrop(resolved);
        }
      });
    } else {
      applySpotlightBackdrop('');
    }
  }

  function startSpotlightAutoplay() {
    if (spotlightTimer || !spotlightBanner) return;
    spotlightTimer = setInterval(() => {
      if (spotlightPaused || !document.hasFocus() || document.visibilityState !== 'visible' || document.body.classList.contains('details-open') || document.querySelector('.modal.open')) return;
      showSpotlightSlide(activeSlideIndex + 1);
    }, 7500);
  }

  if (spotlightBanner) {
    spotlightBanner.addEventListener('mouseenter', () => { spotlightPaused = true; });
    spotlightBanner.addEventListener('mouseleave', () => { spotlightPaused = false; });
    spotlightBanner.addEventListener('focusin', () => { spotlightPaused = true; });
    spotlightBanner.addEventListener('focusout', () => { spotlightPaused = false; });
    spotlightPrev?.addEventListener('click', () => showSpotlightSlide(activeSlideIndex - 1));
    spotlightNext?.addEventListener('click', () => showSpotlightSlide(activeSlideIndex + 1));
    spotlightCta?.addEventListener('click', () => {
      const slide = spotlightSlides[activeSlideIndex];
      if (!slide) return;
      if (slide.action === 'search' && slide.query) {
        const input = document.getElementById('search');
        const form = document.getElementById('search-form');
        if (input && form) {
          input.value = slide.query;
          form.requestSubmit();
        }
      } else if (slide.tmdbId && slide.mediaType) {
        window.MysteryVault?.openItem({
          tmdbId: slide.tmdbId,
          mediaType: slide.mediaType,
          title: slide.title,
          posterUrl: slide.posterUrl || '',
          backdropUrl: slide.backdropUrl || '',
          year: slide.year || ''
        });
      }
    });
    showSpotlightSlide(0);
    startSpotlightAutoplay();
  }

  function buildShelfCard(item, itemIndex) {
    const card = document.createElement('article');
    card.className = 'card home-feed-card';
    card.tabIndex = 0;
    card.dataset.shelfIdx = String(itemIndex);
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', 'Open ' + (item.title || 'title'));

    const posterWrap = document.createElement('div');
    posterWrap.className = 'poster-wrap';

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    const hasPoster = window.MysteryVaultImages?.hasRealImage(item.posterUrl);
    img.src = hasPoster ? item.posterUrl : FALLBACK_POSTER;
    if (item.tmdbId) {
      img.dataset.tmdbId = item.tmdbId;
      img.dataset.mediaType = item.mediaType || '';
      if (!hasPoster) img.dataset.needsTmdbImage = '1';
    }

    const pill = document.createElement('span');
    pill.className = 'provider-pill';
    pill.textContent = item.mediaType === 'tv' ? 'TMDB · TV' : 'TMDB · Movie';

    const play = document.createElement('span');
    play.className = 'play-hint';
    play.setAttribute('aria-hidden', 'true');
    play.textContent = '▶';

    const watchlistId = `tmdb:${item.mediaType}:${item.tmdbId}`;
    const isSaved = Boolean(window.MysteryVault?.isWatchlisted?.(watchlistId));
    const watchBtn = document.createElement('button');
    watchBtn.type = 'button';
    watchBtn.className = 'watchlist-toggle' + (isSaved ? ' active' : '');
    watchBtn.dataset.homeWatchlist = '1';
    watchBtn.dataset.watchlistId = watchlistId;
    watchBtn.textContent = isSaved ? '★' : '☆';
    watchBtn.setAttribute('aria-label', isSaved ? 'Remove from watchlist' : 'Add to watchlist');
    watchBtn.title = isSaved ? 'Remove from watchlist' : 'Add to watchlist';

    posterWrap.append(img, pill, play, watchBtn);

    const info = document.createElement('div');
    info.className = 'card-info';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = item.title || 'Untitled';

    const meta = document.createElement('div');
    meta.className = 'meta-row';
    const left = document.createElement('span');
    left.textContent = [item.year, item.mediaType === 'tv' ? 'TV' : 'Movie'].filter(Boolean).join(' · ');
    const right = document.createElement('span');
    right.className = 'meta-tag';
    right.textContent = item.mediaType === 'tv' ? 'Seasons' : 'Play';

    meta.append(left, right);
    info.append(title, meta);
    card.append(posterWrap, info);
    return card;
  }

  function bindShelfDelegation(grid) {
    if (grid.dataset.delegated === '1') return;
    grid.dataset.delegated = '1';
    grid.addEventListener('click', event => {
      const watchBtn = event.target.closest('.watchlist-toggle[data-home-watchlist="1"]');
      const card = event.target.closest('.home-feed-card');
      if (!card) return;
      const item = grid._shelfItems?.[Number(card.dataset.shelfIdx)];
      if (!item) return;
      if (watchBtn) {
        event.stopPropagation();
        if (!window.MysteryVault?.toggleWatchlistItem) return;
        const saved = window.MysteryVault.toggleWatchlistItem(item, 'tmdb');
        const watchlistId = watchBtn.dataset.watchlistId || '';
        document.querySelectorAll(`.watchlist-toggle[data-watchlist-id="${CSS.escape(watchlistId)}"]`).forEach(btn => {
          btn.classList.toggle('active', saved);
          btn.textContent = saved ? '★' : '☆';
          btn.setAttribute('aria-label', saved ? 'Remove from watchlist' : 'Add to watchlist');
          btn.title = saved ? 'Remove from watchlist' : 'Add to watchlist';
        });
        return;
      }
      window.MysteryVault?.openItem(item);
    });
    grid.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const card = event.target.closest('.home-feed-card');
      if (!card) return;
      const item = grid._shelfItems?.[Number(card.dataset.shelfIdx)];
      if (!item) return;
      event.preventDefault();
      window.MysteryVault?.openItem(item);
    });
  }

  function renderShelf(grid, items, emptyText) {
    if (!grid) return;
    bindShelfDelegation(grid);
    grid.replaceChildren();
    if (!Array.isArray(items) || !items.length) {
      grid._shelfItems = [];
      grid.dataset.circular = '0';
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = emptyText;
      grid.append(empty);
      return;
    }

    grid._shelfItems = items;
    const fragment = document.createDocumentFragment();
    items.forEach((item, idx) => fragment.append(buildShelfCard(item, idx)));

    // Clone only enough head cards (up to 10) to span a widescreen viewport cleanly
    // for clock-face looping — cuts duplicated DOM nodes & decoded images by ~60%.
    const enableCircular = items.length >= 6;
    if (enableCircular) {
      const cloneCount = Math.min(items.length, 10);
      for (let i = 0; i < cloneCount; i += 1) {
        const clone = buildShelfCard(items[i], i);
        clone.dataset.loopClone = '1';
        fragment.append(clone);
      }
    }
    grid.dataset.circular = enableCircular ? '1' : '0';
    grid.append(fragment);
    grid.scrollLeft = 0;
    grid._loopSpan = 0;
    if (enableCircular) {
      requestAnimationFrame(() => {
        const firstCard = grid.firstElementChild;
        const firstClone = grid.querySelector('[data-loop-clone="1"]');
        grid._loopSpan = (firstCard && firstClone) ? Math.max(0, firstClone.offsetLeft - firstCard.offsetLeft) : 0;
      });
    }
    window.MysteryVaultImages?.hydrateMissingImages(grid);
  }

  async function loadJson(url, fallback) {
    try {
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Request failed.');
      return Array.isArray(data.results) ? data.results : [];
    } catch (error) {
      console.warn('Home feed unavailable:', url, error);
      return fallback;
    }
  }

  const trendingGrid = document.getElementById('trending-grid');
  const homeRecsSection = document.getElementById('home-recommendations-section');
  const homeRecsGrid = document.getElementById('home-recommendations-grid');
  const feeds = [
    { id: 9648, section: document.getElementById('genre-mystery-section'), grid: document.getElementById('genre-mystery-grid'), name: 'mystery' },
    { id: 28, section: document.getElementById('genre-action-section'), grid: document.getElementById('genre-action-grid'), name: 'action' },
    { id: 878, section: document.getElementById('genre-scifi-section'), grid: document.getElementById('genre-scifi-grid'), name: 'sci-fi' },
    { id: 53, section: document.getElementById('genre-thriller-section'), grid: document.getElementById('genre-thriller-grid'), name: 'thriller' },
    { id: 14, section: document.getElementById('genre-fantasy-section'), grid: document.getElementById('genre-fantasy-grid'), name: 'fantasy' },
    { id: 12, section: document.getElementById('genre-adventure-section'), grid: document.getElementById('genre-adventure-grid'), name: 'adventure' },
    { id: 10749, section: document.getElementById('genre-romance-section'), grid: document.getElementById('genre-romance-grid'), name: 'romance' },
    { id: 27, section: document.getElementById('genre-horror-section'), grid: document.getElementById('genre-horror-grid'), name: 'horror' },
    { id: 16, section: document.getElementById('genre-animation-section'), grid: document.getElementById('genre-animation-grid'), name: 'animation' },
    { id: 35, section: document.getElementById('genre-comedy-section'), grid: document.getElementById('genre-comedy-grid'), name: 'comedy' }
  ];

  // Full home-page cache (in-memory + localStorage) with background stale-while-revalidate refresh.
  const HOME_CACHE_KEY = 'mystery-vault-home-feed-cache-v1';
  const renderedFingerprints = new Map();

  function fingerprintItems(items) {
    if (!Array.isArray(items) || !items.length) return '';
    return items.map(i => `${i.mediaType || ''}:${i.tmdbId || ''}:${i.title || ''}:${i.posterUrl || ''}`).join('|');
  }

  function readHomeCache() {
    if (window.__mvHomeFeedCache && typeof window.__mvHomeFeedCache === 'object') {
      return window.__mvHomeFeedCache;
    }
    try {
      const raw = localStorage.getItem(HOME_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          window.__mvHomeFeedCache = {
            trending: Array.isArray(parsed.trending) ? parsed.trending : [],
            recommendations: Array.isArray(parsed.recommendations) ? parsed.recommendations : [],
            genres: parsed.genres && typeof parsed.genres === 'object' ? parsed.genres : {}
          };
          return window.__mvHomeFeedCache;
        }
      }
    } catch (_) {}
    window.__mvHomeFeedCache = { trending: [], recommendations: [], genres: {} };
    return window.__mvHomeFeedCache;
  }

  let cacheSaveTimer = null;
  function persistHomeCache() {
    if (cacheSaveTimer) clearTimeout(cacheSaveTimer);
    cacheSaveTimer = setTimeout(() => {
      cacheSaveTimer = null;
      try {
        localStorage.setItem(HOME_CACHE_KEY, JSON.stringify(window.__mvHomeFeedCache));
      } catch (_) {}
    }, 300);
  }

  function scheduleLazyUpdate(fn) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => fn(), { timeout: 1500 });
    } else {
      setTimeout(fn, 16);
    }
  }

  function mergeSpotlightFromTrending(items) {
    const spotlightExtras = (Array.isArray(items) ? items : []).filter(item => item.backdropUrl || item.posterUrl).slice(0, 3);
    let added = false;
    spotlightExtras.forEach(item => {
      if (spotlightSlides.some(s => String(s.tmdbId) === String(item.tmdbId))) return;
      const { lead, accent } = splitHeadline(item.title);
      spotlightSlides.push({
        badge: item.mediaType === 'tv' ? 'TRENDING SERIES' : 'TRENDING MOVIE',
        lead,
        accent,
        desc: item.overview || 'Trending this week on Mystery Vault.',
        cta: item.mediaType === 'tv' ? 'View Episodes' : 'Play Now',
        tmdbId: item.tmdbId,
        mediaType: item.mediaType,
        title: item.title,
        year: item.year || '',
        posterUrl: item.posterUrl || '',
        backdropUrl: item.backdropUrl || item.posterUrl || '',
        action: 'open'
      });
      added = true;
    });
    if (added) renderSpotlightDots();
  }

  function renderShelfIfChanged(cacheSlotKey, grid, items, emptyText, { preserveScroll = false } = {}) {
    if (!grid) return false;
    const nextFp = fingerprintItems(items);
    if (renderedFingerprints.has(cacheSlotKey) && renderedFingerprints.get(cacheSlotKey) === nextFp) {
      return false;
    }
    const prevScroll = preserveScroll ? grid.scrollLeft : 0;
    renderedFingerprints.set(cacheSlotKey, nextFp);
    renderShelf(grid, items, emptyText);
    if (preserveScroll && prevScroll > 0) {
      requestAnimationFrame(() => {
        grid.scrollLeft = Math.min(prevScroll, Math.max(0, grid.scrollWidth - grid.clientWidth));
      });
    }
    return true;
  }

  const homeCache = readHomeCache();

  // 1. Immediately paint the full home page from cache (zero waiting on repeat launches).
  if (trendingGrid && homeCache.trending.length) {
    renderShelfIfChanged('trending', trendingGrid, homeCache.trending, 'Trending titles are unavailable right now.');
    mergeSpotlightFromTrending(homeCache.trending);
  }
  if (homeRecsSection && homeRecsGrid && Array.isArray(homeCache.recommendations) && homeCache.recommendations.length) {
    homeRecsSection.classList.remove('hidden');
    renderShelfIfChanged('recommendations', homeRecsGrid, homeCache.recommendations, 'Watch a movie or show to unlock recommendations.');
  }
  feeds.forEach(feed => {
    const cachedItems = homeCache.genres[String(feed.id)];
    if (feed.grid && Array.isArray(cachedItems) && cachedItems.length) {
      renderShelfIfChanged(`genre:${feed.id}`, feed.grid, cachedItems, 'No ' + feed.name + ' titles found right now.');
    } else if (feed.grid) {
      feed.grid.innerHTML = '<div class="empty">Loading ' + feed.name + ' picks…</div>';
    }
  });

  // 2. Refresh Trending + all 10 Genre shelves in the background (max 3 concurrent) and lazily update only changed shelves.
  async function refreshHomePageInBackground() {
    const tasks = [];
    if (trendingGrid) {
      tasks.push(async () => {
        const fresh = await loadJson('/api/trending', null);
        if (!Array.isArray(fresh) || !fresh.length) {
          if (!homeCache.trending.length) {
            renderShelfIfChanged('trending', trendingGrid, [], 'Trending titles are unavailable right now.');
          }
          return;
        }
        const hadCached = renderedFingerprints.has('trending');
        if (fingerprintItems(fresh) !== renderedFingerprints.get('trending')) {
          homeCache.trending = fresh;
          persistHomeCache();
          const apply = () => {
            renderShelfIfChanged('trending', trendingGrid, fresh, 'Trending titles are unavailable right now.', { preserveScroll: hadCached });
            mergeSpotlightFromTrending(fresh);
          };
          if (hadCached) scheduleLazyUpdate(apply);
          else apply();
        }
      });
    }

    feeds.forEach(feed => {
      if (!feed.grid) return;
      tasks.push(async () => {
        const slotKey = `genre:${feed.id}`;
        const fresh = await loadJson('/api/discover?genreId=' + encodeURIComponent(feed.id), null);
        if (!Array.isArray(fresh) || !fresh.length) {
          if (!renderedFingerprints.has(slotKey)) {
            renderShelfIfChanged(slotKey, feed.grid, [], 'No ' + feed.name + ' titles found right now.');
          }
          return;
        }
        const hadCached = renderedFingerprints.has(slotKey);
        if (fingerprintItems(fresh) !== renderedFingerprints.get(slotKey)) {
          homeCache.genres[String(feed.id)] = fresh;
          persistHomeCache();
          const apply = () => {
            renderShelfIfChanged(slotKey, feed.grid, fresh, 'No ' + feed.name + ' titles found right now.', { preserveScroll: hadCached });
          };
          if (hadCached) scheduleLazyUpdate(apply);
          else apply();
        }
      });
    });

    const CONCURRENCY = 3;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
      while (cursor < tasks.length) {
        const idx = cursor++;
        try { await tasks[idx](); } catch (_) {}
      }
    });
    await Promise.all(workers);
  }

  async function refreshHomeRecommendations() {
    if (!homeRecsSection || !homeRecsGrid) return;
    try {
      let history = window.MysteryVaultSecretHistory ? await window.MysteryVaultSecretHistory.sync() : [];
      if (!history.length && window.MysteryVaultContinue) {
        history = (await window.MysteryVaultContinue.sync()).filter(i => i.tmdbId || i.malId);
      }
      if (!history.length) {
        if (!Array.isArray(homeCache.recommendations) || !homeCache.recommendations.length) {
          homeRecsSection.classList.add('hidden');
        }
        return;
      }
      const resp = await fetch('/api/recommendations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current: {}, history: history.slice(0, 50) })
      });
      if (!resp.ok) return;
      const data = await resp.json();
      const fresh = Array.isArray(data.results) ? data.results : [];
      if (!fresh.length) return;
      const hadCached = renderedFingerprints.has('recommendations');
      homeRecsSection.classList.remove('hidden');
      if (fingerprintItems(fresh) !== renderedFingerprints.get('recommendations')) {
        homeCache.recommendations = fresh;
        persistHomeCache();
        const apply = () => {
          renderShelfIfChanged('recommendations', homeRecsGrid, fresh, 'Watch a movie or show to unlock recommendations.', { preserveScroll: hadCached });
        };
        if (hadCached) scheduleLazyUpdate(apply);
        else apply();
      }
    } catch (_) {}
  }

  window.addEventListener('mystery-vault:secret-history-updated', () => {
    void refreshHomeRecommendations();
  });

  void refreshHomeRecommendations();
  void refreshHomePageInBackground();

  // Attach seamless circular (clock-face) horizontal scrolling to every shelf (.feed-row).
  document.querySelectorAll('.section').forEach(section => {
    const row = section.querySelector('.feed-row');
    const head = section.querySelector('.section-head');
    if (!row || !head || head.querySelector('.shelf-scroll-controls')) return;

    const measureLoopSpan = () => {
      if (row.dataset.circular !== '1') { row._loopSpan = 0; return 0; }
      const firstCard = row.firstElementChild;
      const firstClone = row.querySelector('[data-loop-clone="1"]');
      row._loopSpan = (firstCard && firstClone) ? Math.max(0, firstClone.offsetLeft - firstCard.offsetLeft) : 0;
      return row._loopSpan;
    };
    const getLoopSpan = () => row._loopSpan || measureLoopSpan();
    window.addEventListener('resize', () => { row._loopSpan = 0; }, { passive: true });

    const normalizeLoop = () => {
      const span = getLoopSpan();
      if (span <= 0) return;
      if (row.scrollLeft >= span) {
        row.scrollLeft -= span;
      }
    };

    // Normalize after smooth scroll finishes so animations never get cut short at the seam.
    row.addEventListener('scrollend', normalizeLoop, { passive: true });

    // Also wrap proactively if continuous trackpad/wheel scrolling nears the far edge of cycle 2 (rAF-gated).
    let scrollRaf = 0;
    row.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        const span = getLoopSpan();
        if (span <= 0) return;
        if (row.scrollLeft >= (row.scrollWidth - row.clientWidth - 40)) {
          row.scrollLeft -= span;
        }
      });
    }, { passive: true });

    const controls = document.createElement('div');
    controls.className = 'shelf-scroll-controls';

    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'shelf-scroll-btn';
    prev.setAttribute('aria-label', 'Scroll left');
    prev.textContent = '‹';

    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'shelf-scroll-btn';
    next.setAttribute('aria-label', 'Scroll right');
    next.textContent = '›';

    const scrollRow = dir => {
      const step = Math.max(360, Math.round(row.clientWidth * 0.72));
      const span = getLoopSpan();
      if (span > 0) {
        if (dir < 0 && row.scrollLeft < step) {
          // Teleport forward by one identical cycle before gliding left seamlessly.
          row.scrollLeft += span;
        } else if (dir > 0 && row.scrollLeft >= span) {
          row.scrollLeft -= span;
        }
        row.scrollBy({ left: dir * step, behavior: 'smooth' });
        return;
      }
      const maxScroll = row.scrollWidth - row.clientWidth;
      if (maxScroll <= 12) return;
      row.scrollBy({ left: dir * step, behavior: 'smooth' });
    };

    prev.addEventListener('click', () => scrollRow(-1));
    next.addEventListener('click', () => scrollRow(1));

    controls.append(prev, next);
    head.append(controls);
  });
})();
