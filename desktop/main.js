import { app, BrowserWindow, shell, Menu, ipcMain, dialog, nativeTheme, session } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Reduce idle CPU spikes (mDNS/Cast MediaRouter) and cap Chromium/V8 memory footprint.
app.commandLine.appendSwitch('disable-features', 'MediaRouter');
app.commandLine.appendSwitch('disk-cache-size', String(50 * 1024 * 1024));
const isWindows = process.platform === 'win32';
let mainWindow = null;
let serverInfo = null;
let isQuitting = false;
let startServer;
let closeServer;

// Prevent multiple duplicate Electron + Express instances on Windows.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

const DEFAULT_DOH_ENDPOINT = 'https://dns.adguard-dns.com/dns-query';
const DNS_SETTINGS_PATH = () => path.join(app.getPath('userData'), 'dns-settings.json');
let cachedDnsEndpoint = null;

function normalizeDohEndpoint(value) {
  const raw = String(value || '').trim();
  let endpoint;
  try { endpoint = new URL(raw); } catch (_) {
    throw new Error('Enter a valid DNS-over-HTTPS URL, for example https://dns.adguard-dns.com/dns-query. A plain DNS IP address is not a DoH URL.');
  }
  if (endpoint.protocol !== 'https:' || !endpoint.hostname || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error('Custom DNS must be an HTTPS DNS-over-HTTPS endpoint without credentials or a URL fragment.');
  }
  return endpoint.toString();
}

function readDnsEndpoint() {
  if (cachedDnsEndpoint) return cachedDnsEndpoint;
  try {
    const saved = JSON.parse(fs.readFileSync(DNS_SETTINGS_PATH(), 'utf8'));
    cachedDnsEndpoint = normalizeDohEndpoint(saved.endpoint);
  } catch (_) {
    cachedDnsEndpoint = DEFAULT_DOH_ENDPOINT;
  }
  return cachedDnsEndpoint;
}

async function applyDnsEndpoint(endpoint) {
  const normalized = normalizeDohEndpoint(endpoint);
  await app.configureHostResolver({
    enableBuiltInResolver: true,
    secureDnsMode: 'secure',
    secureDnsServers: [normalized]
  });
  try {
    await session.defaultSession?.clearHostResolverCache?.();
  } catch (_) {}
  return normalized;
}

function getTitleBarOverlayColors(theme) {
  const isDark = theme === 'dark';
  return {
    color: isDark ? '#202020' : '#f3f3f3',
    symbolColor: isDark ? '#ffffff' : '#1a1a1a',
    height: 40
  };
}

function applyWindowTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  if (!mainWindow || mainWindow.isDestroyed()) return normalized;
  const bg = normalized === 'dark' ? '#202020' : '#f3f3f3';
  mainWindow.setBackgroundColor(bg);
  if (isWindows && typeof mainWindow.setTitleBarOverlay === 'function') {
    try {
      mainWindow.setTitleBarOverlay(getTitleBarOverlayColors(normalized));
    } catch (_) {}
  }
  return normalized;
}

ipcMain.handle('mystery-vault:theme:get-system', () => (
  nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
));

ipcMain.handle('mystery-vault:theme:set', (_event, theme) => applyWindowTheme(theme));

ipcMain.handle('mystery-vault:dns:get', () => {
  const endpoint = readDnsEndpoint();
  return {
    endpoint,
    defaultEndpoint: DEFAULT_DOH_ENDPOINT,
    provider: endpoint === DEFAULT_DOH_ENDPOINT ? 'AdGuard DNS' : 'Custom DNS-over-HTTPS'
  };
});

ipcMain.handle('mystery-vault:dns:verify', async () => {
  const endpoint = readDnsEndpoint();
  const resolveViaDoh = async host => {
    try {
      const res = await session.defaultSession.resolveHost(host, {
        source: 'dns',
        cacheUsage: 'allowed'
      });
      const ips = Array.isArray(res?.endpoints) ? res.endpoints.map(e => e.address).filter(Boolean) : [];
      const blocked = ips.length === 0 || ips.every(ip => ip === '0.0.0.0' || ip === '::' || ip === '::0');
      return { host, ips, blocked, error: null };
    } catch (err) {
      return { host, ips: [], blocked: true, error: err?.message || 'Blocked / unresolved' };
    }
  };
  try {
    await session.defaultSession?.clearHostResolverCache?.();
  } catch (_) {}
  const [normal, ad1, ad2] = await Promise.all([
    resolveViaDoh('example.com'),
    resolveViaDoh('doubleclick.net'),
    resolveViaDoh('popads.net')
  ]);
  return {
    endpoint,
    dohActive: !normal.blocked && ad1.blocked && ad2.blocked,
    normal,
    ads: [ad1, ad2]
  };
});

ipcMain.handle('mystery-vault:dns:set', async (_event, value) => {
  const endpoint = normalizeDohEndpoint(value);
  // Apply first; persist only after Chromium accepts the configuration.
  await applyDnsEndpoint(endpoint);
  const settingsPath = DNS_SETTINGS_PATH();
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const temporaryPath = settingsPath + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify({ endpoint }, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, settingsPath);
  cachedDnsEndpoint = endpoint;
  return {
    endpoint,
    defaultEndpoint: DEFAULT_DOH_ENDPOINT,
    provider: endpoint === DEFAULT_DOH_ENDPOINT ? 'AdGuard DNS' : 'Custom DNS-over-HTTPS'
  };
});

const WATCHLIST_PATH = () => path.join(app.getPath('userData'), 'watchlist.json');

function readWatchlist() {
  try {
    const items = JSON.parse(fs.readFileSync(WATCHLIST_PATH(), 'utf8'));
    return Array.isArray(items) ? items : [];
  } catch (error) {
    return error.code === 'ENOENT' ? null : [];
  }
}

function normalizeWatchlist(items) {
  if (!Array.isArray(items)) throw new Error('Watchlist must be an array.');
  if (items.length > 500) throw new Error('Watchlist can contain at most 500 titles.');
  const seen = new Set();
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const id = String(item.id || '').slice(0, 240);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const poster = String(item.poster || '');
    return {
      id,
      title: String(item.title || 'Untitled').slice(0, 300),
      year: String(item.year || '').slice(0, 20),
      poster: /^https?:\/\//i.test(poster) || /^data:image\/svg\+xml/i.test(poster) ? poster.slice(0, 4000) : '',
      type: String(item.type || '').slice(0, 30),
      mediaType: String(item.mediaType || '').slice(0, 20),
      tmdbId: String(item.tmdbId || '').slice(0, 40),
      source: String(item.source || '').slice(0, 12000),
      provider: String(item.provider || '').slice(0, 100),
      quality: String(item.quality || '').slice(0, 40),
      torrentType: String(item.torrentType || '').slice(0, 40)
    };
  }).filter(Boolean);
}

ipcMain.handle('mystery-vault:watchlist:get', () => readWatchlist());
ipcMain.handle('mystery-vault:watchlist:set', (_event, items) => {
  const normalized = normalizeWatchlist(items);
  const filePath = WATCHLIST_PATH();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = filePath + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
  return normalized;
});

const CONTINUE_WATCHING_PATH = () => path.join(app.getPath('userData'), 'continue-watching.json');

function readContinueWatching() {
  try {
    const items = JSON.parse(fs.readFileSync(CONTINUE_WATCHING_PATH(), 'utf8'));
    return Array.isArray(items) ? items : [];
  } catch (error) {
    return error.code === 'ENOENT' ? null : [];
  }
}

function normalizeContinueWatching(items) {
  if (!Array.isArray(items)) throw new Error('Continue watching list must be an array.');
  const seen = new Set();
  return items.slice(0, 100).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const id = String(item.id || '').slice(0, 240);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const poster = String(item.poster || '');
    const backdrop = String(item.backdropUrl || '');
    const validImg = v => (/^https?:\/\//i.test(v) || /^data:image\/svg\+xml/i.test(v)) ? v.slice(0, 4000) : '';
    return {
      id,
      title: String(item.title || 'Untitled').slice(0, 300),
      year: String(item.year || '').slice(0, 20),
      poster: validImg(poster),
      backdropUrl: validImg(backdrop),
      mode: item.mode === 'torrent' ? 'torrent' : 'external',
      mediaType: String(item.mediaType || '').slice(0, 20),
      tmdbId: String(item.tmdbId || '').slice(0, 40),
      imdbId: String(item.imdbId || '').slice(0, 40),
      source: String(item.source || '').slice(0, 12000),
      fileIndex: Number.isInteger(Number(item.fileIndex)) ? Number(item.fileIndex) : null,
      fileName: String(item.fileName || '').slice(0, 300),
      season: Number.isInteger(Number(item.season)) ? Number(item.season) : null,
      episode: Number.isInteger(Number(item.episode)) ? Number(item.episode) : null,
      serverId: String(item.serverId || '').slice(0, 60),
      provider: String(item.provider || '').slice(0, 100),
      currentTime: Number.isFinite(Number(item.currentTime)) ? Math.max(0, Number(item.currentTime)) : 0,
      duration: Number.isFinite(Number(item.duration)) ? Math.max(0, Number(item.duration)) : 0,
      updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : Date.now()
    };
  }).filter(Boolean);
}

ipcMain.handle('mystery-vault:continue-watching:get', () => readContinueWatching());
ipcMain.handle('mystery-vault:continue-watching:set', (_event, items) => {
  const normalized = normalizeContinueWatching(items);
  const filePath = CONTINUE_WATCHING_PATH();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = filePath + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
  return normalized;
});

const SECRET_HISTORY_PATH = () => path.join(app.getPath('userData'), 'watch-history-secret.json');
const SECRET_HISTORY_LIMIT = 50;

function readSecretHistory() {
  try {
    const items = JSON.parse(fs.readFileSync(SECRET_HISTORY_PATH(), 'utf8'));
    return Array.isArray(items) ? items : [];
  } catch (error) {
    return error.code === 'ENOENT' ? null : [];
  }
}

function normalizeSecretHistory(items) {
  if (!Array.isArray(items)) throw new Error('Watch history must be an array.');
  const seen = new Set();
  const out = [];
  const validImg = v => (/^https?:\/\//i.test(v) || /^data:image\/svg\+xml/i.test(v)) ? v.slice(0, 4000) : '';
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id || '').slice(0, 240);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const genreIds = Array.isArray(item.genreIds)
      ? [...new Set(item.genreIds.map(g => Number(g)).filter(g => Number.isInteger(g) && g > 0))].slice(0, 12)
      : [];
    const genres = Array.isArray(item.genres)
      ? [...new Set(item.genres.map(g => String(g || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 12)
      : [];
    out.push({
      id,
      tmdbId: String(item.tmdbId || '').slice(0, 40),
      malId: String(item.malId || '').slice(0, 40),
      mediaType: item.mediaType === 'tv' ? 'tv' : 'movie',
      title: String(item.title || 'Untitled').slice(0, 300),
      year: String(item.year || '').slice(0, 20),
      isAnime: Boolean(item.isAnime),
      genreIds,
      genres,
      poster: validImg(String(item.poster || '')),
      backdropUrl: validImg(String(item.backdropUrl || '')),
      watchCount: Number.isFinite(Number(item.watchCount)) ? Math.max(1, Math.min(999, Math.round(Number(item.watchCount)))) : 1,
      watchedAt: Number.isFinite(Number(item.watchedAt)) ? Number(item.watchedAt) : Date.now()
    });
    if (out.length >= SECRET_HISTORY_LIMIT) break;
  }
  return out;
}

ipcMain.handle('mystery-vault:secret-history:get', () => readSecretHistory());
ipcMain.handle('mystery-vault:secret-history:set', (_event, items) => {
  const normalized = normalizeSecretHistory(items);
  const filePath = SECRET_HISTORY_PATH();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = filePath + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
  return normalized;
});

ipcMain.handle('mystery-vault:torrent-cache:choose-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose torrent cache drive/folder',
    properties: ['openDirectory', 'createDirectory']
  });
  return result.canceled || !result.filePaths[0] ? { canceled: true } : { canceled: false, path: result.filePaths[0] };
});

async function loadServer() {
  const envPath = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime.env')
    : path.join(process.cwd(), 'runtime.env');
  if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: true });
  process.env.MYSTERY_VAULT_TORRENT_PATH ||= path.join(app.getPath('userData'), 'torrent-cache');
  const serverModule = await import('../server.js');
  startServer = serverModule.startServer;
  closeServer = serverModule.closeServer;
}

async function createWindow() {
  await loadServer();
  serverInfo = await startServer({ host: '127.0.0.1', port: 0 });

  const initialTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const windowOptions = {
    width: 1360,
    height: 880,
    minWidth: 920,
    minHeight: 620,
    show: false,
    title: 'Mystery Vault',
    backgroundColor: initialTheme === 'dark' ? '#202020' : '#f3f3f3',
    autoHideMenuBar: true,
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: true,
      spellcheck: false
    }
  };

  if (isWindows) {
    windowOptions.titleBarStyle = 'hidden';
    windowOptions.titleBarOverlay = getTitleBarOverlayColors(initialTheme);
  }

  mainWindow = new BrowserWindow(windowOptions);

  if (isWindows) {
    // Use native WinUI 3 sidebar navigation instead of a legacy Win32 menu bar.
    Menu.setApplicationMenu(null);
  } else {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'Mystery Vault',
        submenu: [
          { label: 'Library', click: () => mainWindow?.loadURL(`http://127.0.0.1:${serverInfo.port}/`) },
          { label: 'Watchlist', click: () => mainWindow?.loadURL(`http://127.0.0.1:${serverInfo.port}/watchlist.html`) },
          { label: 'Settings', click: () => mainWindow?.loadURL(`http://127.0.0.1:${serverInfo.port}/settings.html`) },
          { type: 'separator' },
          { role: 'reload' },
          { role: 'quit' }
        ]
      }
    ]));
  }

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // Block all popups and external-browser launches (prevents third-party embed
  // players like Vidcore from opening ad tabs in the user's default browser).
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Block all drive-by file downloads initiated by embedded player iframes.
  mainWindow.webContents.session.on('will-download', (event, item) => {
    event.preventDefault();
    try { item.cancel(); } catch (_) {}
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const expectedOrigin = `http://127.0.0.1:${serverInfo.port}`;
    if (!url.startsWith(expectedOrigin + '/') && url !== expectedOrigin) event.preventDefault();
  });

  // Multi-layer ad, popunder, redirect, notification, and click-hijack blocker across all frames.
  const BLOCKED_AD_HOST_RE = /(?:^|\.)(?:1xbet[^.]*\.[^.]+|antiadblocksystems\.com|d3cod80thn7qnd\.cloudfront\.net|kgkjwsubad\.com|ijysugjcq\.com|afders\.org|createlouisville\.org|tagivi\.com|acscdn\.com|adcash\.com|admaven\.com|ad-maven\.com|adsterra\.com|adspyglass\.com|a-ads\.com|alwingulla\.com|amung\.us|bc\.game|bet365\.com|betterbannerscloud\.com|bidswitch\.net|bongacams\.com|casalemedia\.com|chaturbate\.com|clickadilla\.com|clickadu\.com|cloudflareinsights\.com|criteo\.com|doubleclick\.net|ero-advertising\.com|evadav\.com|exoclick\.com|galaksion\.com|googlesyndication\.com|highperformanceformat\.com|hilltopads\.net|histats\.com|juicyads\.com|linebet\.com|livejasmin\.com|magsrv\.com|mc\.yandex\.ru|melbet\.com|mgid\.com|monetag\.com|mostbet\.com|onclickalgo\.com|onclickperformance\.com|openx\.net|outbrain\.com|parimatch\.com|plugrush\.com|popads\.net|popcash\.net|profitablecpmrate\.com|profitablegate\.com|propellerads\.com|pubmatic\.com|pushground\.com|pushhouse\.com|realsrv\.com|revcontent\.com|richads\.com|rollerads\.com|roobet\.com|rubiconproject\.com|sharethrough\.com|smartadserver\.com|stake\.com|stripchat\.com|taboola\.com|tapad\.com|trafficjunky\.net|trafficstars\.com|tsyndicate\.com|twinrdsrv\.com|yieldmo\.com|zergnet\.com|22bet\.com)$/i;
  const BLOCKED_AD_PATH_RE = /(?:\/ads\.html|\/popunder|\/clickunder|\/inpage[-_]?push|\/push[-_]?notif|\/pop(?:s|up)?\.js|\/afu\.php|\/pfe\/current\/tag\.min\.js|\/vast\.xml|\/vpaid|\/prebid|\/adserver|\/ad[-_]?tag|\/banner\.php|\/pop\.php|\/redirect\.php|\/track\/click)(?:[?#]|$)/i;
  const BLOCKED_DOWNLOAD_RE = /\.(?:exe|msi|msix|bat|cmd|ps1|scr|apk|dmg|zip|rar|7z|iso)(?:[?#]|$)/i;
  const MEDIA_STREAM_RE = /\.(?:m3u8|mpd|ts|m4s|mp4|webm|mkv|vtt|srt|ass|aac|mp3|key)(?:[?#]|$)/i;
  const ALLOWED_FRAME_PROTOCOLS = new Set(['http:', 'https:', 'about:', 'blob:', 'data:']);

  // Cached ad-host blocklist (loaded immediately from disk; refreshed at most once every 24h in background).
  const ADBLOCK_HOSTS_PATH = path.join(app.getPath('userData'), 'adblock-hosts.txt');
  const adHostSet = new Set();
  const loadCachedAdHosts = () => {
    try {
      if (!fs.existsSync(ADBLOCK_HOSTS_PATH)) return;
      const lines = fs.readFileSync(ADBLOCK_HOSTS_PATH, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const host = line.trim().toLowerCase();
        if (host && !host.startsWith('#')) adHostSet.add(host);
      }
    } catch (_) {}
  };
  const refreshAdHostsInBackground = async () => {
    try {
      const stat = fs.existsSync(ADBLOCK_HOSTS_PATH) ? fs.statSync(ADBLOCK_HOSTS_PATH) : null;
      if (stat && (Date.now() - stat.mtimeMs) < 24 * 60 * 60 * 1000 && adHostSet.size > 500) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch('https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext', {
          signal: controller.signal
        });
        if (!resp.ok) return;
        const text = await resp.text();
        const hosts = text.split(/\r?\n/)
          .map(l => l.trim().toLowerCase())
          .filter(l => l && !l.startsWith('#') && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(l));
        if (hosts.length < 500) return;
        adHostSet.clear();
        for (const h of hosts) adHostSet.add(h);
        fs.mkdirSync(path.dirname(ADBLOCK_HOSTS_PATH), { recursive: true });
        const tmp = ADBLOCK_HOSTS_PATH + '.tmp';
        fs.writeFileSync(tmp, hosts.join('\n'), 'utf8');
        fs.renameSync(tmp, ADBLOCK_HOSTS_PATH);
      } finally {
        clearTimeout(timer);
      }
    } catch (_) {}
  };
  loadCachedAdHosts();
  void refreshAdHostsInBackground();

  const isHostInAdSet = hostname => {
    if (!adHostSet.size || !hostname) return false;
    let candidate = hostname.toLowerCase();
    while (candidate.includes('.')) {
      if (adHostSet.has(candidate)) return true;
      const dot = candidate.indexOf('.');
      if (dot < 0) break;
      candidate = candidate.slice(dot + 1);
    }
    return false;
  };

  const isBlockedAdUrl = rawUrl => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (!ALLOWED_FRAME_PROTOCOLS.has(parsed.protocol)) return true;
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return false;
      if (BLOCKED_AD_HOST_RE.test(parsed.hostname)) return true;
      if (isHostInAdSet(parsed.hostname)) return true;
      if (BLOCKED_AD_PATH_RE.test(parsed.pathname)) return true;
      return false;
    } catch (_) {
      return false;
    }
  };

  const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'media', 'mediaKeySystem']);
  const ses = mainWindow.webContents.session;
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));

  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = String(details?.url || '');
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
      return callback({ cancel: false });
    }
    if (details?.resourceType === 'media' || MEDIA_STREAM_RE.test(url)) {
      return callback({ cancel: false });
    }
    // Block third-party tracking pings and sneaky push-ad service workers.
    if (details?.resourceType === 'ping') {
      return callback({ cancel: true });
    }
    if (/\/(?:sw|service[-_]?worker)\.js(?:[?#]|$)/i.test(url)) {
      return callback({ cancel: true });
    }
    if (isBlockedAdUrl(url)) {
      return callback({ cancel: true });
    }
    return callback({ cancel: false });
  });

  mainWindow.webContents.on('will-frame-navigate', details => {
    const targetUrl = String(details?.url || '');
    if (BLOCKED_DOWNLOAD_RE.test(targetUrl) || isBlockedAdUrl(targetUrl)) {
      details.preventDefault();
    }
  });

  mainWindow.webContents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
    const expectedOrigin = `http://127.0.0.1:${serverInfo.port}`;
    if (isMainFrame) {
      if (!targetUrl.startsWith(expectedOrigin + '/') && targetUrl !== expectedOrigin) {
        event.preventDefault();
      }
      return;
    }
    if (BLOCKED_DOWNLOAD_RE.test(targetUrl) || isBlockedAdUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  // Neutralize popups, push-ad service workers, click-hijack anchors, and floating ad overlays in embed frames.
  const EMBED_OVERLAY_CLEANER_JS = `(() => {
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
    window.addEventListener('click', blockBlankLink, true);
    window.addEventListener('auxclick', blockBlankLink, true);
    window.addEventListener('mousedown', blockBlankLink, true);
    window.addEventListener('pointerdown', blockBlankLink, true);
    try {
      const style = document.createElement('style');
      style.textContent = 'iframe[src*="ads.html"],iframe[src*="1xbet"],iframe[style*="2147483647"],a[target="_blank"][style*="fixed"],a[target="_blank"][style*="absolute"]{display:none!important;pointer-events:none!important;visibility:hidden!important;}';
      (document.head || document.documentElement).appendChild(style);
    } catch (_) {}
    const isTrap = node => {
      if (!node || node.nodeType !== 1) return false;
      const tag = node.tagName;
      if (tag === 'IFRAME') {
        const s = String(node.getAttribute('src') || '');
        if (/ads\.html|1xbet|popunder|doubleclick|banner/i.test(s)) return true;
        const st = window.getComputedStyle(node);
        const z = Number.parseInt(st.zIndex, 10) || 0;
        if (st.position === 'fixed' && z >= 999999) {
          const r = node.getBoundingClientRect();
          if (r.width >= window.innerWidth * 0.75 && r.height >= window.innerHeight * 0.75) return true;
        }
      } else if (tag === 'DIV' || tag === 'A' || tag === 'SPAN' || tag === 'SECTION' || tag === 'ASIDE' || tag === 'INS') {
        if (node.querySelector('video, canvas')) return false;
        const st = window.getComputedStyle(node);
        const z = Number.parseInt(st.zIndex, 10) || 0;
        // 1. Floating fixed in-page popup ad box containing an external _blank link or ad iframe.
        if (st.position === 'fixed' && z >= 9999 && (tag === 'A' && node.getAttribute('target') === '_blank' || node.querySelector('a[target="_blank"], iframe[src*="ads"], iframe[src*="1xbet"]'))) {
          return true;
        }
        // 2. Full-screen transparent click-hijack overlay over the player.
        if (node.querySelector('button, input, svg')) return false;
        if ((st.position === 'fixed' || st.position === 'absolute') && z >= 999) {
          const r = node.getBoundingClientRect();
          const bg = String(st.backgroundColor || '');
          const transparent = !bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)' || Number.parseFloat(st.opacity) === 0;
          if (transparent && r.width >= window.innerWidth * 0.75 && r.height >= window.innerHeight * 0.75) return true;
        }
      }
      return false;
    };
    const strip = root => {
      try {
        if (isTrap(root)) { root.remove(); return; }
        (root && root.querySelectorAll ? root : document).querySelectorAll('iframe, div, a, span, section, aside, ins').forEach(el => {
          if (isTrap(el)) el.remove();
        });
      } catch (_) {}
    };
    strip(document);
    if (document.documentElement) {
      new MutationObserver(muts => {
        for (const m of muts) {
          for (const n of m.addedNodes) { if (n && n.nodeType === 1) strip(n); }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
  })();`;

  const injectCleanerIntoFrame = (frameProcessId, frameRoutingId) => {
    try {
      const frame = mainWindow?.webContents?.mainFrame?.framesInSubtree?.find(
        f => f.processId === frameProcessId && f.routingId === frameRoutingId
      );
      const frameUrl = String(frame?.url || '');
      if (frame && /^https?:\/\//i.test(frameUrl) && !frameUrl.startsWith(`http://127.0.0.1:${serverInfo.port}`)) {
        frame.executeJavaScript(EMBED_OVERLAY_CLEANER_JS, true).catch(() => {});
      }
    } catch (_) {}
  };

  mainWindow.webContents.on('did-frame-navigate', (_event, _url, _httpCode, _statusText, isMainFrame, frameProcessId, frameRoutingId) => {
    if (!isMainFrame) injectCleanerIntoFrame(frameProcessId, frameRoutingId);
  });

  mainWindow.webContents.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
    if (!isMainFrame) injectCleanerIntoFrame(frameProcessId, frameRoutingId);
  });

  // Support standard Windows keyboard shortcuts without a legacy menu bar.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || ((input.control || input.meta) && input.key.toLowerCase() === 'r')) {
      event.preventDefault();
      mainWindow?.webContents.reload();
    } else if (input.alt && input.key === 'ArrowLeft' && mainWindow?.webContents.navigationHistory?.canGoBack()) {
      event.preventDefault();
      mainWindow.webContents.navigationHistory.goBack();
    } else if (input.alt && input.key === 'ArrowRight' && mainWindow?.webContents.navigationHistory?.canGoForward()) {
      event.preventDefault();
      mainWindow.webContents.navigationHistory.goForward();
    }
  });

  await mainWindow.loadURL(`http://127.0.0.1:${serverInfo.port}`);
  mainWindow.on('minimize', () => {
    void mainWindow?.webContents?.session?.clearCodeCaches?.({}).catch?.(() => {});
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

if (hasSingleInstanceLock) {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('did-create-window', childWindow => {
      try { childWindow.destroy(); } catch (_) {}
    });
    contents.on('will-navigate', (navEvent, navUrl) => {
      const expectedOrigin = serverInfo ? `http://127.0.0.1:${serverInfo.port}` : '';
      if (!expectedOrigin || (!navUrl.startsWith(expectedOrigin + '/') && navUrl !== expectedOrigin)) {
        navEvent.preventDefault();
      }
    });
    contents.on('will-redirect', (navEvent, navUrl, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      const expectedOrigin = serverInfo ? `http://127.0.0.1:${serverInfo.port}` : '';
      if (!expectedOrigin || (!navUrl.startsWith(expectedOrigin + '/') && navUrl !== expectedOrigin)) {
        navEvent.preventDefault();
      }
    });
  });

  app.whenReady().then(async () => {
    try {
      await applyDnsEndpoint(readDnsEndpoint()).catch(err => {
        console.warn('[DNS Startup Warning] Could not configure DoH:', err?.message || err);
      });
      await createWindow();
    } catch (error) {
      console.error('[Desktop Startup Error]', error);
      app.quit();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch(error => {
        console.error('[Desktop Window Error]', error);
        app.quit();
      });
    }
  });

  app.on('before-quit', event => {
    if (isQuitting) return;
    isQuitting = true;
    event.preventDefault();
    Promise.resolve(serverInfo?.close ? serverInfo.close() : closeServer?.())
      .catch(error => console.error('[Desktop Shutdown Error]', error))
      .finally(() => app.exit(0));
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
