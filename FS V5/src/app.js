'use strict';
/* FusionStream V5 renderer.
 * Works like Stremio: everything (catalogs, metadata, streams, subtitles) comes
 * from installed addons that implement the Stremio addon protocol.
 * Defaults: Cinemeta (catalog + meta), Torrentio (streams), OpenSubtitles v3 (subtitles).
 */

const api = window.fusion;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : '');
// Built-in addons have no remote logo; use a bundled one.
const addonLogo = (a) => {
  const u = a.transportUrl || a.url || '';
  if (safeUrl(a.manifest?.logo)) return a.manifest.logo;
  if (u.startsWith('fusion://piratebay')) return 'assets/piratebay.svg';
  if (u.startsWith('fusion://archive')) return 'assets/logo-mark-256.png';
  if (u.startsWith('fusion://providers')) return 'assets/logo-mark-256.png';
  return '';
};

// Web-player streams (from FusionStream providers) open in a sandboxed window.
const isEmbed = (s) => Boolean(s?.embed && s._providerId && safeUrl(s.externalUrl));
const encId = (id) => encodeURIComponent(id).replace(/%3A/gi, ':');

// ---------------------------------------------------------------------------
// Persistent storage
// ---------------------------------------------------------------------------
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem('fs.' + key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    localStorage.setItem('fs.' + key, JSON.stringify(value));
  }
};

const settings = Object.assign(
  // audioLang: the audio language picked last time in the player ('' = the file's default track).
  { subLang: 'eng', autoSubs: false, audioLang: '', playerPath: '', ffmpegPath: '' },
  store.get('settings', {})
);
const saveSettings = () => store.set('settings', settings);

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.setAttribute('role', isError ? 'alert' : 'status');
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

// Image fade-in and broken-image handling (CSP blocks inline handlers, so use capture listeners).
// Broken images get hidden so the placeholder underneath shows; a failed title logo reveals the text title.
function onImg(e) {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (e.type === 'load') { img.classList.add('is-loaded'); return; }
  img.classList.add('is-broken');
  if (img.matches('.hero-logo, .detail-logo')) img.nextElementSibling?.classList.remove('sr-only');
}
document.addEventListener('load', onImg, true);
document.addEventListener('error', onImg, true);

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Accepts an element or a selector; no-op if it isn't in the DOM.
const busy = (el, on) => {
  const n = typeof el === 'string' ? $(el) : el;
  if (!n) return;
  if (on) n.setAttribute('aria-busy', 'true'); else n.removeAttribute('aria-busy');
};

// Startup splash: fades out once, then leaves the accessibility tree.
let splashDone = false;
function hideSplash() {
  if (splashDone) return;
  splashDone = true;
  const el = $('#splash');
  if (!el) return;
  const done = () => { el.hidden = true; el.inert = true; };
  if (reduceMotion.matches) { done(); return; }
  el.classList.add('is-done');
  el.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 400);
}

// ---------------------------------------------------------------------------
// Addon system (Stremio addon protocol)
// ---------------------------------------------------------------------------
const CINEMETA = 'https://v3-cinemeta.strem.io/manifest.json';
const TORRENTIO = 'https://torrentio.strem.fun/manifest.json';
const OPENSUBS = 'https://opensubtitles-v3.strem.io/manifest.json';
const PIRATEBAY = 'fusion://piratebay/manifest.json';
const PROVIDERS = 'fusion://providers/manifest.json';
// Set in init() from the main process. Store edition = Microsoft Store package.
let STORE_EDITION = false;
// Public-domain films from Internet Archive: a legal, working default for the Store edition.
const ARCHIVE = 'fusion://archive/manifest.json';
const FULL_DEFAULTS = [CINEMETA, TORRENTIO, PIRATEBAY, PROVIDERS, OPENSUBS];
const STORE_DEFAULTS = [CINEMETA, ARCHIVE, OPENSUBS];
let DEFAULT_ADDONS = FULL_DEFAULTS;
const FULL_RECOMMENDED = [
  { url: TORRENTIO, name: 'Torrentio', description: 'Torrent streams from YTS, EZTV, 1337x, TPB, Nyaa and more.' },
  { url: PIRATEBAY, name: 'The Pirate Bay', description: 'Built-in: searches The Pirate Bay directly for more torrent streams.' },
  { url: PROVIDERS, name: 'FusionStream Providers', description: 'Built-in: web players and extra torrent sites from the FusionStream repo.' },
  { url: CINEMETA, name: 'Cinemeta', description: 'Official catalogs and metadata for movies and series.' },
  { url: OPENSUBS, name: 'OpenSubtitles v3', description: 'Subtitles in many languages.' }
];
const STORE_RECOMMENDED = [
  { url: ARCHIVE, name: 'Public Domain Movies', description: 'Built-in: classic films that are free to watch, from Internet Archive.' },
  { url: CINEMETA, name: 'Cinemeta', description: 'Catalogs and information for movies and series.' },
  { url: OPENSUBS, name: 'OpenSubtitles v3', description: 'Subtitles in many languages.' }
];
let RECOMMENDED = FULL_RECOMMENDED;
// Never installed in the Store edition, whatever a remote catalog says (policy 11.8).
const STORE_BLOCKED = [PIRATEBAY, PROVIDERS, TORRENTIO];

const PRIVACY_URL = 'https://github.com/AlphaNodesDev/FusionStream/blob/main/PRIVACY.md';

let addons = []; // [{ transportUrl, manifest, error? }]

function normalizeAddonUrl(input) {
  let u = String(input || '').trim();
  if (u === PIRATEBAY || u === PROVIDERS || u === ARCHIVE) return u;
  if (/^fusionstream:\/\//i.test(u)) return linkToManifestUrl(u);
  if (u.startsWith('stremio://')) u = 'https://' + u.slice('stremio://'.length);
  if (!/^https?:\/\//i.test(u)) throw new Error('Addon URL must start with https:// or stremio://');
  if (!/\/manifest\.json$/i.test(u.split('?')[0])) u = u.replace(/\/+$/, '') + '/manifest.json';
  return u;
}

const addonBase = (a) => a.transportUrl.replace(/\/manifest\.json(\?.*)?$/i, '');

async function fetchManifest(url) {
  const m = await api.fetchJson(url);
  if (!m || !m.id || !m.name || !Array.isArray(m.resources)) {
    throw new Error('That URL is not a valid Stremio addon manifest.');
  }
  return m;
}

function saveAddons() {
  store.set('addons', addons.map(({ transportUrl, manifest }) => ({ transportUrl, manifest })));
}

async function loadAddons() {
  // Before first-run setup, start empty so the user picks a pack instead of getting defaults silently.
  if (!store.get('setupDone', false) && localStorage.getItem('fs.addons') === null && store.get('seenDefaults', null) === null) {
    addons = [];
    store.set('seenDefaults', DEFAULT_ADDONS);
    return;
  }
  let saved = store.get('addons', null) || DEFAULT_ADDONS.map((transportUrl) => ({ transportUrl, manifest: null }));
  // Built-in full-edition addons don't exist in the Store edition.
  if (STORE_EDITION) saved = saved.filter((a) => a.transportUrl !== PIRATEBAY && a.transportUrl !== PROVIDERS && a.transportUrl !== TORRENTIO);
  // One-time migration: add newly bundled default addons to existing installs.
  const seenDefaults = store.get('seenDefaults', []);
  for (const url of DEFAULT_ADDONS) {
    if (!seenDefaults.includes(url) && !saved.some((a) => a.transportUrl === url)) saved.push({ transportUrl: url, manifest: null });
  }
  store.set('seenDefaults', DEFAULT_ADDONS);
  addons = saved;
  const refresh = async (a) => {
    try {
      a.manifest = await fetchManifest(a.transportUrl);
      delete a.error;
    } catch (err) {
      a.error = err.message;
    }
  };
  // Addons without a cached manifest must load before the first render;
  // cached ones refresh in the background.
  await Promise.all(addons.filter((a) => !a.manifest).map(refresh));
  Promise.all(addons.filter((a) => a.manifest).map(refresh)).then(saveAddons);
  saveAddons();
}

// ---------------------------------------------------------------------------
// Addon Store: curated list hosted in the FusionStream repo (addons/catalog.json)
// ---------------------------------------------------------------------------
const ADDON_CATALOG_URL = 'https://raw.githubusercontent.com/AlphaNodesDev/FusionStream/main/addons/catalog.json';
// Used when GitHub can't be reached (or before the file is pushed).
const FALLBACK_CATALOG = {
  version: 0,
  categories: [{ id: 'official', name: 'FusionStream' }, { id: 'catalogs', name: 'Catalogs & info' }, { id: 'subtitles', name: 'Subtitles' }],
  addons: [
    { id: 'fusion.archive', name: 'Public Domain Movies', description: 'Classic films that are free to watch, from Internet Archive.', url: ARCHIVE, category: 'official', store: true, builtin: true },
    { id: 'cinemeta', name: 'Cinemeta', description: 'Movies and series with full information and artwork.', url: CINEMETA, category: 'catalogs', store: true },
    { id: 'opensubtitles', name: 'OpenSubtitles', description: 'Subtitles in many languages.', url: OPENSUBS, category: 'subtitles', store: true }
  ],
  packs: [{ id: 'starter', name: 'Starter pack', description: 'Catalogs, information, subtitles and free movies.', addons: ['fusion.archive', 'cinemeta', 'opensubtitles'], store: true }]
};
let addonCatalog = null;

async function loadAddonCatalog(force = false) {
  if (addonCatalog && !force) return addonCatalog;
  let cat;
  try {
    cat = await api.fetchJson(ADDON_CATALOG_URL);
    if (!Array.isArray(cat?.addons)) throw new Error('bad catalog');
    store.set('addonCatalog', cat);
  } catch {
    cat = store.get('addonCatalog', null) || FALLBACK_CATALOG;
  }
  // Store edition only lists addons marked as allowed there.
  const allowed = (x) => !STORE_EDITION || x.store === true;
  const addonsList = (cat.addons || []).filter((a) => a && a.id && a.name && typeof a.url === 'string' && allowed(a));
  const ids = new Set(addonsList.map((a) => a.id));
  addonCatalog = {
    ...cat,
    addons: addonsList,
    packs: (cat.packs || []).filter((p) => allowed(p) && Array.isArray(p.addons)).map((p) => ({ ...p, addons: p.addons.filter((id) => ids.has(id)) }))
  };
  return addonCatalog;
}

function isInstalledUrl(url) {
  return addons.some((a) => a.transportUrl === url || (a.manifest && a.transportUrl.replace(/\/manifest\.json$/, '') === url.replace(/\/manifest\.json$/, '')));
}

// The set the one-click first-run setup installs.
// Derived from the catalog, in this order: addons flagged `recommended`/`default`,
// else the union of the packs' addons, else the same two rules on the built-in
// FALLBACK_CATALOG. This edition's built-in defaults (DEFAULT_ADDONS) are always
// added, so setup leaves a working app even when a remote catalog carries no flags.
// Store edition: everything goes through the same `store: true` filter the Addon
// Store uses, and the torrent addons are blocked outright.
function recommendedUrls(cat) {
  const allowed = (x) => !STORE_EDITION || x.store === true;
  const fromCatalog = (c) => {
    const list = (c?.addons || []).filter((a) => a && typeof a.url === 'string' && a.url && allowed(a));
    const flagged = list.filter((a) => a.recommended === true || a.default === true);
    if (flagged.length) return flagged;
    const packIds = new Set((c?.packs || []).filter((p) => allowed(p) && Array.isArray(p.addons)).flatMap((p) => p.addons));
    return list.filter((a) => packIds.has(a.id));
  };
  let items = fromCatalog(cat);
  if (!items.length) items = fromCatalog(FALLBACK_CATALOG);
  const urls = [];
  for (const u of [...items.map((a) => a.url), ...DEFAULT_ADDONS]) {
    if (typeof u !== 'string' || !u) continue;
    if (STORE_EDITION && STORE_BLOCKED.includes(u)) continue;
    if (!urls.includes(u)) urls.push(u);
  }
  return urls;
}

// Readable name for an addon URL: catalog first, then the built-in lists, then the host.
function addonLabel(url, cat) {
  const hit = (cat?.addons || []).find((a) => a.url === url)
    || RECOMMENDED.find((a) => a.url === url)
    || FALLBACK_CATALOG.addons.find((a) => a.url === url);
  if (hit) return hit.name;
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

// Installs several addons in one go (used by packs and first-run setup).
async function installMany(urls, onProgress) {
  let ok = 0;
  const failed = [];
  for (const url of urls) {
    if (isInstalledUrl(url)) { ok++; onProgress?.(ok + failed.length, urls.length); continue; }
    try { await installAddon(url); ok++; } catch (err) { failed.push(url); console.warn('install failed', url, err.message); }
    onProgress?.(ok + failed.length, urls.length);
  }
  return { ok, failed };
}

async function installAddon(input) {
  const url = normalizeAddonUrl(input);
  const manifest = await fetchManifest(url);
  const existing = addons.findIndex((a) => a.manifest?.id === manifest.id || a.transportUrl === url);
  if (existing >= 0) addons[existing] = { transportUrl: url, manifest };
  else addons.push({ transportUrl: url, manifest });
  saveAddons();
  return manifest;
}

function uninstallAddon(url) {
  addons = addons.filter((a) => a.transportUrl !== url);
  saveAddons();
}

const activeAddons = () => addons.filter((a) => a.manifest);

function supports(a, resource, type, id) {
  const m = a.manifest;
  if (!m) return false;
  for (const r of m.resources) {
    const name = typeof r === 'string' ? r : r.name;
    if (name !== resource) continue;
    const types = (typeof r === 'object' && r.types) || m.types || [];
    if (type && !types.includes(type)) continue;
    const prefixes = (typeof r === 'object' && r.idPrefixes) || m.idPrefixes;
    if (id && Array.isArray(prefixes) && prefixes.length && !prefixes.some((p) => id.startsWith(p))) continue;
    return true;
  }
  return false;
}

function resourceUrl(a, resource, type, id, extra) {
  let url = `${addonBase(a)}/${resource}/${encodeURIComponent(type)}/${encId(id)}`;
  const extraStr = Object.entries(extra || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  if (extraStr) url += '/' + extraStr;
  return url + '.json';
}

const addonGet = (a, resource, type, id, extra) => api.fetchJson(resourceUrl(a, resource, type, id, extra));

function catalogInfo(c) {
  const extra = Array.isArray(c.extra) ? c.extra : [];
  const required = extra.filter((e) => e.isRequired).map((e) => e.name).concat(c.extraRequired || []);
  const supported = extra.map((e) => e.name).concat(c.extraSupported || []);
  const genreExtra = extra.find((e) => e.name === 'genre');
  return { required, supported, genres: genreExtra?.options || c.genres || [] };
}

function allCatalogs() {
  const list = [];
  for (const a of activeAddons()) {
    for (const c of a.manifest.catalogs || []) {
      list.push({ addon: a, catalog: c, key: `${a.manifest.id}/${c.type}/${c.id}`, ...catalogInfo(c) });
    }
  }
  return list;
}

async function fetchCatalog(entry, extra = {}) {
  const res = await addonGet(entry.addon, 'catalog', entry.catalog.type, entry.catalog.id, extra);
  return Array.isArray(res?.metas) ? res.metas : [];
}

async function fetchMeta(type, id) {
  const candidates = activeAddons().filter((a) => supports(a, 'meta', type, id));
  for (const a of candidates) {
    try {
      const res = await addonGet(a, 'meta', type, id);
      if (res?.meta) return res.meta;
    } catch (err) {
      console.warn('meta failed', a.manifest.name, err.message);
    }
  }
  throw new Error('No installed addon could load details for this title.');
}

// Calls every stream addon in parallel; onGroup fires as each one answers.
function fetchStreams(type, id, onGroup) {
  const list = activeAddons().filter((a) => supports(a, 'stream', type, id));
  return Promise.all(list.map(async (a) => {
    try {
      const res = await addonGet(a, 'stream', type, id);
      const streams = (res?.streams || []).map((s) => ({ ...s, _addon: a.manifest.name }));
      onGroup?.(streams, a);
      return streams;
    } catch (err) {
      onGroup?.([], a, err);
      return [];
    }
  })).then((groups) => ({ streams: groups.flat(), addonCount: list.length }));
}

async function fetchSubtitles(type, id) {
  const list = activeAddons().filter((a) => supports(a, 'subtitles', type, id));
  const groups = await Promise.all(list.map(async (a) => {
    try {
      const res = await addonGet(a, 'subtitles', type, id);
      return (res?.subtitles || []).filter((s) => safeUrl(s.url));
    } catch {
      return [];
    }
  }));
  return groups.flat();
}

// ---------------------------------------------------------------------------
// Library & watch progress
// ---------------------------------------------------------------------------
const library = {
  all: () => store.get('library', {}),
  has: (id) => Boolean(library.all()[id]),
  toggle(meta) {
    const lib = library.all();
    if (lib[meta.id]) delete lib[meta.id];
    else lib[meta.id] = { id: meta.id, type: meta.type, name: meta.name, poster: meta.poster, added: Date.now() };
    store.set('library', lib);
    return Boolean(lib[meta.id]);
  }
};

const progress = {
  all: () => store.get('progress', {}),
  get: (videoId) => progress.all()[videoId],
  save(entry) {
    const all = progress.all();
    if (entry.duration && entry.time / entry.duration > 0.94) delete all[entry.videoId];
    else all[entry.videoId] = { ...entry, updated: Date.now() };
    store.set('progress', all);
  },
  // Most recent entry per title, newest first.
  continueList() {
    const latest = {};
    for (const p of Object.values(progress.all())) {
      if (!latest[p.metaId] || latest[p.metaId].updated < p.updated) latest[p.metaId] = p;
    }
    return Object.values(latest).sort((a, b) => b.updated - a.updated);
  },
  clear: () => store.set('progress', {})
};

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------
const view = $('#view');
let renderToken = 0; // increments on every navigation so stale async renders are dropped

function cardHtml(m, extra = {}) {
  const href = `#/detail/${encodeURIComponent(m.type)}/${encodeURIComponent(m.id)}${extra.videoId ? '/' + encodeURIComponent(extra.videoId) : ''}`;
  const poster = safeUrl(m.poster);
  const year = m.releaseInfo || m.year || '';
  const pct = extra.pct ? `<div class="progress"><div style="width:${Math.round(extra.pct * 100)}%"></div></div>` : '';
  const rating = m.imdbRating ? `<div class="rating" aria-hidden="true">${esc(m.imdbRating)}</div>` : '';
  return `<a class="card" href="${href}" aria-label="${esc(m.name)}${year ? ', ' + esc(year) : ''}">
    <div class="poster"><div class="ph">${esc(m.name)}</div>${poster ? `<img loading="lazy" src="${esc(poster)}" alt="">` : ''}${rating}
      <div class="poster-play" aria-hidden="true"><span><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span></div>${pct}</div>
    <div class="card-title">${esc(m.name)}</div>
    <div class="card-sub">${esc(extra.sub || year)}</div>
  </a>`;
}

// Placeholder cards shown while a catalog loads.
function skeletonHtml(n = 8) {
  return Array.from({ length: n }, () => '<div class="skeleton" aria-hidden="true"><div class="sk sk-poster"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div></div>').join('');
}
const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('');

function skHeroHtml() {
  return `<div class="sk-hero" aria-hidden="true"><div class="sk sk-hero-bg"></div><div class="sk-hero-content">
    <div class="sk sk-pill short"></div><div class="sk sk-title"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div>
    <div class="sk-row"><div class="sk sk-btn"></div><div class="sk sk-btn"></div></div></div></div>`;
}

function skRowsHtml(rows = 3) {
  return repeat(rows, () => `<section class="row" aria-hidden="true"><div class="row-head"><div class="sk sk-heading"></div></div><div class="row-items">${skeletonHtml(8)}</div></section>`);
}

function skStreamsHtml(n = 4) {
  return `<div class="sk-streams" aria-hidden="true">${repeat(n, () => '<div class="sk-stream"><div class="sk sk-badge"></div><div class="sk-stream-main"><div class="sk sk-line"></div><div class="sk sk-line short"></div></div><div class="sk sk-circle"></div></div>')}</div>`;
}

function skDetailHtml() {
  return `<div class="detail sk-detail" aria-hidden="true"><div class="detail-body">
    <div class="sk sk-poster detail-poster"></div>
    <div class="detail-info"><div class="sk sk-line short"></div><div class="sk sk-title"></div><div class="sk sk-line short"></div>
      <div class="sk-row">${repeat(3, () => '<div class="sk sk-pill"></div>')}</div>
      <div class="sk sk-line"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div>
      <div class="sk-row"><div class="sk sk-btn"></div><div class="sk sk-btn"></div></div></div>
    <div class="side-panel"><div class="sk sk-heading"></div><div class="sk sk-quick"></div>${skStreamsHtml(4)}</div>
  </div></div>`;
}

function skAddonCardsHtml(n = 4) {
  return `<div class="addon-list" aria-hidden="true">${repeat(n, () => '<div class="sk-addon"><div class="sk sk-logo"></div><div class="sk-stream-main"><div class="sk sk-line short"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div></div></div>')}</div>`;
}

function skPacksHtml(n = 3) {
  return `<div class="packs" aria-hidden="true">${repeat(n, () => '<div class="sk-pack"><div class="sk sk-line short"></div><div class="sk sk-line"></div><div class="sk sk-line"></div><div class="sk sk-btn"></div></div>')}</div>`;
}

function emptyHtml(icon, title, text = '', action = '') {
  return `<div class="empty"><div class="empty-icon" aria-hidden="true">${icon}</div><div class="empty-title">${esc(title)}</div>${text ? `<div>${text}</div>` : ''}${action}</div>`;
}

function rowHtml(title, items, moreHref) {
  const chev = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  return `<section class="row">
    <div class="row-head"><h2>${esc(title)}</h2>
      <div class="row-tools">
        <button class="row-nav" data-row-scroll="-1" aria-label="Scroll ${esc(title)} left">${chev('M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z')}</button>
        <button class="row-nav" data-row-scroll="1" aria-label="Scroll ${esc(title)} right">${chev('M8.6 5.4 10 4l8 8-8 8-1.4-1.4 6.6-6.6z')}</button>
        ${moreHref ? `<a class="see-all" href="${moreHref}">See all</a>` : ''}
      </div>
    </div>
    <div class="row-items">${items}</div>
  </section>`;
}

// Row scroll buttons (document-level because route() resets view.onclick).
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-row-scroll]');
  if (!b) return;
  const list = b.closest('.row')?.querySelector('.row-items');
  if (list) list.scrollBy({ left: Number(b.dataset.rowScroll) * 0.85 * list.clientWidth, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
});

const typeLabel = (t) => ({ movie: 'Movies', series: 'Series', anime: 'Anime', channel: 'Channels', tv: 'TV' }[t] || t);
const catalogTitle = (e) => `${e.catalog.name || e.catalog.id} - ${typeLabel(e.catalog.type)}`;

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

// ---------------------------------------------------------------------------
// Board (home)
// ---------------------------------------------------------------------------
async function renderBoard(token) {
  const cont = progress.continueList();
  const contHtml = cont.length
    ? rowHtml('Continue watching', cont.map((p) => cardHtml(
        { id: p.metaId, type: p.type, name: p.name, poster: p.poster },
        { videoId: p.type === 'series' ? p.videoId : undefined, pct: p.duration ? p.time / p.duration : 0, sub: p.episodeLabel || fmtTime(p.time) }
      )).join(''))
    : '';

  const boardCatalogs = allCatalogs().filter((e) => e.required.length === 0);
  if (!boardCatalogs.length) {
    view.innerHTML = contHtml + emptyHtml('🧩', 'No catalogs yet', 'Install the Cinemeta addon to browse movies and series.', '<a class="btn" href="#/addons">Go to Addons</a>');
    return;
  }

  busy(view, true);
  view.innerHTML = `<div id="hero-slot">${skHeroHtml()}</div>` + contHtml + boardCatalogs.map((e) => `<div data-row="${esc(e.key)}">${rowHtml(catalogTitle(e), skeletonHtml())}</div>`).join('');

  const heroPromise = renderHero(token, boardCatalogs);

  const rowPromises = boardCatalogs.map(async (e) => {
    let html;
    try {
      const metas = (await fetchCatalog(e)).slice(0, 25);
      if (!metas.length) html = '';
      else html = rowHtml(catalogTitle(e), metas.map((m) => cardHtml(m)).join(''), `#/discover/${encodeURIComponent(e.key)}`);
    } catch {
      html = '';
    }
    if (token !== renderToken) return;
    const slot = view.querySelector(`[data-row="${CSS.escape(e.key)}"]`);
    if (slot) slot.outerHTML = html;
  });
  Promise.allSettled([heroPromise, ...rowPromises]).then(() => { if (token === renderToken) busy(view, false); });
}

// ---------------------------------------------------------------------------
// Hero banner (Stremio-style featured titles on the Board)
// ---------------------------------------------------------------------------
let heroTimer = null;

async function renderHero(token, boardCatalogs) {
  clearInterval(heroTimer);
  // Prefer the "Popular" movie + series catalogs (Cinemeta's "top").
  const sources = boardCatalogs.filter((e) => e.catalog.id === 'top').slice(0, 2);
  if (!sources.length) sources.push(boardCatalogs[0]);

  const lists = await Promise.all(sources.map((e) => fetchCatalog(e).catch(() => [])));
  if (token !== renderToken) return;
  // Interleave movies and series; only titles with artwork make a good banner.
  const items = [];
  for (let i = 0; i < 6; i++) for (const l of lists) if (l[i] && safeUrl(l[i].background)) items.push(l[i]);
  const slot = $('#hero-slot');
  if (!slot) return;
  if (!items.length) { slot.innerHTML = ''; return; }

  slot.innerHTML = `<section class="hero" aria-roledescription="carousel" aria-label="Featured">
    <div class="hero-slides">${items.map((m, i) => heroSlideHtml(m, i)).join('')}</div>
    <div class="hero-controls">
      <div class="hero-dots" role="tablist" aria-label="Featured titles">
        ${items.map((m, i) => `<button class="hero-dot ${i ? '' : 'active'}" data-i="${i}" role="tab" aria-selected="${!i}" aria-label="${esc(m.name)}"></button>`).join('')}
      </div>
      <button id="hero-toggle" class="hero-toggle" aria-label="Pause slideshow" aria-pressed="${reduceMotion.matches}">
        <svg class="i-pause" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
        <svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
      </button>
    </div>
  </section>`;
  const hero = $('.hero', slot);
  const toggle = $('#hero-toggle', slot);
  // Autoplay gate: every caller of start() goes through it, so hover/dot clicks can't
  // restart a slideshow the user paused (or that reduced motion stopped).
  let heroPaused = false, heroUserPlay = false;
  const isStopped = () => heroPaused || (reduceMotion.matches && !heroUserPlay);

  let current = 0;
  const show = (i) => {
    current = (i + items.length) % items.length;
    $$('.hero-slide', slot).forEach((el, n) => {
      el.classList.toggle('active', n === current);
      el.setAttribute('aria-hidden', String(n !== current));
      $$('a, button', el).forEach((c) => { c.tabIndex = n === current ? 0 : -1; });
    });
    $$('.hero-dot', slot).forEach((el, n) => { el.classList.toggle('active', n === current); el.setAttribute('aria-selected', String(n === current)); });
  };
  const start = () => {
    clearInterval(heroTimer);
    const stopped = isStopped();
    hero.classList.toggle('is-paused', stopped);
    toggle.setAttribute('aria-pressed', String(stopped));
    if (stopped) return;
    heroTimer = setInterval(() => { if (!document.hidden) show(current + 1); }, 8000);
  };
  toggle.onclick = () => {
    if (isStopped()) { heroPaused = false; heroUserPlay = true; } else { heroPaused = true; heroUserPlay = false; }
    start();
  };

  show(0);
  start();
  hero.addEventListener('mouseenter', () => clearInterval(heroTimer));
  hero.addEventListener('mouseleave', start);
  hero.addEventListener('focusin', () => clearInterval(heroTimer));
  $$('.hero-dot', slot).forEach((d) => { d.onclick = () => { show(Number(d.dataset.i)); start(); }; });
  $$('[data-hero-lib]', slot).forEach((b) => {
    const m = items[Number(b.dataset.heroLib)];
    b.onclick = () => { b.textContent = library.toggle(m) ? '✓ In library' : '+ Library'; };
  });
}

function heroSlideHtml(m, i) {
  const href = `#/detail/${encodeURIComponent(m.type)}/${encodeURIComponent(m.id)}`;
  const logo = safeUrl(m.logo);
  const genres = (m.genres || m.genre || []).slice(0, 3);
  // Cinemeta "medium" backgrounds are small; ask for the large version for the banner.
  const bg = safeUrl(m.background).replace('/background/medium/', '/background/large/');
  return `<article class="hero-slide ${i ? '' : 'active'}" aria-hidden="${i ? 'true' : 'false'}">
    <div class="hero-bg" style="background-image:url('${esc(bg)}')"></div>
    <div class="hero-content">
      <span class="hero-tag">Trending ${m.type === 'series' ? 'series' : 'movie'}</span>
      ${logo ? `<img class="hero-logo" src="${esc(logo)}" alt="${esc(m.name)}">` : ''}
      <h2 class="hero-title ${logo ? 'sr-only' : ''}">${esc(m.name)}</h2>
      <div class="meta-line">
        <span class="chip">${esc(m.type === 'series' ? 'Series' : 'Movie')}</span>
        ${m.releaseInfo ? `<span>${esc(m.releaseInfo)}</span>` : ''}
        ${m.runtime ? `<span>${esc(m.runtime)}</span>` : ''}
        ${m.imdbRating ? `<span><span class="imdb">IMDb</span> ${esc(m.imdbRating)}</span>` : ''}
        ${genres.length ? `<span>${esc(genres.join(' · '))}</span>` : ''}
      </div>
      ${m.description ? `<p class="hero-desc">${esc(m.description)}</p>` : ''}
      <div class="actions">
        <a class="btn" href="${href}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>Watch now</a>
        <button class="btn ghost" data-hero-lib="${i}">${library.has(m.id) ? '✓ In library' : '+ Library'}</button>
      </div>
    </div>
  </article>`;
}

// ---------------------------------------------------------------------------
// Discover
// ---------------------------------------------------------------------------
async function renderDiscover(token, key, params) {
  const catalogs = allCatalogs().filter((e) => e.required.every((r) => r === 'genre'));
  if (!catalogs.length) {
    view.innerHTML = `<h1>Discover</h1>` + emptyHtml('🧩', 'No catalogs available', 'Install a catalog addon such as Cinemeta.', '<a class="btn" href="#/addons">Go to Addons</a>');
    return;
  }
  const types = [...new Set(catalogs.map((e) => e.catalog.type))];
  let entry = catalogs.find((e) => e.key === key);
  const type = entry?.catalog.type || params.get('type') || types[0];
  if (!entry) entry = catalogs.find((e) => e.catalog.type === type) || catalogs[0];

  let genre = params.get('genre') || '';
  if (!genre && entry.required.includes('genre')) genre = entry.genres[0] || '';
  const canGenre = entry.supported.includes('genre') && entry.genres.length;

  view.innerHTML = `<h1>Discover</h1>
    <p class="page-sub">Browse by type, catalog and genre.</p>
    <div class="filters">
      <div class="tabs" role="group" aria-label="Type">${types.map((t) => `<button class="tab ${t === entry.catalog.type ? 'active' : ''}" data-type="${esc(t)}" aria-pressed="${t === entry.catalog.type}">${esc(typeLabel(t))}</button>`).join('')}</div>
      <label class="sr-only" for="d-cat">Catalog</label>
      <select id="d-cat" class="select">${catalogs.filter((e) => e.catalog.type === entry.catalog.type).map((e) => `<option value="${esc(e.key)}" ${e.key === entry.key ? 'selected' : ''}>${esc(e.catalog.name || e.catalog.id)} (${esc(e.addon.manifest.name)})</option>`).join('')}</select>
      ${canGenre ? `<label class="sr-only" for="d-genre">Genre</label>
      <select id="d-genre" class="select">${entry.required.includes('genre') ? '' : '<option value="">All genres</option>'}${entry.genres.map((g) => `<option ${g === genre ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select>` : ''}
    </div>
    <div id="d-grid" class="grid"></div>
    <div class="load-more"><button id="d-more" class="btn ghost hidden">Load more</button></div>
    <div id="d-status" class="loading hidden"></div>`;
  $('#d-grid').innerHTML = skeletonHtml(12).replace(/class="skeleton"/g, 'class="skeleton" style="width:auto"');

  $$('.tab[data-type]').forEach((b) => { b.onclick = () => { location.hash = `#/discover?type=${encodeURIComponent(b.dataset.type)}`; }; });
  $('#d-cat').onchange = (e) => { location.hash = `#/discover/${encodeURIComponent(e.target.value)}`; };
  if (canGenre) $('#d-genre').onchange = (e) => {
    location.hash = `#/discover/${encodeURIComponent(entry.key)}${e.target.value ? '?genre=' + encodeURIComponent(e.target.value) : ''}`;
  };

  const grid = $('#d-grid');
  const more = $('#d-more');
  const status = $('#d-status');
  const seen = new Set();
  let skip = 0;

  async function loadPage() {
    more.classList.add('hidden');
    status.classList.add('hidden');
    if (seen.size) grid.insertAdjacentHTML('beforeend', skeletonHtml(6).replace(/class="skeleton"/g, 'class="skeleton" style="width:auto"'));
    busy(grid, true);
    try {
      const extra = { genre: genre || undefined };
      if (skip && entry.supported.includes('skip')) extra.skip = skip;
      const metas = (await fetchCatalog(entry, extra)).filter((m) => !seen.has(m.id));
      if (token !== renderToken) return;
      $$('.skeleton', grid).forEach((el) => el.remove());
      metas.forEach((m) => seen.add(m.id));
      grid.insertAdjacentHTML('beforeend', metas.map((m) => cardHtml(m)).join(''));
      skip = seen.size;
      status.classList.add('hidden');
      if (!seen.size) { status.textContent = 'Nothing here.'; status.classList.remove('hidden'); }
      if (metas.length && entry.supported.includes('skip')) more.classList.remove('hidden');
    } catch (err) {
      if (token !== renderToken) return;
      $$('.skeleton', grid).forEach((el) => el.remove());
      status.textContent = `Could not load catalog: ${err.message}`;
      status.classList.remove('hidden');
    } finally {
      if (token === renderToken) busy(grid, false);
    }
  }
  more.onclick = loadPage;
  loadPage();
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
async function renderSearch(token, query) {
  $('#search-input').value = query;
  const catalogs = allCatalogs().filter((e) => e.supported.includes('search') && e.required.every((r) => r === 'search'));
  view.innerHTML = `<h1>Results for "${esc(query)}"</h1><p class="page-sub">Movies and series matching your search.</p>` + (catalogs.length
    ? catalogs.map((e) => `<div data-row="${esc(e.key)}">${rowHtml(catalogTitle(e), skeletonHtml(6))}</div>`).join('')
    : emptyHtml('🔍', 'Search is unavailable', 'None of your addons support search. Install Cinemeta.', '<a class="btn" href="#/addons">Go to Addons</a>'));

  let found = 0;
  if (catalogs.length) busy(view, true);
  await Promise.allSettled(catalogs.map(async (e) => {
    let html = '';
    try {
      const metas = await fetchCatalog(e, { search: query });
      if (metas.length) { found += metas.length; html = rowHtml(catalogTitle(e), metas.map((m) => cardHtml(m)).join('')); }
    } catch { /* addon failed: hide its row */ }
    if (token !== renderToken) return;
    const slot = view.querySelector(`[data-row="${CSS.escape(e.key)}"]`);
    if (slot) slot.outerHTML = html;
  }));
  if (token === renderToken) busy(view, false);
  if (token === renderToken && catalogs.length && !found) view.insertAdjacentHTML('beforeend', emptyHtml('🔍', `Nothing found for "${esc(query)}"`, 'Check the spelling or try the original title.'));
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
function renderLibrary() {
  const items = Object.values(library.all()).sort((a, b) => b.added - a.added);
  view.innerHTML = `<h1>Library</h1><p class="page-sub">${items.length ? `${items.length} saved title${items.length === 1 ? '' : 's'}` : 'Titles you save show up here.'}</p>` + (items.length
    ? `<div class="grid">${items.map((m) => cardHtml(m, { sub: typeLabel(m.type) })).join('')}</div>`
    : emptyHtml('📚', 'Your library is empty', 'Open any movie or series and click "+ Library" to save it.', '<a class="btn" href="#/discover">Discover titles</a>'));
}

// ---------------------------------------------------------------------------
// Detail page (meta + episodes + streams)
// ---------------------------------------------------------------------------
const QUALITIES = ['4k', '1080p', '720p', '480p'];

function streamQuality(s) {
  const text = `${s.name || ''} ${s.title || s.description || ''}`.toLowerCase();
  if (/2160p|\b4k\b|uhd/.test(text)) return '4k';
  for (const q of QUALITIES.slice(1)) if (text.includes(q)) return q;
  return 'other';
}

// Only streams that actually play inside FusionStream are listed. Some addons
// return "Rent on …" / "Watch on Netflix" style entries, which carry nothing but
// an externalUrl to a shop or subscription page, and YouTube trailer entries
// (ytId). Those used to be listed and then just bounced the user out to a
// browser, so they are filtered out. Provider web players are a different
// thing: they also use externalUrl but play in-app, so isEmbed() keeps them.
function isPlayable(s) {
  // The Store edition has no torrent engine, so torrent streams can't play there.
  if (STORE_EDITION && s.infoHash) return false;
  return Boolean(s.infoHash || safeUrl(s.url) || isEmbed(s));
}

// --- Audio compatibility ---------------------------------------------------
// Chromium has no Dolby or DTS decoder, so AC3/EAC3/TrueHD/DTS files play the
// picture and nothing else. ffprobe (in the main process) tells us the real
// codec; until it has answered we fall back to guessing from the title.
// Results are cached per stream so the badge is right the next time the list is
// drawn, and `audioFixReady` says whether ffmpeg is around to repair it in-app.
let audioFixReady = false;
const audioProbes = new Map(); // stream key -> probe result from api.audio.probe
let redrawStreams = null;      // set by renderStreamList so a late probe can refresh the badges

const streamKey = (s) => (s?.infoHash ? s.infoHash.toLowerCase() : safeUrl(s?.url) || '');

function refreshAudioTools() {
  return api.audio.tools(settings.ffmpegPath)
    .then((t) => { audioFixReady = Boolean(t?.ffmpeg); return t; })
    .catch(() => { audioFixReady = false; return null; });
}

// --- Stream analysis -------------------------------------------------------
// Torrentio puts seeders/size in the title, e.g. "👤 163 💾 6.91 GB ⚙️ YTS".
function streamInfo(s) {
  const probe = audioProbes.get(streamKey(s));
  if (s._info && s._info._probe === probe) return s._info;
  const text = `${s.name || ''}\n${s.title || s.description || ''}\n${s.behaviorHints?.filename || ''}`;
  const lower = text.toLowerCase();
  const seeders = Number((text.match(/👤\s*(\d+)/) || [])[1] || 0);
  const sizeM = text.match(/💾\s*([\d.]+)\s*(tb|gb|mb)/i) || text.match(/([\d.]+)\s*(tb|gb|mb)\b/i);
  const sizeGB = sizeM ? Number(sizeM[1]) * ({ tb: 1024, gb: 1, mb: 1 / 1024 }[sizeM[2].toLowerCase()]) : 0;
  const quality = streamQuality(s);
  const hevc = /x265|hevc|h\.?265/.test(lower);
  const tenBit = /10.?bit|hdr|\bdv\b|dolby.?vision/.test(lower);
  const remux = /remux/.test(lower);
  const container = (s.behaviorHints?.filename || lower).match(/\.(mp4|mkv|avi|m4v|webm)\b/)?.[1] || '';
  // Guess from the release title; replaced by the probe result as soon as we have one.
  const badAudio = /\b(dts|truehd|atmos|ac3|dd5\.?1|ddp|eac3)\b/.test(lower);
  let audioBad = badAudio;
  let audioCodec = '';
  if (probe?.available) {
    audioBad = probe.hasAudio ? probe.decodable === false : false;
    audioCodec = probe.hasAudio ? probe.codec || '' : '';
  }
  // Will Chromium's built-in player handle it without lagging or failing?
  // 'audio' = picture is fine but the soundtrack needs the in-app fix or VLC.
  const compat = (hevc || tenBit || remux || container === 'avi') && s.infoHash ? 'vlc'
    : audioBad ? 'audio'
      : !s.infoHash ? 'ok'
        : container === 'mkv' ? 'maybe' : 'ok';
  return (s._info = { seeders, sizeGB, quality, hevc, tenBit, remux, badAudio, audioBad, audioCodec, probed: Boolean(probe?.available), compat, _probe: probe });
}

// Higher = smoother. Seeders matter most for torrents: more peers = faster download.
function streamScore(s) {
  const i = streamInfo(s);
  if (isEmbed(s)) return -1e6; // web players are a fallback, never the default pick
  if (!s.infoHash) return 1e6 + (safeUrl(s.url) ? 1 : 0) + langFit(s); // direct HTTP links don't depend on peers
  const seedScore = Math.log2(1 + i.seeders) * 10;             // diminishing returns past ~100 seeders
  const qualityBonus = { '1080p': 12, '720p': 9, '4k': 4, '480p': 3, other: 0 }[i.quality];
  // Undecodable audio still ranks below clean files, but only mildly when ffmpeg
  // is available to fix it in-app; without it the file is as good as VLC-only.
  const compatBonus = { ok: 15, maybe: 4, audio: audioFixReady ? -6 : -22, vlc: -25 }[i.compat];
  // Big files need more bandwidth per second of video; penalise heavy bitrates.
  const sizePenalty = i.sizeGB > 15 ? 18 : i.sizeGB > 8 ? 8 : 0;
  const deadPenalty = i.seeders < 3 ? 40 : 0;
  // A healthy release in the preferred audio language beats a busier one in another.
  return seedScore + qualityBonus + compatBonus - sizePenalty - deadPenalty + langFit(s);
}

// --- Audio languages of a stream -------------------------------------------
// A torrent only has the audio tracks it was released with, so "another
// language" means another release. Torrentio (what Stremio shows) appends the
// languages it found as flags plus "Multi Audio" / "Dual Audio", and release
// names usually spell them out ("Hindi", "TAM TEL MAL", "ITA ENG"). Both are
// read here. One flag can't tell Hindi, Tamil and Telugu apart (Torrentio uses
// 🇮🇳 for all three), so the release name wins when it says which.
const INDIAN = 'indian'; // 🇮🇳 with nothing saying which Indian language
const INDIAN_LANGS = new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'ur', 'or']);
const FLAG_LANGS = {
  GB: 'en', US: 'en', IN: INDIAN, JP: 'ja', IT: 'it', PT: 'pt', BR: 'pt-BR', ES: 'es', MX: 'es-419', KR: 'ko', CN: 'zh', TW: 'zh-Hant',
  FR: 'fr', DE: 'de', NL: 'nl', PL: 'pl', LT: 'lt', LV: 'lv', EE: 'et', CZ: 'cs', SK: 'sk', SI: 'sl', HU: 'hu', RO: 'ro', BG: 'bg',
  RS: 'sr', HR: 'hr', UA: 'uk', GR: 'el', DK: 'da', FI: 'fi', SE: 'sv', NO: 'no', TR: 'tr', SA: 'ar', IR: 'fa', IL: 'he', VN: 'vi',
  ID: 'id', MY: 'ms', TH: 'th', RU: 'ru'
};
// Whole words that always name an audio language.
const LANG_WORDS = {
  hindi: 'hi', tamil: 'ta', telugu: 'te', telegu: 'te', malayalam: 'ml', kannada: 'kn', bengali: 'bn', bangla: 'bn', marathi: 'mr',
  punjabi: 'pa', gujarati: 'gu', urdu: 'ur', odia: 'or', oriya: 'or', bhojpuri: 'bho',
  english: 'en', spanish: 'es', castellano: 'es', espanol: 'es', español: 'es', latino: 'es-419', french: 'fr', truefrench: 'fr',
  vf: 'fr', vff: 'fr', vfq: 'fr', vfi: 'fr', german: 'de', deutsch: 'de', italian: 'it', italiano: 'it', portuguese: 'pt',
  dublado: 'pt-BR', russian: 'ru', japanese: 'ja', korean: 'ko', chinese: 'zh', mandarin: 'zh', cantonese: 'yue', arabic: 'ar',
  turkish: 'tr', polish: 'pl', ukrainian: 'uk', thai: 'th', vietnamese: 'vi', indonesian: 'id', persian: 'fa', hebrew: 'he',
  dutch: 'nl', greek: 'el', czech: 'cs', hungarian: 'hu', romanian: 'ro', swedish: 'sv', danish: 'da', norwegian: 'no', finnish: 'fi'
};
// Short codes. They are ordinary words too ("Por", "De"), so they only count in
// capitals (HIN, TAM; 3 letters) or next to another language (Tam Tel Hin, EN/FR).
const LANG_CODES = {
  eng: 'en', hin: 'hi', tam: 'ta', tel: 'te', mal: 'ml', kan: 'kn', ita: 'it', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es',
  esp: 'es', lat: 'es-419', rus: 'ru', jpn: 'ja', jap: 'ja', kor: 'ko', chi: 'zh', por: 'pt', ara: 'ar', tur: 'tr', pol: 'pl',
  ukr: 'uk', hun: 'hu', cze: 'cs', swe: 'sv', dut: 'nl', gre: 'el', heb: 'he'
};
const LANG_CODES_2 = { en: 'en', fr: 'fr', de: 'de', es: 'es', it: 'it', pt: 'pt', ru: 'ru', pl: 'pl', cz: 'cs', hu: 'hu', nl: 'nl', tr: 'tr' };
// Languages listed after these are subtitles, not audio: "Sub (Rus Eng)".
const SUB_WORDS = new Set(['sub', 'subs', 'subbed', 'subtitle', 'subtitles', 'vostfr', 'legendado']);

// Same language, ignoring the region: 'es' matches 'es-419', 'pt-BR' matches 'pt'.
const sameLang = (a, b) => Boolean(a && b) && (a === b || a.split('-')[0] === b.split('-')[0]);

// Lower-case words of a title, so "The French Dispatch" doesn't read as French audio.
const titleWords = (name) => new Set(String(name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));

// { tags: ['hi', 'te'], multi: true, count: 2 } from the stream's name, title and
// file name. `s._titleWords` (set by the stream list) are skipped. Cached on the stream.
function streamLangs(s) {
  if (s._langs) return s._langs;
  const text = [s.name, s.title, s.description, s.behaviorHints?.filename].filter(Boolean).join('\n');
  const ignore = s._titleWords || new Set();
  const tags = [];
  const add = (t) => { if (t && !tags.includes(t)) tags.push(t); };
  let multi = false;
  let count = 0; // "Multi5" says how many, "Dual" means two

  const tokens = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const words = tokens.map((t) => t.toLowerCase().replace(/\d+$/, ''));
  const kind = words.map((w, i) => (ignore.has(w) ? '' : LANG_WORDS[w] ? 'word' : LANG_CODES[w] || (LANG_CODES_2[w] && tokens[i].length === 2) ? 'code' : ''));
  let inSubs = false;
  for (let i = 0; i < tokens.length; i++) {
    const w = words[i];
    if (SUB_WORDS.has(w)) { inSubs = true; continue; }
    if (w === 'multi' || w === 'dual') {
      if (SUB_WORDS.has(words[i + 1])) continue; // "Multi Subs"
      multi = true;
      count = Math.max(count, Number(tokens[i].match(/\d+$/)?.[0]) || (w === 'dual' ? 2 : 0));
      continue;
    }
    if (!kind[i]) { inSubs = false; continue; }
    if (inSubs) continue;
    if (kind[i] === 'word') { add(LANG_WORDS[w]); continue; }
    const caps = tokens[i].length >= 3 && tokens[i] === tokens[i].toUpperCase();
    if (caps || kind[i - 1] || kind[i + 1]) add(LANG_CODES[w] || LANG_CODES_2[w]);
  }
  for (const m of text.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)) {
    add(FLAG_LANGS[String.fromCharCode(m[1].codePointAt(0) - 0x1F1A5, m[2].codePointAt(0) - 0x1F1A5)]);
  }
  // A named Indian language replaces the generic flag; otherwise the flag goes last.
  const i = tags.indexOf(INDIAN);
  if (i >= 0) { tags.splice(i, 1); if (!tags.some((t) => INDIAN_LANGS.has(t))) tags.push(INDIAN); }
  return (s._langs = { tags, multi: multi || tags.length > 1, count });
}

const audioLangName = (tag) => (tag === INDIAN ? 'Indian language' : langName(tag) || tag.toUpperCase());

// The language the user wants to hear: the stream-list choice, else Settings.
const preferredAudio = () => langTag(settings.audioLang);

// How well a stream fits the preferred audio language, as a ranking bonus.
function langFit(s, want = preferredAudio()) {
  if (!want) return 0;
  const { tags } = streamLangs(s);
  // 60 is worth about 64x the seeders, so a working release in the wanted language
  // wins over a busier one, while a dead one (under 3 seeders) still doesn't.
  if (tags.some((t) => sameLang(t, want))) return 60;
  if (tags.includes(INDIAN) && INDIAN_LANGS.has(want)) return 20; // may well be it
  return tags.length ? -15 : 0; // names other languages only; unnamed streams stay neutral
}

// filter: 'all', 'multi' or a language tag from streamLangs.
function matchesLang(s, filter) {
  if (!filter || filter === 'all') return true;
  const L = streamLangs(s);
  return filter === 'multi' ? L.multi : L.tags.includes(filter);
}

// The stream row's language badge: "Hindi · Telugu", "Dual audio · Indian language",
// "English · Italian +21". The preferred language is named first.
// A stream's language tags with the preferred one first.
function orderedLangs(s) {
  const want = preferredAudio();
  return streamLangs(s).tags.slice().sort((a, b) => sameLang(b, want) - sameLang(a, want));
}

function langBadgeHtml(s, highlight = '') {
  const L = streamLangs(s);
  if (!L.tags.length && !L.multi) return '';
  const names = orderedLangs(s).map(audioLangName);
  const list = names.slice(0, 2).join(' · ') + (names.length > 2 ? ` +${names.length - 2}` : '');
  // Say "dual/multi" only when the names alone don't already show several languages.
  const multi = names.length >= 2 ? '' : L.count === 2 ? 'Dual audio' : L.count > 2 ? `${L.count} audio tracks` : L.multi ? 'Multi audio' : '';
  const label = [multi, list].filter(Boolean).join(' · ');
  const why = `Audio${names.length ? `: ${names.join(', ')}` : ''}${L.multi ? ' (more than one audio track)' : ''}. Read from the release name, so it can be incomplete. In the player, switch tracks with the Audio & subtitles button.`;
  return `<span class="badge lang${highlight && matchesLang(s, highlight) ? ' is-match' : ''}" title="${esc(why)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/></svg>${esc(label)}</span>`;
}

const SORTS = {
  best: (a, b) => streamScore(b) - streamScore(a),
  seeders: (a, b) => streamInfo(b).seeders - streamInfo(a).seeders,
  size: (a, b) => streamInfo(a).sizeGB - streamInfo(b).sizeGB,
  quality: (a, b) => QUALITIES.indexOf(streamInfo(a).quality) - QUALITIES.indexOf(streamInfo(b).quality) || streamScore(b) - streamScore(a)
};

function bestStream(list) {
  return list.slice().sort(SORTS.best)[0] || null;
}

// --- Torrent warm-up -------------------------------------------------------
// A cold magnet spends its first seconds finding peers and fetching metadata
// before a single byte of video arrives. Asking the main process to start that
// work while the user is still reading the detail page (or hovering a stream
// row) means Play begins from a torrent that already has peers and a container
// header. One debounce timer is shared by every caller, so browsing a list
// quickly resolves to a single warm-up for whatever the user settled on, and
// the main process caps how many run at once.
const warmed = new Set(); // info hashes asked for since the last navigation
let warmTimer = null;

function warmStream(s) {
  if (STORE_EDITION || !s?.infoHash) return; // no torrent engine in the Store edition
  const hash = s.infoHash.toLowerCase();
  if (warmed.has(hash)) return;
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    warmed.add(hash);
    api.torrent.warm({
      infoHash: hash,
      sources: s.sources,
      filename: s.behaviorHints?.filename,
      fileIdx: Number.isInteger(s.fileIdx) ? s.fileIdx : undefined
    }).catch(() => { warmed.delete(hash); });
  }, 600);
}

// Navigating away cancels warm-up. Whatever is playing is untouched.
function cancelWarm() {
  clearTimeout(warmTimer);
  if (STORE_EDITION || !warmed.size) return;
  warmed.clear();
  api.torrent.unwarm().catch(() => {});
}

function embedHtml(s, i) {
  const name = (s.name || '').split('\n')[0];
  return `<button class="stream web" data-idx="${i}" title="Opens ${esc(name)} in a separate window">
    <div class="q-badge q-web" aria-hidden="true">WEB</div>
    <div class="stream-main">
      <div class="stream-title">${esc(name)}</div>
      <div class="stream-badges"><span class="badge good">Instant start</span><span class="badge">No peers needed</span><span class="badge">May show ads</span></div>
    </div>
    <div class="stream-play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></div>
  </button>`;
}

function openWebPlayer(s, meta, video) {
  const title = [meta?.name, videoLabel(video)].filter(Boolean).join(' · ');
  toast(`Opening ${(s.name || '').split('\n')[0]}…`);
  return api.providers.openEmbed(s._providerId, s.externalUrl, title).catch((err) => toast(err.message, true));
}

// Warns that the built-in player will show the picture but play no sound.
// Says the real codec once ffprobe has looked at the file, otherwise it is a guess.
function audioBadgeHtml(info) {
  const label = info.probed && info.audioCodec ? info.audioCodec.replace(/_/g, ' ').toUpperCase() : 'Dolby/DTS';
  const why = info.probed
    ? `${label} audio: the built-in player can't decode it, so the video would be silent.`
    : `The title says ${label} audio, which the built-in player can't decode, so the video would be silent.`;
  const how = audioFixReady
    ? 'FusionStream converts the sound to stereo automatically when it plays.'
    : 'Open it in VLC: the built-in converter is unavailable on this machine.';
  return `<span class="badge warn" title="${esc(why + ' ' + how)}">${esc(label)} audio · no sound</span>`;
}

function streamHtml(s, i, isBest, langFilter = '') {
  if (isEmbed(s)) return embedHtml(s, i);
  const title = s.title || s.description || '';
  const info = streamInfo(s);
  const badges = [];
  if (isBest) badges.push('<span class="badge best">Best match</span>');
  const lang = langBadgeHtml(s, langFilter);
  if (lang) badges.push(lang);
  if (s.infoHash) {
    const health = info.seeders >= 50 ? 'good' : info.seeders >= 10 ? 'ok' : 'low';
    badges.push(`<span class="badge seed-${health}">${info.seeders} seeders</span>`);
  }
  if (info.compat === 'vlc') badges.push('<span class="badge warn" title="HEVC/10-bit/REMUX: may lag or fail in the built-in player">Best in VLC</span>');
  else if (info.compat === 'audio') badges.push(audioBadgeHtml(info));
  else if (info.compat === 'ok' && s.infoHash) badges.push('<span class="badge good">Smooth</span>');
  if (info.sizeGB) badges.push(`<span class="badge">${info.sizeGB >= 1 ? info.sizeGB.toFixed(1) + ' GB' : Math.round(info.sizeGB * 1024) + ' MB'}</span>`);
  badges.push(`<span class="badge">${esc(s._addon)}</span>`);
  const firstLine = title.split('\n')[0] || s.name || 'Stream';
  const qLabel = info.quality === 'other' ? 'SD' : info.quality.toUpperCase().replace('P', 'p');
  return `<button class="stream ${isBest ? 'is-best' : ''}" data-idx="${i}" title="${esc(title)}">
    <div class="q-badge q-${esc(info.quality)}" aria-hidden="true">${esc(qLabel)}</div>
    <div class="stream-main">
      <div class="stream-title"><span class="sr-only">${esc(qLabel)} </span>${esc(firstLine)}</div>
      <div class="stream-badges">${badges.join('')}</div>
    </div>
    <div class="stream-play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></div>
  </button>`;
}

function videoLabel(v) {
  if (!v) return '';
  if (v.season != null && v.episode != null) return `S${v.season}E${v.episode}${v.title || v.name ? ' - ' + (v.title || v.name) : ''}`;
  return v.title || v.name || '';
}

function sortedVideos(meta) {
  return (meta.videos || []).slice().sort((a, b) =>
    (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0) ||
    String(a.released || '').localeCompare(String(b.released || '')));
}

async function renderDetail(token, type, id, videoId) {
  view.innerHTML = skDetailHtml();
  busy(view, true);
  let meta;
  try {
    meta = await fetchMeta(type, id);
  } catch (err) {
    if (token === renderToken) busy(view, false);
    if (token === renderToken) view.innerHTML = emptyHtml('⚠️', 'Couldn\'t load this title', esc(err.message), '<a class="btn" href="#/board">Back to Board</a>');
    return;
  }
  if (token !== renderToken) return;
  busy(view, false);
  meta.type = meta.type || type;
  meta.id = meta.id || id;

  const videos = sortedVideos(meta);
  const hasEpisodes = videos.length > 1 || (type === 'series' && videos.length > 0);
  // Movies stream directly by meta id; series need an episode first.
  const streamId = hasEpisodes ? videoId : (videoId || videos[0]?.id || meta.id);
  const currentVideo = videos.find((v) => v.id === streamId);

  const bg = safeUrl(meta.background) || safeUrl(meta.poster);
  const logo = safeUrl(meta.logo);
  const genres = meta.genres || meta.genre || [];
  const inLib = library.has(meta.id);
  const resume = progress.continueList().find((p) => p.metaId === meta.id);

  view.innerHTML = `<div class="detail">
    ${bg ? `<div class="detail-bg" style="background-image:url('${esc(bg)}')"></div>` : ''}
    <div class="detail-body">
      ${safeUrl(meta.poster) ? `<div class="detail-poster"><img src="${esc(safeUrl(meta.poster))}" alt=""></div>` : ''}
      <div class="detail-info">
        <button class="back-link" id="back-btn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z"/></svg>Back</button>
        ${logo ? `<img class="detail-logo" src="${esc(logo)}" alt="${esc(meta.name)}">` : ''}
        <h1 class="detail-title ${logo ? 'sr-only' : ''}">${esc(meta.name)}</h1>
        <div class="meta-line">
          ${meta.releaseInfo ? `<span>${esc(meta.releaseInfo)}</span>` : ''}
          ${meta.runtime ? `<span>${esc(meta.runtime)}</span>` : ''}
          ${meta.imdbRating ? `<span><span class="imdb">IMDb</span> ${esc(meta.imdbRating)}</span>` : ''}
        </div>
        ${genres.length ? `<div class="chips">${genres.map((g) => `<span class="chip">${esc(g)}</span>`).join('')}</div>` : ''}
        ${meta.description ? `<p class="desc">${esc(meta.description)}</p>` : ''}
        <div class="credits">
          ${meta.director?.length ? `<div><b>Director:</b> ${esc([].concat(meta.director).join(', '))}</div>` : ''}
          ${meta.cast?.length ? `<div><b>Cast:</b> ${esc(meta.cast.slice(0, 8).join(', '))}</div>` : ''}
        </div>
        <div class="actions">
          ${resume ? `<a class="btn" href="#/detail/${encodeURIComponent(type)}/${encodeURIComponent(meta.id)}/${encodeURIComponent(resume.videoId)}">▶ Resume ${esc(resume.episodeLabel || '')} (${fmtTime(resume.time)})</a>` : ''}
          <button id="lib-btn" class="btn ghost" aria-pressed="${inLib}">${inLib ? '✓ In library' : '+ Library'}</button>
          ${meta.trailers?.[0]?.source ? `<button id="trailer-btn" class="btn ghost">🎬 Trailer</button>` : ''}
          ${meta.imdb_id || /^tt\d+$/.test(meta.id) ? `<button id="imdb-btn" class="btn ghost">IMDb</button>` : ''}
        </div>
      </div>
      <aside class="side-panel" id="side"></aside>
    </div>
  </div>`;

  $('#lib-btn').onclick = (e) => {
    const added = library.toggle(meta);
    e.target.textContent = added ? '✓ In library' : '+ Library';
    e.target.setAttribute('aria-pressed', String(added));
    toast(added ? `Added "${meta.name}" to your library` : `Removed "${meta.name}" from your library`);
  };
  $('#back-btn').onclick = () => { if (history.length > 1) history.back(); else location.hash = '#/board'; };
  $('#trailer-btn')?.addEventListener('click', () => api.openExternal(`https://www.youtube.com/watch?v=${encodeURIComponent(meta.trailers[0].source)}`));
  $('#imdb-btn')?.addEventListener('click', () => api.openExternal(`https://www.imdb.com/title/${encodeURIComponent(meta.imdb_id || meta.id)}/`));

  const side = $('#side');
  if (hasEpisodes && !streamId) renderEpisodes(side, meta, videos);
  else renderStreamList(token, side, meta, currentVideo, streamId, hasEpisodes, videos);
}

function renderEpisodes(side, meta, videos) {
  const seasons = [...new Set(videos.map((v) => v.season ?? 0))];
  const watched = progress.all();
  const lastSeason = store.get('season.' + meta.id, null);
  let season = seasons.includes(lastSeason) ? lastSeason : (seasons.find((s) => s > 0) ?? seasons[0]);

  const draw = () => {
    const eps = videos.filter((v) => (v.season ?? 0) === season);
    $('#ep-list', side).innerHTML = eps.map((v) => {
      const thumb = safeUrl(v.thumbnail);
      const p = watched[v.id];
      const aired = v.released ? new Date(v.released) : null;
      const future = aired && aired > new Date();
      return `<a class="episode" href="#/detail/${encodeURIComponent(meta.type)}/${encodeURIComponent(meta.id)}/${encodeURIComponent(v.id)}">
        ${thumb ? `<img loading="lazy" src="${esc(thumb)}" alt="">` : '<div class="thumb-ph"></div>'}
        <div>
          <div class="episode-t">${esc(v.episode != null ? v.episode + '. ' : '')}${esc(v.title || v.name || 'Episode')}</div>
          <div class="episode-d">${aired && !isNaN(aired) ? esc(aired.toLocaleDateString()) : ''}${future ? ' · upcoming' : ''}</div>
          ${p ? `<div class="episode-w">Watched ${fmtTime(p.time)}</div>` : ''}
        </div>
      </a>`;
    }).join('') || '<div class="empty">No episodes.</div>';
  };

  side.innerHTML = `<div class="side-head">
      <h2>Episodes</h2>
      <label class="sr-only" for="season-sel">Season</label>
      <select id="season-sel" class="select small">${seasons.map((s) => `<option value="${s}" ${s === season ? 'selected' : ''}>${s === 0 ? 'Specials' : 'Season ' + s}</option>`).join('')}</select>
    </div>
    <div class="side-scroll" id="ep-list"></div>`;
  $('#season-sel', side).onchange = (e) => {
    season = Number(e.target.value);
    store.set('season.' + meta.id, season);
    draw();
  };
  draw();
}

function renderStreamList(token, side, meta, video, streamId, hasEpisodes, videos) {
  side.innerHTML = `<div class="side-head">
      ${hasEpisodes ? `<a class="icon-btn" href="#/detail/${encodeURIComponent(meta.type)}/${encodeURIComponent(meta.id)}" aria-label="Back to episodes"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z"/></svg></a>` : ''}
      <h2>${hasEpisodes ? esc(videoLabel(video) || 'Streams') : 'Streams'}</h2>
    </div>
    <div class="quick-play">
      <button id="s-best" class="btn big" disabled>▶ Play</button>
      <div class="quick-play-info" id="s-best-info" aria-live="polite">Finding the best stream…</div>
    </div>
    <div class="stream-tools">
      <span class="stream-count" id="s-count">Or pick a stream</span>
      <div class="stream-selects">
        <label class="sr-only" for="s-audio-filter">Audio language</label>
        <select id="s-audio-filter" class="select small hidden" title="Show only releases with this audio language"></select>
        <label class="sr-only" for="s-sort">Sort streams</label>
        <select id="s-sort" class="select small">
          <option value="best">Sort: Best match</option>
          <option value="seeders">Sort: Most seeders</option>
          <option value="quality">Sort: Quality</option>
          <option value="size">Sort: Smallest size</option>
        </select>
      </div>
    </div>
    <div class="stream-filter" id="s-filter"></div>
    <div class="side-scroll" id="s-list" aria-busy="true">${skStreamsHtml(4)}</div>`;

  const streams = [];
  let hiddenTorrents = 0; // Store edition: torrent streams from user-added addons
  let filter = 'all';
  let langFilter = 'all'; // 'all', 'multi' or a language tag (see streamLangs)
  let sort = store.get('streamSort', 'best');
  let pending = true;
  $('#s-sort', side).value = sort;
  const mainWords = titleWords(meta.name);

  // "Audio: Hindi (12)" etc. Only languages some release actually names are listed,
  // the preferred one first, then the most common.
  const drawLangSelect = (files) => {
    const sel = $('#s-audio-filter', side);
    const counts = new Map();
    let multi = 0;
    for (const s of files) {
      const L = streamLangs(s);
      for (const t of L.tags) counts.set(t, (counts.get(t) || 0) + 1);
      if (L.multi) multi++;
    }
    const want = preferredAudio();
    const langs = [...counts.entries()].sort(([a, x], [b, y]) => sameLang(b, want) - sameLang(a, want) || (a === INDIAN) - (b === INDIAN) || y - x);
    sel.classList.toggle('hidden', !langs.length && !multi);
    if (langFilter !== 'all' && langFilter !== 'multi' && !counts.has(langFilter)) langFilter = 'all';
    const opts = [['all', `Audio: Any language`], ...(multi ? [['multi', `Audio: Multi audio (${multi})`]] : []),
      ...langs.map(([t, n]) => [t, `Audio: ${audioLangName(t)} (${n})`])];
    const html = opts.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; } // keeps an open list stable while streams arrive
    sel.value = langFilter;
  };

  const draw = () => {
    const files = streams.filter((s) => !isEmbed(s));
    const webs = streams.map((s, i) => [s, i]).filter(([s]) => isEmbed(s));
    drawLangSelect(files);
    const counts = {};
    files.filter((s) => matchesLang(s, langFilter)).forEach((s) => { const q = streamQuality(s); counts[q] = (counts[q] || 0) + 1; });
    const inLang = files.filter((s) => matchesLang(s, langFilter));
    const pills = ['all', ...QUALITIES, 'other'].filter((q) => q === 'all' || counts[q]);
    if (webs.length) pills.push('web');
    $('#s-filter', side).innerHTML = streams.length ? pills.map((q) => {
      const label = q === 'all' ? `All (${inLang.length})` : q === 'web' ? `Web players (${webs.length})` : `${q} (${counts[q]})`;
      return `<button class="pill ${q === filter ? 'active' : ''}" data-q="${q}" aria-pressed="${q === filter}">${label}</button>`;
    }).join('') : '';
    // Torrents/direct links are the main pick; fall back to a web player if that's all there is.
    // With an audio language chosen, Play sticks to releases in that language.
    const best = bestStream(inLang) || (langFilter === 'all' ? webs[0]?.[0] : null) || null;
    // Start peer discovery for the stream Play would use, before Play is pressed.
    if (best) warmStream(best);
    $('#s-best', side).disabled = !best;
    $('#s-count', side).textContent = streams.length ? `Or pick from ${inLang.length} streams${webs.length && langFilter === 'all' ? ` + ${webs.length} web players` : ''}` : 'Or pick a stream';
    if (best) {
      const bi = streamInfo(best);
      const q = bi.quality === 'other' ? 'SD' : bi.quality;
      const all = orderedLangs(best);
      const langs = all.slice(0, 2).map(audioLangName).join(' + ') + (all.length > 2 ? ` +${all.length - 2}` : '');
      $('#s-best-info', side).innerHTML = isEmbed(best)
        ? `No torrents found. Plays on <b>${esc(best.name.split('\n')[0])}</b> web player`
        : `Best match: <b>${esc(q)}</b>${langs ? ` · <b>${esc(langs)}</b>` : ''}${bi.sizeGB ? ` · ${bi.sizeGB.toFixed(1)} GB` : ''}${best.infoHash ? ` · ${bi.seeders} seeders` : ''} · ${esc(best._addon)}`;
    } else {
      $('#s-best-info', side).textContent = pending ? 'Finding the best stream…' : langFilter !== 'all' ? 'No streams in this audio language' : 'No streams available';
    }
    const shown = streams.map((s, i) => [s, i])
      .filter(([s]) => !isEmbed(s) && matchesLang(s, langFilter) && (filter === 'all' || streamQuality(s) === filter))
      .sort(([a], [b]) => SORTS[sort](a, b));
    // Web players get their own section at the bottom (or alone under the "Web players" filter).
    // They have no language information, so a language filter leaves them out.
    const webList = (filter === 'all' && langFilter === 'all') || filter === 'web' ? webs : [];
    const webSection = webList.length
      ? `<div class="section-title stream-section">Web players · if torrents are slow</div>${webList.map(([s, i]) => embedHtml(s, i)).join('')}`
      : '';
    $('#s-list', side).innerHTML = (filter === 'web' ? '' : shown.map(([s, i]) => streamHtml(s, i, s === best, langFilter)).join('')) + webSection +
      (pending ? (streams.length ? skStreamsHtml(2) + '<div class="sk-caption">Asking your addons for more streams…</div>' : skStreamsHtml(4)) : (!streams.length ? emptyHtml('📭', 'No streams found', 'Try another episode, or add more stream addons.', '<a class="btn small" href="#/addons">Manage addons</a>') : '')) +
      (hiddenTorrents ? `<div class="info-box">${hiddenTorrents} torrent stream${hiddenTorrents === 1 ? '' : 's'} hidden: torrent playback isn't available in the Microsoft Store edition.</div>` : '');
  };

  // A probe that finishes while the player is open should correct the badges here.
  redrawStreams = () => { if (token === renderToken && side.isConnected) draw(); };

  $('#s-sort', side).onchange = (e) => { sort = e.target.value; store.set('streamSort', sort); draw(); };
  // Picking a language filters the list and makes it the preferred audio language,
  // so Play, the ranking and the player's starting track all follow it. "Any" only
  // clears the filter; the preference stays (it is edited in Settings).
  $('#s-audio-filter', side).onchange = (e) => {
    langFilter = e.target.value;
    if (langFilter !== 'all' && langFilter !== 'multi' && langFilter !== INDIAN && langTag(settings.audioLang) !== langFilter) {
      settings.audioLang = langFilter;
      saveSettings();
    }
    filter = 'all';
    draw();
  };
  $('#s-best', side).onclick = () => {
    const best = bestStream(streams.filter((s) => !isEmbed(s) && matchesLang(s, langFilter))) || (langFilter === 'all' ? streams.find(isEmbed) : null);
    if (!best) return;
    if (isEmbed(best)) openWebPlayer(best, meta, video);
    else playStream({ meta, video, videoId: streamId, stream: best, videos, alternatives: streams });
  };

  // Hovering or focusing a row is a strong hint about what will be played next.
  const hoverWarm = (e) => {
    const btn = e.target.closest?.('.stream');
    if (!btn) return;
    const s = streams[Number(btn.dataset.idx)];
    if (s && !isEmbed(s)) warmStream(s);
  };
  side.addEventListener('pointerover', hoverWarm);
  side.addEventListener('focusin', hoverWarm);

  side.addEventListener('click', (e) => {
    const pill = e.target.closest('.pill');
    if (pill) { filter = pill.dataset.q; draw(); return; }
    const btn = e.target.closest('.stream');
    if (btn) {
      const s = streams[Number(btn.dataset.idx)];
      if (!s) return;
      if (isEmbed(s)) openWebPlayer(s, meta, video);
      else playStream({ meta, video, videoId: streamId, stream: s, videos, alternatives: streams });
    }
  });

  if (!activeAddons().some((a) => supports(a, 'stream', meta.type, streamId))) {
    pending = false;
    draw();
    busy($('#s-list', side), false);
    return;
  }

  fetchStreams(meta.type, streamId, (group) => {
    if (token !== renderToken) return;
    // Several addons can return the same torrent; keep the first copy of each.
    const seen = new Set(streams.map((s) => s.infoHash).filter(Boolean));
    if (STORE_EDITION) hiddenTorrents += group.filter((s) => s.infoHash).length;
    for (const s of group.filter(isPlayable)) {
      if (s.infoHash && seen.has(s.infoHash.toLowerCase())) continue;
      if (s.infoHash) seen.add(s.infoHash.toLowerCase());
      s._titleWords = mainWords; // "The French Dispatch" is not French audio
      streams.push(s);
    }
    draw();
  }).then(() => {
    if (token !== renderToken) return;
    pending = false;
    draw();
    busy($('#s-list', side), false);
  });
}

// ---------------------------------------------------------------------------
// Addons page
// ---------------------------------------------------------------------------
function addonCardHtml(a, installed) {
  const m = a.manifest || {};
  const logo = addonLogo(a);
  const resources = (m.resources || []).map((r) => (typeof r === 'string' ? r : r.name));
  const isCore = a.transportUrl === CINEMETA;
  return `<div class="addon">
    ${logo ? `<img class="addon-logo" src="${esc(logo)}" alt="">` : `<div class="addon-logo" aria-hidden="true">${esc((m.name || '?')[0])}</div>`}
    <div class="addon-main">
      <div class="addon-name">${installed ? `<span class="status-dot ${a.error ? 'off' : ''}" title="${a.error ? 'Not working' : 'Working'}"></span>` : ''}${esc(m.name || a.transportUrl)}${m.version ? `<small>v${esc(m.version)}</small>` : ''}</div>
      <div class="addon-desc">${esc(a.error ? 'Failed to load: ' + a.error : (m.description || a.description || ''))}</div>
      <div class="addon-types">${[...(m.types || []), ...resources].map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>
    </div>
    <div class="addon-actions">
      ${installed
        ? `${/^https:/i.test(a.transportUrl) ? `<button class="btn ghost small" data-share="${esc(a.transportUrl)}" title="Copy a fusionstream:// link others can click to install">Share</button>` : ''}
           ${a.manifest?.behaviorHints?.configurable ? `<button class="btn ghost small" data-configure="${esc(a.transportUrl)}">Configure</button>` : ''}
           ${isCore ? '' : `<button class="btn danger small" data-uninstall="${esc(a.transportUrl)}">Uninstall</button>`}`
        : `<button class="btn small" data-install="${esc(a.url)}">Install</button>`}
    </div>
  </div>`;
}

async function renderProviderList(data) {
  const box = $('#prov-list');
  if (!box) return;
  let info = data;
  try { info = info || await api.providers.info(); } catch (err) { busy(box, false); box.innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
  if (!$('#prov-list')) return; // navigated away
  busy(box, false);

  const src = info.source === 'github' ? 'GitHub' : info.source === 'bundled' ? 'bundled with the app' : 'none';
  const rows = info.providers.map((p) => `<div class="addon">
      <div class="addon-logo" aria-hidden="true">${p.type === 'embed' ? '▶' : '⇣'}</div>
      <div class="addon-main">
        <div class="addon-name">${esc(p.name)}<small>${p.type === 'embed' ? 'Web player' : 'Torrent source'}</small></div>
        <div class="addon-desc">${esc(p.description)}</div>
        <div class="addon-types">${p.types.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>
      </div>
      <label class="switch">
        <input type="checkbox" data-prov="${esc(p.id)}" ${p.enabled ? 'checked' : ''} aria-label="Enable ${esc(p.name)}">
        <span aria-hidden="true"></span>
      </label>
    </div>`).join('');

  box.innerHTML = `<div class="info-box">
      Version ${esc(info.version)} · loaded from ${esc(src)}${info.error ? ` · last update failed: ${esc(info.error)}` : ''}.
      Providers come from the <a href="#" id="prov-repo">providers folder on GitHub</a>.
      Web players open in a separate window with ads and popups blocked where possible.
    </div>` + (rows || emptyHtml('🧩', 'No providers', 'Click "Check for updates" to download them.'));

  $('#prov-repo', box)?.addEventListener('click', (e) => { e.preventDefault(); api.openExternal(info.repo); });
  $$('[data-prov]', box).forEach((cb) => {
    cb.onchange = async () => {
      const map = store.get('providerOverrides', {});
      map[cb.dataset.prov] = cb.checked;
      store.set('providerOverrides', map);
      await api.providers.setOverrides(map).catch(() => {});
    };
  });
}

// One row in the Addon Store list.
function storeCardHtml(x) {
  const installed = isInstalledUrl(x.url);
  const logo = safeUrl(x.logo) || (x.builtin ? 'assets/logo-mark-256.png' : '');
  return `<div class="addon">
    ${logo ? `<img class="addon-logo" src="${esc(logo)}" alt="">` : `<div class="addon-logo" aria-hidden="true">${esc(x.name[0])}</div>`}
    <div class="addon-main">
      <div class="addon-name">${esc(x.name)}${x.builtin ? '<small>Built in</small>' : ''}</div>
      <div class="addon-desc">${esc(x.description || '')}</div>
      ${x.thirdParty ? '<div class="addon-types"><span class="badge third">Third-party · not made by FusionStream</span></div>' : ''}
    </div>
    <div class="addon-actions">
      ${installed
        ? '<button class="btn small installed" disabled>✓ Installed</button>'
        : `<button class="btn small" data-store-install="${esc(x.id)}">Install</button>`}
    </div>
  </div>`;
}

function packHtml(p, cat) {
  const items = p.addons.map((id) => cat.addons.find((a) => a.id === id)).filter(Boolean);
  const missing = items.filter((a) => !isInstalledUrl(a.url));
  return `<div class="pack">
    <h3>${esc(p.name)}</h3>
    <p>${esc(p.description || '')}</p>
    <div class="pack-list">${items.map((a) => esc(a.name)).join(' · ')}</div>
    ${missing.length
      ? `<button class="btn" data-pack="${esc(p.id)}">Install ${missing.length === items.length ? 'all' : `${missing.length} missing`}</button>`
      : '<button class="btn installed" disabled>✓ All installed</button>'}
  </div>`;
}

async function installPack(id, btn) {
  const cat = await loadAddonCatalog();
  const pack = cat.packs.find((p) => p.id === id);
  if (!pack) return;
  const urls = pack.addons.map((aid) => cat.addons.find((a) => a.id === aid)?.url).filter(Boolean);
  if (btn) btn.disabled = true;
  const res = await installMany(urls, (done, total) => { if (btn) btn.textContent = `Installing ${done}/${total}…`; });
  toast(res.failed.length ? `Installed ${res.ok} of ${urls.length}. ${res.failed.length} failed.` : `${pack.name} installed`, Boolean(res.failed.length));
}

let addonsTab = 'installed';

function renderAddons(tab = addonsTab) {
  addonsTab = tab;
  const tabs = [['installed', `Installed (${addons.length})`], ['store', 'Addon Store'], ['link', 'Install from link']];

  view.innerHTML = `<h1>Addons</h1>
    <p class="page-sub">Addons add catalogs, information, streams and subtitles to FusionStream.</p>
    <div class="tabs store-tabs" role="tablist" aria-label="Addons">
      ${tabs.map(([id, label]) => `<button class="tab ${id === tab ? 'active' : ''}" role="tab" aria-selected="${id === tab}" data-addons-tab="${id}">${esc(label)}</button>`).join('')}
    </div>
    <div id="addons-body"></div>`;

  $$('[data-addons-tab]').forEach((b) => { b.onclick = () => renderAddons(b.dataset.addonsTab); });
  const body = $('#addons-body');

  if (tab === 'store') {
    body.innerHTML = '<div class="section-title">Quick install</div>' + skPacksHtml(3) + '<div class="section-title">Addons</div>' + skAddonCardsHtml(6);
    busy(body, true);
    loadAddonCatalog().then((cat) => {
      if (addonsTab !== 'store' || !$('#addons-body')) return;
      busy('#addons-body', false);
      const groups = (cat.categories || []).map((c) => [c, cat.addons.filter((a) => a.category === c.id)]).filter(([, l]) => l.length);
      const other = cat.addons.filter((a) => !(cat.categories || []).some((c) => c.id === a.category));
      if (other.length) groups.push([{ name: 'More' }, other]);
      $('#addons-body').innerHTML =
        (cat.packs.length ? `<div class="section-title">Quick install</div><div class="packs">${cat.packs.map((p) => packHtml(p, cat)).join('')}</div>` : '') +
        groups.map(([c, list]) => `<div class="section-title">${esc(c.name)}</div><div class="addon-list">${list.map(storeCardHtml).join('')}</div>`).join('') +
        `<div class="section-title">About addons</div>
         <div class="info-box">FusionStream does not host videos. Addons marked third-party are made and run by others.
           Only use content you have the right to watch.</div>`;
    });
  } else if (tab === 'link') {
    body.innerHTML = `
      <form class="addon-tools" id="addon-form">
        <label class="sr-only" for="addon-url">Addon link</label>
        <input id="addon-url" class="input" placeholder="Paste addon link (https://…/manifest.json or fusionstream://…)" autocomplete="off" />
        <button class="btn" type="submit">Install</button>
      </form>
      <div class="info-box">Got an addon link from a website? Paste it here. Links starting with <b>fusionstream://</b>
        open FusionStream automatically when clicked in your browser.</div>`;
  } else {
    body.innerHTML = `<div class="addon-list">${addons.map((a) => addonCardHtml(a, true)).join('') || emptyHtml('🧩', 'No addons installed', 'Open the Addon Store to add some.', '<button class="btn" data-addons-tab-go="store">Open Addon Store</button>')}</div>
    ${STORE_EDITION ? `<div class="section-title">About addons</div>
    <div class="info-box">FusionStream does not include or host any videos. Addons are made by third parties.
      Only install addons from sources you trust, and only use content you have the right to watch.</div>` : `
    <div class="section-title providers-head">
      <span>FusionStream providers</span>
      <button id="prov-update" class="btn ghost small">Check for updates</button>
    </div>
    <div id="prov-list" class="addon-list" aria-busy="true">${skAddonCardsHtml(3)}</div>
    <div class="section-title">Torrentio configuration</div>
    <div class="info-box">To pick providers, quality filters or a debrid service, open Torrentio's configure page,
      then click "Copy link" there and paste it under "Install from link". It replaces the default Torrentio install.</div>`}`;
  }

  if (!STORE_EDITION && tab === 'installed') renderProviderList();
  $('#prov-update')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      const res = await api.providers.update();
      if (res.error) toast(`Update failed: ${res.error}`, true);
      else toast(res.updated ? `Providers updated to v${res.version}` : 'Providers are up to date');
      renderProviderList(res);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Check for updates';
    }
  });

  const form = $('#addon-form');
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    const value = $('#addon-url').value.trim();
    if (!value) return;
    try {
      // Same confirmation as clicking a link, so users see what they're adding.
      await confirmInstall(linkToManifestUrl(value));
    } catch (err) {
      toast(err.message, true);
    }
  };

  view.onclick = async (e) => {
    const go = e.target.closest('[data-addons-tab-go]');
    if (go) { renderAddons(go.dataset.addonsTabGo); return; }
    const storeBtn = e.target.closest('[data-store-install]');
    if (storeBtn) {
      const cat = await loadAddonCatalog();
      const x = cat.addons.find((a) => a.id === storeBtn.dataset.storeInstall);
      if (!x) return;
      storeBtn.disabled = true;
      storeBtn.textContent = 'Installing…';
      try { toast(`Installed ${(await installAddon(x.url)).name}`); } catch (err) { toast(err.message, true); }
      renderAddons('store');
      return;
    }
    const packBtn = e.target.closest('[data-pack]');
    if (packBtn) {
      await installPack(packBtn.dataset.pack, packBtn);
      renderAddons('store');
      return;
    }
    const inst = e.target.closest('[data-install]');
    const uninst = e.target.closest('[data-uninstall]');
    const conf = e.target.closest('[data-configure]');
    if (inst) {
      inst.disabled = true;
      try { toast(`Installed ${(await installAddon(inst.dataset.install)).name}`); }
      catch (err) { toast(err.message, true); }
      renderAddons();
    } else if (uninst) {
      uninstallAddon(uninst.dataset.uninstall);
      renderAddons();
    } else if (e.target.closest('[data-share]')) {
      const link = installLinkFor(e.target.closest('[data-share]').dataset.share);
      navigator.clipboard.writeText(link).then(() => toast('Install link copied')).catch(() => toast(link));
    } else if (conf && /^https?:/i.test(conf.dataset.configure)) {
      api.openExternal(conf.dataset.configure.replace(/manifest\.json$/i, 'configure'));
    }
  };
}

// ---------------------------------------------------------------------------
// Install links & confirmation dialog
// ---------------------------------------------------------------------------
// Accepts https://…/manifest.json, fusionstream://install?url=…, fusionstream://host/…, stremio://host/…
function linkToManifestUrl(input) {
  const v = String(input || '').trim();
  const m = v.match(/^fusionstream:\/\/(?:install|addon)\/?\?(.*)$/i);
  if (m) {
    const url = new URLSearchParams(m[1]).get('url');
    if (!url) throw new Error('This install link has no addon URL.');
    return normalizeAddonUrl(url);
  }
  if (/^fusionstream:\/\//i.test(v)) return normalizeAddonUrl('https://' + v.slice('fusionstream://'.length));
  return normalizeAddonUrl(v);
}

// A shareable one-click link for an addon (put this behind an "Install" button on your website).
const installLinkFor = (manifestUrl) => `fusionstream://install?url=${encodeURIComponent(manifestUrl)}`;

let installBusy = false;

async function confirmInstall(manifestUrl) {
  if (installBusy) return;
  installBusy = true;
  const dlg = $('#install-dialog');
  try {
    if (!manifestUrl) throw new Error('Invalid addon link.');
    if (isInstalledUrl(manifestUrl)) { toast('That addon is already installed'); return; }
    toast('Loading addon…');
    const m = await fetchManifest(manifestUrl);
    const resources = (m.resources || []).map((r) => (typeof r === 'string' ? r : r.name));

    $('#install-title').textContent = `Install ${m.name}?`;
    $('#install-sub').textContent = m.version ? `Version ${m.version}` : '';
    $('#install-desc').textContent = m.description || '';
    $('#install-types').innerHTML = [...(m.types || []), ...resources].map((t) => `<span class="chip">${esc(t)}</span>`).join('');
    $('#install-url').textContent = manifestUrl;
    const logoEl = $('#install-logo');
    logoEl.classList.remove('is-broken');
    logoEl.src = safeUrl(m.logo) || 'assets/logo-mark-256.png';
    const warn = $('#install-warn');
    const official = (addonCatalog?.addons || []).some((a) => a.url === manifestUrl && !a.thirdParty);
    warn.classList.toggle('hidden', official);
    warn.textContent = 'This addon is made by a third party, not FusionStream. Only install addons you trust, and only watch content you have the right to.';

    dlg.returnValue = '';
    dlg.showModal();
    $('#install-ok').focus();
    const choice = await new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue), { once: true }));
    if (choice !== 'install') return;

    await installAddon(manifestUrl);
    toast(`Installed ${m.name}`);
    if (location.hash.startsWith('#/addons')) renderAddons(); else route();
  } catch (err) {
    toast(`Couldn't install addon: ${err.message}`, true);
  } finally {
    installBusy = false;
  }
}

// ---------------------------------------------------------------------------
// First-run setup (auto-install)
// ---------------------------------------------------------------------------
async function renderWelcome(token) {
  view.innerHTML = `<div class="welcome">
    <div class="welcome-logo"><img src="assets/logo-mark.png" alt=""></div>
    <h1>Welcome to Fusion<span class="text-brand">Stream</span></h1>
    <p>One click installs everything you need: catalogs, information, subtitles and streams. You can add or remove addons any time from the Addons page.</p>
    <ol class="welcome-steps"><li><span>1</span>Set up FusionStream</li><li><span>2</span>Start watching</li></ol>
    <div class="welcome-cta">
      <button class="btn big" id="w-install">Install everything</button>
      <div class="welcome-note muted" id="w-note">Checking what to install…</div>
    </div>
    <div class="welcome-progress hidden" id="w-progress" aria-hidden="true"><div></div></div>
    <div id="w-status" class="muted" role="status" aria-live="polite"></div>
    <div class="actions welcome-actions hidden" id="w-retry"></div>
    <div class="section-title">Or install a single pack</div>
    <div class="packs" id="w-packs" aria-busy="true">${skPacksHtml(3)}</div>
    <button class="btn ghost" id="w-skip">Skip for now</button>
  </div>`;

  // Setup is recorded even when skipped, so first run never comes back.
  const finish = () => {
    store.set('setupDone', true);
    if (!store.get(TOUR_SEEN, false)) pendingTour = true;
    location.hash = '#/board';
  };
  $('#w-skip').onclick = finish;

  const cat = await loadAddonCatalog();
  if (token !== renderToken) return;
  busy('#w-packs', false);
  $('#w-packs').innerHTML = cat.packs.map((p) => packHtml(p, cat)).join('') || emptyHtml('🧩', 'No packs available', 'Continue to the app and add addons from the Addon Store.');

  const bar = $('#w-progress');
  const status = $('#w-status');
  const retry = $('#w-retry');
  const installBtn = $('#w-install');
  const all = recommendedUrls(cat);
  $('#w-note').textContent = all.length
    ? `Installs ${all.length} addon${all.length === 1 ? '' : 's'}: ${all.map((u) => addonLabel(u, cat)).join(', ')}.`
    : 'Nothing to install right now. Continue and add addons later from the Addon Store.';
  installBtn.disabled = !all.length;

  // Shared by "Install everything" and the packs. Partial failure is reported and retryable;
  // the buttons are always handed back to the user.
  async function runSetup(urls, btn, label) {
    retry.classList.add('hidden');
    retry.innerHTML = '';
    bar.classList.remove('hidden');
    const locked = $$('#w-install, [data-pack]');
    locked.forEach((b) => { b.disabled = true; });
    const res = await installMany(urls, (done, total) => {
      bar.firstElementChild.style.width = `${Math.round((done / total) * 100)}%`;
      status.textContent = `Installing ${done}/${total}…`;
      if (btn) btn.textContent = `Installing ${done}/${total}…`;
    });
    if (token !== renderToken) return;
    locked.forEach((b) => { b.disabled = false; });
    if (btn) btn.textContent = label;
    if (!res.failed.length) {
      status.textContent = 'All set. Opening FusionStream…';
      setTimeout(() => { if (token === renderToken) finish(); }, 700);
      return;
    }
    status.textContent = `Installed ${res.ok} of ${urls.length}. ${res.failed.length} couldn't be reached: ${res.failed.map((u) => addonLabel(u, cat)).join(', ')}.`;
    retry.innerHTML = '<button class="btn" data-w-retry="1">Retry the ones that failed</button><button class="btn ghost" data-w-continue="1">Continue anyway</button>';
    retry.classList.remove('hidden');
    $('[data-w-retry]', retry).onclick = () => runSetup(res.failed, null, label);
    $('[data-w-continue]', retry).onclick = finish;
  }

  installBtn.onclick = () => runSetup(all, installBtn, 'Install everything');

  view.onclick = (e) => {
    const btn = e.target.closest('[data-pack]');
    if (!btn) return;
    const pack = cat.packs.find((p) => p.id === btn.dataset.pack);
    if (!pack) return;
    const urls = pack.addons.map((id) => cat.addons.find((a) => a.id === id)?.url).filter(Boolean);
    if (urls.length) runSetup(urls, btn, btn.textContent);
  };
}

// ---------------------------------------------------------------------------
// Guided walkthrough: runs once after first-run setup, replayable from Settings.
// Skippable on every step, Esc closes it, focus is trapped while open and
// restored on close. A step whose highlight target is missing just shows the card.
// ---------------------------------------------------------------------------
const TOUR_SEEN = 'tourSeen';
let pendingTour = false;
let tour = null; // { el, steps, i, prevFocus, onKey, onResize }

function tourSteps() {
  return [
    {
      title: 'A quick tour',
      body: 'FusionStream is a media centre: everything you can watch comes from the addons you install. This takes about a minute, and you can skip it at any time.'
    },
    {
      title: 'Home and Discover',
      target: '.nav-item[data-route="board"]',
      body: 'Home shows a featured banner, what you are part-way through, and a row for every catalog your addons provide. Discover is the same catalogs with type and genre filters.'
    },
    {
      title: 'Search',
      target: '#search-input',
      body: 'Type a film or series name and press Enter. Every addon that supports search answers, and the results are grouped by where they came from.'
    },
    {
      title: 'Open a title, pick a stream',
      body: STORE_EDITION
        ? 'Opening a title shows its details and the streams your addons found. The "Best match" card at the top is the one FusionStream would choose for you: the highest quality source that looks most reliable. Click it to play, or pick any other stream from the list.'
        : 'Opening a title shows its details and the streams your addons found. The "Best match" card at the top is the one FusionStream would choose for you: it ranks streams by quality and, for torrents, by how many people are sharing them. Click it to play, or pick any other stream from the list.'
    },
    {
      title: 'Addons and the Addon Store',
      target: '.nav-item[data-route="addons"]',
      body: STORE_EDITION
        ? 'The Addons page lists what you have installed. Its Addon Store tab has one-click packs plus individual addons for catalogs, information and subtitles.'
        : 'The Addons page lists what you have installed and the built-in FusionStream providers. Its Addon Store tab has one-click packs and individual addons, and you can paste an addon link from a website.'
    },
    {
      title: 'Settings',
      target: '.nav-item[data-route="settings"]',
      body: 'Choose your subtitle language, point FusionStream at VLC, clear your watch history, and replay this walkthrough whenever you like.'
    },
    {
      title: 'If a file will not play',
      body: 'Some files carry Dolby or DTS sound, which the built-in player cannot decode. FusionStream converts those to stereo by itself, so you should just hear sound. For video it cannot decode, such as some HEVC, the player offers "Open in VLC", which hands the same stream to VLC.'
    }
  ];
}

function placeTour() {
  if (!tour) return;
  const { el, steps, i } = tour;
  const spot = $('.tour-spot', el);
  const card = $('.tour-card', el);
  card.style.left = '';
  card.style.top = '';
  el.classList.remove('is-anchored');
  const target = steps[i].target ? $(steps[i].target) : null;
  const r = target?.getBoundingClientRect();
  // A target that is missing, hidden or off-screen simply gets no highlight.
  const shown = Boolean(r && r.width > 4 && r.height > 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth);
  el.classList.toggle('has-spot', shown);
  spot.classList.toggle('hidden', !shown);
  if (!shown) return;
  const pad = 8;
  spot.style.left = `${r.left - pad}px`;
  spot.style.top = `${r.top - pad}px`;
  spot.style.width = `${r.width + pad * 2}px`;
  spot.style.height = `${r.height + pad * 2}px`;
  if (innerWidth <= 719) return; // narrow: the card is a bottom sheet, set in CSS
  const cw = card.offsetWidth;
  const ch = card.offsetHeight;
  const gap = 18;
  let top = r.bottom + gap;
  if (top + ch > innerHeight - 16) top = r.top - gap - ch;
  if (top < 16) top = Math.max(16, (innerHeight - ch) / 2);
  let left = r.left + r.width / 2 - cw / 2;
  left = Math.min(Math.max(16, left), Math.max(16, innerWidth - cw - 16));
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
  el.classList.add('is-anchored');
}

function drawTour() {
  if (!tour) return;
  const { el, steps, i } = tour;
  const s = steps[i];
  const indicator = `Step ${i + 1} of ${steps.length}`;
  $('#tour-step', el).textContent = indicator;
  $('#tour-title', el).textContent = s.title;
  $('#tour-body', el).textContent = s.body;
  $('[data-tour="back"]', el).disabled = i === 0;
  const next = $('[data-tour="next"]', el);
  next.textContent = i === steps.length - 1 ? 'Done' : 'Next';
  $('#tour-live', el).textContent = `${indicator}: ${s.title}`;
  placeTour();
  // Keep focus inside, even when Back just became disabled.
  const active = document.activeElement;
  if (!el.contains(active) || (active instanceof HTMLButtonElement && active.disabled)) next.focus();
}

function endTour() {
  if (!tour) return;
  const { el, prevFocus, onKey, onResize } = tour;
  tour = null;
  store.set(TOUR_SEEN, true);
  document.removeEventListener('keydown', onKey, true);
  window.removeEventListener('resize', onResize);
  el.remove();
  // Back where the user was. `document.body` means nothing was focused (the tour
  // opened itself after setup), and body can't take focus, so land on the page.
  if (prevFocus instanceof HTMLElement && prevFocus !== document.body && document.contains(prevFocus)) prevFocus.focus();
  else view.focus();
}

function startTour() {
  if (tour) return;
  const el = document.createElement('div');
  el.className = 'tour';
  el.innerHTML = `<div class="tour-spot hidden" aria-hidden="true"></div>
    <div class="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-body" tabindex="-1">
      <div class="tour-step" id="tour-step"></div>
      <h2 class="tour-title" id="tour-title"></h2>
      <p class="tour-body" id="tour-body"></p>
      <div class="tour-actions">
        <button class="btn ghost small" data-tour="skip">Skip</button>
        <span class="tour-gap"></span>
        <button class="btn ghost" data-tour="back">Back</button>
        <button class="btn" data-tour="next">Next</button>
      </div>
      <div class="sr-only" id="tour-live" role="status" aria-live="polite"></div>
    </div>`;
  const onKey = (e) => {
    if (!tour) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endTour(); return; }
    if (e.key !== 'Tab') return;
    const items = $$('button:not([disabled])', tour.el);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !tour.el.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !tour.el.contains(active))) { e.preventDefault(); first.focus(); }
  };
  const onResize = () => placeTour();
  tour = { el, steps: tourSteps(), i: 0, prevFocus: document.activeElement, onKey, onResize };
  document.body.appendChild(el);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tour]');
    if (!b || !tour) return;
    const act = b.dataset.tour;
    if (act === 'skip') { endTour(); return; }
    if (act === 'back') { tour.i = Math.max(0, tour.i - 1); drawTour(); return; }
    if (tour.i >= tour.steps.length - 1) { endTour(); return; }
    tour.i++;
    drawTour();
  });
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  drawTour();
  $('.tour-card', el).focus();
}

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------
const SUB_LANGS = [
  ['eng', 'English'], ['spa', 'Spanish'], ['fre', 'French'], ['ger', 'German'], ['ita', 'Italian'],
  ['por', 'Portuguese'], ['pob', 'Portuguese (BR)'], ['ara', 'Arabic'], ['hin', 'Hindi'], ['mal', 'Malayalam'],
  ['tam', 'Tamil'], ['jpn', 'Japanese'], ['kor', 'Korean'], ['chi', 'Chinese'], ['rus', 'Russian'], ['tur', 'Turkish']
];

// Preferred audio language (settings.audioLang). The player also sets it when a
// track is picked, with the file's own code ('hin'); langTag() reads both forms.
const AUDIO_LANGS = [
  ['', 'No preference (the file\'s default)'], ['en', 'English'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['te', 'Telugu'],
  ['ml', 'Malayalam'], ['kn', 'Kannada'], ['bn', 'Bengali'], ['mr', 'Marathi'], ['pa', 'Punjabi'], ['ur', 'Urdu'],
  ['es', 'Spanish'], ['es-419', 'Spanish (Latin America)'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'],
  ['pt', 'Portuguese'], ['pt-BR', 'Portuguese (Brazil)'], ['ru', 'Russian'], ['ja', 'Japanese'], ['ko', 'Korean'],
  ['zh', 'Chinese'], ['ar', 'Arabic'], ['tr', 'Turkish'], ['pl', 'Polish'], ['uk', 'Ukrainian'], ['nl', 'Dutch']
];

function audioLangOptionsHtml() {
  const current = langTag(settings.audioLang);
  const list = AUDIO_LANGS.slice();
  if (current && !list.some(([c]) => c === current)) list.push([current, langName(current) || current]);
  return list.map(([c, n]) => `<option value="${esc(c)}" ${c === current ? 'selected' : ''}>${esc(n)}</option>`).join('');
}

const setIcon = (d) => `<svg class="setting-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;

const FFMPEG_HELP_URL = 'https://ffmpeg.org/download.html';

// One line about whether the in-app audio fix can run on this machine.
function ffmpegStateHtml(tools) {
  if (tools?.error) return `<span class="text-warn">${esc(tools.error)}</span> Leave the field empty to search again.`;
  if (tools?.ffmpeg) {
    return `Using ffmpeg from ${esc(tools.source || 'auto-detect')}: <code>${esc(tools.ffmpeg)}</code>.
      ${tools.ffprobe ? 'Streams are checked for Dolby/DTS audio and "Fix audio" works in the player.' : '<span class="text-warn">ffprobe is missing next to it</span>, so codecs are guessed from the release title, but "Fix audio" still works.'}`;
  }
  return `<span class="text-warn">The copy of ffmpeg that ships with FusionStream could not be found.</span> Files with Dolby (AC3/EAC3/TrueHD) or DTS
    sound will play silently in the built-in player; use "Open in VLC" for those. Reinstalling FusionStream restores it, or point this field at your own
    <code>ffmpeg.exe</code> (or the folder holding it).`;
}

async function renderSettings() {
  const [info, tools] = await Promise.all([api.info().catch(() => ({})), refreshAudioTools()]);
  view.innerHTML = `<h1>Settings</h1>
    <p class="page-sub">Subtitles, playback and app data.</p>
    <div class="settings">
      <div class="setting">
        <div class="setting-title">${setIcon('M12 2 4 6v6c0 5 3.4 9.4 8 10 4.6-.6 8-5 8-10V6zm-1 14.5-3.5-3.5 1.4-1.4L11 13.7l4.1-4.1 1.4 1.4z')}Getting started</div>
        <div class="hint">A short walkthrough of how FusionStream works: browsing, search, picking a stream, addons and these settings.</div>
        <div class="actions"><button id="s-tour" class="btn ghost small">Show walkthrough again</button></div>
      </div>
      <div class="setting">
        <label for="s-lang">${setIcon('M4 5h16v14H4zm3 7h4v2H7zm6 0h4v2h-4zm-6-3h10v2H7z')}Preferred subtitle language</label>
        <select id="s-lang" class="select">${SUB_LANGS.map(([c, n]) => `<option value="${c}" ${c === settings.subLang ? 'selected' : ''}>${n}</option>`).join('')}</select>
        <label class="check"><input type="checkbox" id="s-auto" ${settings.autoSubs ? 'checked' : ''}> Turn subtitles on automatically</label>
      </div>
      <div class="setting">
        <label for="s-audio-lang">${setIcon('M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z')}Preferred audio language</label>
        <select id="s-audio-lang" class="select">${audioLangOptionsHtml()}</select>
        <div class="hint">A torrent only has the audio tracks it was released with, so other languages come from other releases. Streams in this language are ranked first and marked in the list, Play picks one when there is one, and multi-audio files start on this track. Picking a language in a stream list or in the player changes it too.</div>
      </div>
      <div class="setting">
        <label for="s-player">${setIcon('M8 5v14l11-7z')}External player (VLC) path</label>
        <input id="s-player" class="input" placeholder="Leave empty to auto-detect VLC" value="${esc(settings.playerPath)}" />
        <div class="hint">Used for files the built-in player can't decode (e.g. some MKV audio like AC3/DTS).</div>
      </div>
      <div class="setting">
        <label for="s-ffmpeg">${setIcon('M3 9v6h4l5 5V4L7 9zm16.1 1.5-1.4-1.4-2.1 2.1-2.1-2.1-1.4 1.4 2.1 2.1-2.1 2.1 1.4 1.4 2.1-2.1 2.1 2.1 1.4-1.4-2.1-2.1z')}Audio converter (optional)</label>
        <input id="s-ffmpeg" class="input" placeholder="Leave empty to use the ffmpeg included with FusionStream" value="${esc(settings.ffmpegPath)}" />
        <div class="hint" id="s-ffmpeg-state">${ffmpegStateHtml(tools)}</div>
        <div class="actions"><button id="s-ffmpeg-help" class="btn ghost small">About ffmpeg (LGPL)</button></div>
      </div>
      <div class="setting">
        <div class="setting-title">${setIcon('M12 3C7.6 3 4 4.3 4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6c0-1.7-3.6-3-8-3zm6 9c0 .6-2.4 1.8-6 1.8S6 12.6 6 12V9.3c1.5.8 3.7 1.2 6 1.2s4.5-.4 6-1.2z')}Data</div>
        <div class="actions">
          <button id="s-clear-progress" class="btn ghost small">Clear watch history</button>
          <button id="s-reset-addons" class="btn ghost small">Reset addons to defaults</button>
        </div>
        ${STORE_EDITION ? '' : `<div class="hint">Torrent cache: ${esc(info.cacheDir || '')} (cleared when the app closes)</div>`}
      </div>
      <div class="setting">
        <div class="setting-title">${setIcon('M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2zm0-8h-2V7h2z')}About</div>
        <div class="hint">FusionStream ${esc(info.version || '')}${STORE_EDITION ? ' · Microsoft Store edition' : ''}.
          FusionStream does not host any videos. Content comes from addons; you are responsible for what you watch and for complying with the laws in your country.
          ${STORE_EDITION ? '' : 'Torrent streaming shares data with other peers and exposes your IP address.'}</div>
        <div class="actions"><button id="s-privacy" class="btn ghost small">Privacy policy</button></div>
      </div>
    </div>`;

  $('#s-tour').onclick = () => startTour();
  $('#s-lang').onchange = (e) => { settings.subLang = e.target.value; saveSettings(); };
  $('#s-auto').onchange = (e) => { settings.autoSubs = e.target.checked; saveSettings(); };
  $('#s-audio-lang').onchange = (e) => { settings.audioLang = e.target.value; saveSettings(); };
  $('#s-player').onchange = (e) => { settings.playerPath = e.target.value.trim(); saveSettings(); };
  $('#s-ffmpeg').onchange = async (e) => {
    settings.ffmpegPath = e.target.value.trim();
    saveSettings();
    const t = await refreshAudioTools();
    const box = $('#s-ffmpeg-state');
    if (box) box.innerHTML = ffmpegStateHtml(t);
  };
  $('#s-ffmpeg-help').onclick = () => api.openExternal(FFMPEG_HELP_URL);
  $('#s-clear-progress').onclick = () => { progress.clear(); toast('Watch history cleared'); };
  $('#s-privacy').onclick = () => api.openExternal(PRIVACY_URL);
  $('#s-reset-addons').onclick = async () => {
    store.set('addons', null);
    await loadAddons();
    toast('Addons reset');
  };
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------
const player = {
  el: $('#player'),
  video: $('#video'),
  ctx: null,          // { meta, video, videoId, stream, videos }
  src: '',
  origSrc: '',        // the untouched stream URL (what VLC and the remux read)
  statsTimer: null,
  saveTimer: null,
  idleTimer: null,
  session: 0,
  torrent: null,      // { infoHash, size } while a torrent stream is playing
  // Audio fix state
  fix: null,          // { id, offset, duration } while playing the remuxed stream
  fixDuration: 0,     // real duration, kept because the remux reports none
  fixPending: false,
  fixAnnounced: false,
  fixWatchdog: null,  // fires if the remux never becomes playable
  audioProbe: null,   // ffprobe result for the current stream
  audioProbeState: '', // 'checking' | 'done' | 'failed'
  audioTrack: 0,      // ffprobe index of the track playing (or being converted)
  audioUserPicked: false, // the user chose a track, so the automatic pick stays out of the way
  audioShown: false,  // the silent-audio notice has fired for this stream
  audioTimer: null,
  // Subtitles: { status, groups, lang, version, cues, loading, offset, seq }
  subs: null,
  subTrack: null,     // the one TextTrack the cues are put on (lives as long as the element)
  lastSubLang: ''     // for "c": the language that was on before subtitles were turned off
};

// How much video ahead of the playhead counts as "buffered enough" for the bar.
const BUFFER_TARGET_SECONDS = 20;

// Progress of the buffer fill, 0-1, or null to hide the bar.
function setBuffer(ratio) {
  const bar = $('#p-buffer');
  if (!bar) return;
  if (ratio == null) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  bar.firstElementChild.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
}

function setStatus(text, { error = false, actions = [] } = {}) {
  const box = $('#p-status');
  if (text == null) { box.classList.add('hidden'); setBuffer(null); return; }
  box.classList.remove('hidden');
  box.classList.toggle('error', error);
  $('#p-status-text').textContent = text;
  const act = $('#p-status-actions');
  // Status refreshes every second; only rebuild buttons when they change so clicks aren't lost.
  const sig = actions.map((a) => a.label).join('|');
  if (act.dataset.sig === sig) return;
  act.dataset.sig = sig;
  act.innerHTML = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = 'btn small' + (a.ghost ? ' ghost' : '');
    b.textContent = a.label;
    b.onclick = a.onClick;
    act.appendChild(b);
  }
}

// Seconds of video already buffered ahead of the playhead.
function bufferedAhead() {
  const v = player.video;
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - v.currentTime;
  }
  return 0;
}

// Web players available for the title that's playing.
const webAlternatives = () => (player.ctx?.alternatives || []).filter(isEmbed);

function watchOnWeb() {
  const ctx = player.ctx;
  const web = webAlternatives()[0];
  if (!ctx || !web) return;
  saveProgress();
  const { meta, video } = ctx;
  closePlayer();
  openWebPlayer(web, meta, video);
}

// Actions offered when a stream stalls or fails: a faster torrent, a web player, or the list.
function fallbackActions() {
  const actions = [];
  if (nextAlternativeExists()) actions.push({ label: 'Switch to faster stream', onClick: switchToFasterStream });
  const web = webAlternatives()[0];
  if (web) actions.push({ label: `Watch on ${web.name.split('\n')[0]}`, ghost: actions.length > 0, onClick: watchOnWeb });
  actions.push({ label: 'Choose another stream', ghost: true, onClick: () => closePlayer() });
  return actions;
}

// After 12s of stalling, offer alternatives.
function stallActions(since) {
  if (Date.now() - since < 12000) return {};
  return { actions: fallbackActions() };
}

function nextVideo(ctx) {
  if (!ctx.video || !ctx.videos?.length) return null;
  const i = ctx.videos.findIndex((v) => v.id === ctx.video.id);
  return i >= 0 ? ctx.videos[i + 1] || null : null;
}

function saveProgress() {
  const { ctx } = player;
  const time = playTime();
  const duration = playDuration();
  if (!ctx || !duration || !Number.isFinite(duration) || time < 5) return;
  progress.save({
    videoId: ctx.videoId,
    metaId: ctx.meta.id,
    type: ctx.meta.type,
    name: ctx.meta.name,
    poster: ctx.meta.poster,
    episodeLabel: ctx.video?.season != null ? `S${ctx.video.season}E${ctx.video.episode}` : '',
    time,
    duration
  });
}

function openExternalPlayer() {
  // Always hand VLC the original stream, never our remux pipe.
  const url = player.origSrc || player.src;
  if (!url) return;
  api.openInPlayer(url, settings.playerPath)
    .then(() => { player.video.pause(); toast('Opened in external player'); })
    .catch((err) => toast(err.message, true));
}

// ---------------------------------------------------------------------------
// Silent audio: detection, notice and the in-app fix
//
// Chromium drops Dolby/DTS audio without firing an error, so nothing in the
// media events tells us the file is silent. What does tell us is
// `webkitAudioDecodedByteCount`: it stays at exactly 0 when no audio frame was
// ever decoded, and it rises even for a track that is silent on purpose. So a
// zero counter while the picture is genuinely advancing means undecodable audio.
// ---------------------------------------------------------------------------

// How many seconds of real, advancing playback we require before trusting the counter.
const SILENT_CONFIRM_SECONDS = 4;

// The position the user sees. While the remux is playing, the element restarts at
// 0 from the offset ffmpeg was told to seek to, so the timeline is virtual.
const playTime = () => (player.fix ? player.fix.offset + (player.video.currentTime || 0) : player.video.currentTime);
const playDuration = () => {
  if (player.fix) return player.fix.duration;
  return Number.isFinite(player.video.duration) ? player.video.duration : 0;
};

function setAudioNotice(text, actions = []) {
  const box = $('#p-audio');
  if (text == null) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  $('#p-audio-text').textContent = text;
  const act = $('#p-audio-actions');
  act.innerHTML = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = 'btn small' + (a.ghost ? ' ghost' : '');
    b.textContent = a.label;
    b.onclick = a.onClick;
    act.appendChild(b);
  }
}

// Asks the main process for the real codec. Fire-and-forget: playback never waits
// for it, and a missing or failing ffprobe just leaves the title-based guess in place.
async function probeStreamAudio(session) {
  const url = player.origSrc;
  const stream = player.ctx?.stream;
  if (!url) return;
  player.audioProbeState = 'checking';
  renderMediaPanel();
  // A torrent that is still finding peers can make the first read time out; one
  // retry, by which time the player has usually pulled in the file's header.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const probe = await api.audio.probe(url, settings.ffmpegPath);
      if (session !== player.session) return;
      player.audioProbeState = probe?.available ? 'done' : 'failed';
      if (!probe?.available) break;
      player.audioProbe = probe;
      const key = stream && streamKey(stream);
      if (key) { audioProbes.set(key, probe); redrawStreams?.(); }
      // Plays the remembered language or the file's default track. When that track
      // is Dolby/DTS this starts the conversion right away, instead of letting the
      // user sit through silence first.
      pickStartingAudio();
      renderMediaPanel();
      return;
    } catch (err) {
      if (session !== player.session) return;
      console.warn(`[audio] probe attempt ${attempt + 1} failed:`, err.message);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 4000));
      if (session !== player.session) return;
    }
  }
  // Without ffprobe the panel still lists the tracks Chromium found on its own.
  player.audioProbeState = 'failed';
  renderMediaPanel();
}

// Watches for a video that is clearly progressing while no audio byte was ever decoded.
function watchForSilentAudio(session) {
  clearInterval(player.audioTimer);
  const v = player.video;
  // Not a Chromium build with the counter: no detection rather than a wrong guess.
  if (typeof v.webkitAudioDecodedByteCount !== 'number') return;
  let lastTime = -1;
  let advancing = 0;
  player.audioTimer = setInterval(() => {
    if (session !== player.session) return;
    // Playing the remux already, or the user has been told: nothing left to detect.
    if (player.fix || player.fixPending || player.audioShown) return;
    const idle = v.paused || v.seeking || v.readyState < 3 || v.muted || v.volume === 0 || v.currentTime <= 0.5;
    const moved = v.currentTime > lastTime + 0.05;
    lastTime = v.currentTime;
    if (idle || !moved) { advancing = 0; return; } // buffering or stopped: start over
    advancing += 1;
    if (advancing < SILENT_CONFIRM_SECONDS) return;
    if (v.webkitAudioDecodedByteCount > 0) { clearInterval(player.audioTimer); return; } // sound is fine
    // Nothing was decoded: repair it silently if we can, otherwise explain.
    if (!autoFixAudio()) showSilentAudioNotice();
  }, 1000);
}

// Starts the repair without asking. ffmpeg ships with the app, so the normal path
// is that the user just gets sound. Returns false when there is nothing to repair
// (no audio track) or no usable ffmpeg, in which case the caller explains instead.
function autoFixAudio() {
  if (player.fix || player.fixPending) return true; // already on it
  const probe = player.audioProbe;
  if (probe?.available && probe.hasAudio === false) return false; // genuinely silent file
  if (!audioFixReady) return false;
  clearInterval(player.audioTimer);
  player.audioShown = true;
  startAudioFix();
  return true;
}

function showSilentAudioNotice() {
  player.audioShown = true;
  clearInterval(player.audioTimer);
  const probe = player.audioProbe;
  const noTrack = probe?.available && !probe.hasAudio;
  const codec = probe?.available && probe.hasAudio ? (probe.codec || '').replace(/_/g, ' ').toUpperCase() : '';

  let text;
  if (noTrack) text = 'This file has no audio track at all, so there is nothing to play. The picture is unaffected.';
  else if (codec) text = `No sound: this file's audio is ${codec}${probe.channels ? ` ${probe.channels}ch` : ''}, which the built-in player cannot decode. The picture is unaffected.`;
  else text = 'No sound: the built-in player could not decode this file\'s audio. Dolby (AC3/EAC3/TrueHD) and DTS are not supported, and a missing audio track looks the same from here. The picture is unaffected.';

  const actions = [];
  if (!noTrack) {
    if (audioFixReady) actions.push({ label: 'Fix audio', onClick: () => startAudioFix() });
    actions.push({ label: 'Open in VLC', ghost: actions.length > 0, onClick: openExternalPlayer });
    if (!audioFixReady) actions.push({ label: 'Open Settings', ghost: true, onClick: () => { closePlayer(); location.hash = '#/settings'; } });
    actions.push({ label: 'Pick another stream', ghost: true, onClick: () => closePlayer() });
  }
  actions.push({ label: 'Dismiss', ghost: true, onClick: () => setAudioNotice(null) });
  setAudioNotice(text, actions);
}

// Switches the element over to an ffmpeg remux that keeps the video untouched and
// re-encodes only the audio to stereo AAC. `offset` is the position to start from:
// the stream is not seekable, so every seek restarts the job from the new offset.
async function startAudioFix(offset = playTime(), track = player.audioTrack || 0) {
  const session = player.session;
  const v = player.video;
  if (!player.origSrc) return;

  player.audioTrack = track;
  const at = Math.max(0, offset || 0);
  const duration = player.fixDuration || playDuration() || 0;
  const previous = player.fix?.id;
  clearInterval(player.audioTimer); // the remux is the answer; stop looking for silence
  player.fixPending = true;
  setAudioNotice(at > 1 ? `Converting the audio from ${fmtTime(at)}… this takes a few seconds.` : 'Converting the audio to stereo AAC… this takes a few seconds.', []);
  // ffmpeg can be slow to produce its first fragment on a torrent that is still
  // filling up, and a remux that never plays would otherwise leave the user
  // looking at "Converting…" with nothing to press.
  clearTimeout(player.fixWatchdog);
  player.fixWatchdog = setTimeout(() => {
    if (session !== player.session || !player.fixPending) return;
    setAudioNotice('The audio conversion has not produced anything playable yet. The source may be too slow, or ffmpeg may not be able to read it.', [
      { label: 'Open in VLC', onClick: openExternalPlayer },
      { label: 'Try again', ghost: true, onClick: () => startAudioFix(at) },
      { label: 'Pick another stream', ghost: true, onClick: () => closePlayer() }
    ]);
  }, 30000);

  try {
    const job = await api.audio.fixStart({ url: player.origSrc, offset: at, track, ffmpegPath: settings.ffmpegPath });
    if (session !== player.session) { api.audio.fixStop(job.id).catch(() => {}); return; }
    if (previous) api.audio.fixStop(previous).catch(() => {});
    // The video is copied, not re-encoded, so playback can only resume at a keyframe.
    // `startedAt` is the one ffmpeg actually used, which keeps the clock honest.
    player.fix = { id: job.id, offset: Number.isFinite(job.startedAt) ? job.startedAt : at, duration };
    player.fixDuration = duration;
    syncSubtitleCues(); // the remux clock starts at 0 from fix.offset
    player.src = job.url;
    v.src = job.url;
    v.load();
    await v.play().catch(() => {});
  } catch (err) {
    if (session !== player.session) return;
    player.fixPending = false;
    clearTimeout(player.fixWatchdog);
    setAudioNotice(`Could not fix the audio: ${err.message}`, [
      { label: 'Open in VLC', onClick: openExternalPlayer },
      { label: 'Pick another stream', ghost: true, onClick: () => closePlayer() },
      { label: 'Dismiss', ghost: true, onClick: () => setAudioNotice(null) }
    ]);
  }
}

// Seeking a remux means restarting ffmpeg at the new offset; coalesce rapid input.
let fixSeekTimer = null;
function seekFixed(target) {
  const dur = playDuration();
  const at = Math.max(0, dur ? Math.min(target, Math.max(0, dur - 2)) : target);
  player.fix.offset = at;
  player.video.pause();
  $('#p-time').textContent = fmtTime(at);
  clearTimeout(fixSeekTimer);
  setAudioNotice(`Moving to ${fmtTime(at)}… the converter restarts from there.`, []);
  fixSeekTimer = setTimeout(() => startAudioFix(at), 300);
}

// Single entry point for every seek, so the non-seekable remux is handled apart.
function seekTo(target) {
  if (player.fix) { seekFixed(target); return; }
  const dur = playDuration();
  player.video.currentTime = Math.max(0, dur ? Math.min(target, dur) : target);
}

function stopAudioFix() {
  clearInterval(player.audioTimer);
  clearTimeout(fixSeekTimer);
  clearTimeout(player.fixWatchdog);
  const id = player.fix?.id;
  const wasFixed = Boolean(player.fix);
  player.fix = null;
  player.fixPending = false;
  player.fixDuration = 0;
  setAudioNotice(null);
  if (wasFixed) syncSubtitleCues(); // back on the file's own clock
  api.audio.fixStop(id).catch(() => {});
}

// ---------------------------------------------------------------------------
// Audio & subtitles panel
//
// One "Audio & subtitles" button in the control bar opens a panel with two
// lists. Audio tracks come from two places:
//  - the element itself (video.audioTracks, enabled by the AudioVideoTracks
//    switch in main.js). It is there as soon as metadata loads and switches
//    instantly, but Chromium lists only the tracks it can decode, in file
//    order, and ignores the MKV "default" flag.
//  - ffprobe, which also sees Dolby/DTS tracks and knows codec, channels, title
//    and the default flag. Those tracks play through the ffmpeg remux.
// Subtitles are grouped by language. A language with several versions gets a
// version stepper, because the first file is not always in sync with the video.
// ---------------------------------------------------------------------------

const LANG_NAMES = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
// Language codes used by OpenSubtitles that are not ISO 639.
const LANG_ALIASES = { pob: 'pt-BR', zht: 'zh-Hant', zhs: 'zh-Hans', spn: 'es-ES', spl: 'es-419', ea: 'es-419', mne: 'cnr' };

// BCP 47 tag for an addon or container language code ('eng' -> 'en', 'pob' -> 'pt-BR'); '' when unknown.
function langTag(code) {
  const c = String(code || '').trim().toLowerCase().replace(/_/g, '-');
  if (!c || ['und', 'unk', 'mul', 'zxx', 'mis'].includes(c)) return '';
  try { return Intl.getCanonicalLocales(LANG_ALIASES[c] || c)[0] || ''; } catch { return ''; }
}

// Names people search for, where CLDR's English name differs.
const LANG_NAME_OVERRIDES = { bn: 'Bengali' };

// Readable language name ('eng' -> 'English'); the raw code when the name is unknown.
function langName(code) {
  const tag = langTag(code);
  if (!tag) return '';
  if (LANG_NAME_OVERRIDES[tag]) return LANG_NAME_OVERRIDES[tag];
  try { const name = LANG_NAMES.of(tag); if (name) return name; } catch { /* not a known language */ }
  return String(code).toUpperCase();
}

const CODEC_LABELS = { aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', mp3: 'MP3', mp2: 'MP2', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', alac: 'ALAC' };
function codecLabel(codec, profile) {
  // ffprobe's profile names the richer variants: "DTS-HD MA", "Dolby TrueHD + Dolby Atmos".
  if (/^(DTS|Dolby)/.test(profile || '')) return profile;
  const c = String(codec || '').toLowerCase();
  return CODEC_LABELS[c] || (c.startsWith('pcm_') ? 'PCM' : c.toUpperCase());
}
const channelLabel = (n) => ({ 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[n] || (n ? `${n} ch` : ''));
// MP4 files label every track with its handler name ("SoundHandler"), which says nothing.
const trackTitle = (t) => (/handler|core media|^\s*(sound|audio)\s*$/i.test(t || '') ? '' : String(t || '').trim());

// --- Audio -----------------------------------------------------------------

// Position of the enabled track in the element's own list, or -1.
function enabledSlot() {
  const list = player.video.audioTracks;
  if (list) for (let s = 0; s < list.length; s++) if (list[s].enabled) return s;
  return -1;
}

function enableSlot(slot) {
  const list = player.video.audioTracks;
  if (!list) return;
  for (let s = 0; s < list.length; s++) list[s].enabled = s === slot;
}

// ffprobe indices of the tracks the element lists (the ones Chromium can decode),
// in its order. Null when the two lists don't line up, so no slot can be trusted.
function nativeOrder() {
  const list = player.video.audioTracks;
  const tracks = player.audioProbe?.audioTracks;
  if (!list || !tracks || player.fix || player.fixPending) return null;
  const order = tracks.map((t, i) => (t.decodable ? i : -1)).filter((i) => i >= 0);
  if (!order.length || order.length !== list.length) return null;
  for (let s = 0; s < order.length; s++) {
    const a = langTag(list[s].language);
    const b = langTag(tracks[order[s]].language);
    if (a && b && a !== b) return null;
  }
  return order;
}

// What the audio list shows: ffprobe's tracks once known, the element's own until then.
function audioEntries() {
  const tracks = player.audioProbe?.audioTracks;
  if (tracks) return tracks.map((t, i) => ({ ...t, key: String(i), probeIdx: i }));
  const list = player.video.audioTracks;
  if (!list || player.fix || player.fixPending) return [];
  return [...list].map((t, s) => ({ key: 'n' + s, slot: s, language: t.language, title: t.label, decodable: true }));
}

// Key (see audioEntries) of the track playing now.
function currentAudioKey() {
  if (player.audioProbe?.audioTracks) {
    if (player.fix || player.fixPending) return String(player.audioTrack);
    const order = nativeOrder();
    const slot = order ? enabledSlot() : -1;
    return String(slot >= 0 ? order[slot] : player.audioTrack);
  }
  const slot = enabledSlot();
  return slot >= 0 ? 'n' + slot : '';
}

// Once ffprobe has answered: play the language the user picked last time, else
// the file's default track, the way VLC would. Chromium's own pick ignores the
// MKV default flag and skips Dolby/DTS, so it can be the wrong language.
function pickStartingAudio() {
  const probe = player.audioProbe;
  const tracks = probe?.audioTracks || [];
  if (!tracks.length) return;
  const v = player.video;
  // The element's track list only exists once metadata is in.
  if (v.readyState < 1 && !player.fix && !player.fixPending) {
    const session = player.session;
    v.addEventListener('loadedmetadata', () => { if (session === player.session) { pickStartingAudio(); renderMediaPanel(); } }, { once: true });
    return;
  }
  const order = nativeOrder();
  const slot = order ? enabledSlot() : -1;
  const playing = slot >= 0 ? order[slot] : -1;
  if (!player.fix && !player.fixPending) player.audioTrack = playing >= 0 ? playing : Math.max(0, probe.nativeIndex);
  if (player.audioUserPicked || player.fix || player.fixPending) return;

  const pref = preferredAudio();
  const preferred = pref ? tracks.findIndex((t) => sameLang(langTag(t.language), pref)) : -1;
  const want = preferred >= 0 ? preferred : Math.max(0, probe.nativeIndex);
  if (want === playing) return;
  if (tracks[want].decodable) {
    const s = order ? order.indexOf(want) : -1;
    if (s >= 0) { enableSlot(s); player.audioTrack = want; }
    return;
  }
  // The track to play is Dolby/DTS: convert it. Without ffmpeg, whatever plays keeps playing.
  if (audioFixReady) { player.audioTrack = want; autoFixAudio(); }
}

// Switching keeps the position. Tracks Chromium decodes switch in the element
// (instant, seekable); Dolby/DTS tracks go through the remux.
function chooseAudio(key) {
  const entry = audioEntries().find((e) => e.key === key);
  if (!entry || key === currentAudioKey()) return;
  if (entry.decodable === false && !audioFixReady) {
    toast('This track is Dolby/DTS, which needs ffmpeg to play here. Check Settings, or use Open in VLC.', true);
    return;
  }
  player.audioUserPicked = true;
  if (entry.language && settings.audioLang !== entry.language) { settings.audioLang = entry.language; saveSettings(); }

  if (entry.slot != null) { enableSlot(entry.slot); renderMediaPanel(); return; } // element-only list
  const i = entry.probeIdx;
  const order = nativeOrder();
  const slot = order ? order.indexOf(i) : -1;
  if (slot >= 0) { player.audioTrack = i; enableSlot(slot); renderMediaPanel(); return; }
  if (entry.decodable && (player.fix || player.fixPending)) { leaveRemux(i); return; }
  startAudioFix(playTime(), i);
  renderMediaPanel();
}

// Back from the remux to the untouched file, at the same position, on track `i`.
function leaveRemux(i) {
  const v = player.video;
  const session = player.session;
  const at = playTime();
  stopAudioFix();
  player.audioTrack = i;
  player.audioShown = false;
  player.src = player.origSrc;
  v.src = player.origSrc;
  v.addEventListener('loadedmetadata', () => {
    if (session !== player.session) return;
    v.currentTime = at;
    const order = nativeOrder();
    const slot = order ? order.indexOf(i) : -1;
    // Can't tell which slot is this track: only the remux can play it for certain.
    if (slot < 0) { startAudioFix(at, i); return; }
    enableSlot(slot);
    watchForSilentAudio(session);
    renderMediaPanel();
  }, { once: true });
  v.load();
  v.play().catch(() => {});
  renderMediaPanel();
}

// --- Subtitles -------------------------------------------------------------

const RELEASE_STOP = new Set(['the', 'and', 'srt', 'sub', 'subs', 'subtitles', 'www', 'com', 'org', 'net']);
const releaseWords = (text) => new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !RELEASE_STOP.has(w)));

// Groups addon subtitles by language, preferred language first. Within a language
// the versions whose file name shares the most words with the playing release
// (group, source, resolution) come first: those are the likeliest to be in sync.
function groupSubtitles(list, stream) {
  const release = releaseWords(`${stream?.behaviorHints?.filename || ''} ${stream?.title || stream?.name || ''}`);
  const score = (s) => {
    let n = 0;
    for (const w of releaseWords(`${s.subtitleFileName || ''} ${s.releaseGroup || ''}`)) if (release.has(w)) n++;
    return n;
  };
  const seen = new Set();
  const groups = new Map();
  for (const s of list) {
    if (!s?.url || seen.has(s.url)) continue; // the same file from two addons
    seen.add(s.url);
    const tag = langTag(s.lang) || 'und';
    if (!groups.has(tag)) groups.set(tag, { key: tag, name: langName(s.lang) || 'Unknown language', items: [] });
    groups.get(tag).items.push(s);
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.items = g.items.map((s, i) => ({ s, i, n: score(s) })).sort((a, b) => b.n - a.n || a.i - b.i).map((x) => x.s).slice(0, 30);
  }
  const pref = langTag(settings.subLang);
  return out.sort((a, b) => (b.key === pref) - (a.key === pref) || a.name.localeCompare(b.name));
}

// SRT or WebVTT text -> [{ start, end, text }], times in seconds.
function parseSubtitles(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const time = (s) => {
    const m = String(s).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/);
    return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] || '0').padEnd(3, '0')) / 1000 : NaN;
  };
  const cues = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const [a, b] = lines[at].split('-->');
    const start = time(a);
    const end = time(b);
    if (!(end > start)) continue;
    const body = lines.slice(at + 1).join('\n')
      .replace(/\{\\[^}]*\}/g, '')                // ASS override tags such as {\an8}
      .replace(/<(?!\/?[ibu]>)[^>]*>/gi, '')      // only <i>, <b> and <u> survive
      .replace(/<(?!\/?[ibu]>)/gi, '&lt;')        // a stray "<" would start a cue tag
      .trim();
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

// One text track for the whole session; its cues are swapped as needed.
function subtitleTrack() {
  if (!player.subTrack) player.subTrack = player.video.addTextTrack('subtitles', 'Subtitles');
  return player.subTrack;
}

function clearSubtitleCues() {
  const t = player.subTrack;
  if (!t) return;
  t.mode = 'hidden'; // cues can't be reached while the track is disabled
  while (t.cues?.length) t.removeCue(t.cues[0]);
  t.mode = 'disabled';
  if (player.subs) player.subs.offset = null;
}

// Puts the loaded subtitle on screen. The remux restarts its clock at 0 from
// fix.offset, so the cues are shifted by that much while it plays.
function syncSubtitleCues() {
  const subs = player.subs;
  if (!subs?.cues) { clearSubtitleCues(); return; }
  const offset = player.fix ? player.fix.offset : 0;
  const t = subtitleTrack();
  if (subs.offset === offset && t.mode === 'showing') return;
  t.mode = 'hidden';
  while (t.cues.length) t.removeCue(t.cues[0]);
  for (const c of subs.cues) {
    if (c.end - offset <= 0) continue;
    t.addCue(new VTTCue(Math.max(0, c.start - offset), c.end - offset, c.text));
  }
  subs.offset = offset;
  t.mode = 'showing';
}

async function loadSubtitles(session) {
  player.subs = { status: 'loading', groups: [], lang: '', version: 0, cues: null, loading: false, offset: null, seq: 0 };
  clearSubtitleCues();
  renderMediaPanel();
  const { meta, videoId, stream } = player.ctx;
  const list = await fetchSubtitles(meta.type, videoId).catch(() => []);
  if (session !== player.session) return;
  player.subs.groups = groupSubtitles(list, stream);
  player.subs.status = 'ready';
  renderMediaPanel();
  if (settings.autoSubs) {
    const g = player.subs.groups.find((x) => x.key === langTag(settings.subLang));
    if (g) chooseSubtitle(g.key);
  }
}

// key '' turns subtitles off. A version that fails to load moves on to the next one.
async function chooseSubtitle(key, version = 0, tries = 0) {
  const subs = player.subs;
  if (!subs) return;
  const seq = ++subs.seq;
  if (!key) {
    if (subs.lang) player.lastSubLang = subs.lang;
    Object.assign(subs, { lang: '', version: 0, cues: null, loading: false });
    clearSubtitleCues();
    renderMediaPanel();
    return;
  }
  const g = subs.groups.find((x) => x.key === key);
  if (!g) return;
  const v = ((version % g.items.length) + g.items.length) % g.items.length;
  Object.assign(subs, { lang: key, version: v, cues: null, loading: true });
  clearSubtitleCues();
  renderMediaPanel();
  const session = player.session;
  try {
    const cues = parseSubtitles(await api.fetchText(g.items[v].url));
    if (session !== player.session || seq !== subs.seq) return;
    if (!cues.length) throw new Error('no readable lines');
    subs.cues = cues;
    subs.loading = false;
    syncSubtitleCues();
    renderMediaPanel();
  } catch (err) {
    if (session !== player.session || seq !== subs.seq) return;
    if (tries + 1 < g.items.length) { chooseSubtitle(key, v + 1, tries + 1); return; }
    toast(`Could not load ${g.name} subtitles: ${err.message}`, true);
    chooseSubtitle('');
  }
}

function stepSubtitleVersion(delta) {
  const subs = player.subs;
  if (subs?.lang) chooseSubtitle(subs.lang, subs.version + delta);
}

// "c": subtitles off, or back on in the last (else the preferred) language.
function toggleSubtitles() {
  const subs = player.subs;
  if (!subs?.groups.length) { toast(subs?.status === 'loading' ? 'Still looking for subtitles…' : 'No subtitles for this title.'); return; }
  if (subs.lang) { chooseSubtitle(''); toast('Subtitles off'); return; }
  const g = subs.groups.find((x) => x.key === player.lastSubLang) || subs.groups.find((x) => x.key === langTag(settings.subLang)) || subs.groups[0];
  chooseSubtitle(g.key);
  toast(`Subtitles: ${g.name}`);
}

// --- Panel -----------------------------------------------------------------

const mediaPanelOpen = () => !$('#p-media-panel').classList.contains('hidden');

// Opens upward from its button: bottom just above the control bar (however the bar
// wrapped), right edge in line with the button, and never past the player's edges.
// Narrow windows use the full-width sheet from styles.css instead.
function placeMediaPanel() {
  const panel = $('#p-media-panel');
  const box = player.el.getBoundingClientRect();
  const btn = $('#p-media').getBoundingClientRect();
  panel.style.bottom = `${Math.max(12, controlsHeight() + 10)}px`;
  if (window.innerWidth < 720) { panel.style.right = ''; return; }
  const fromRight = box.right - btn.right;
  panel.style.right = `${Math.round(Math.max(12, Math.min(fromRight, box.width - panel.offsetWidth - 12)))}px`;
}

// Height of the control bar measured from the player's bottom edge. Layout values,
// so the bar's slide-out transform while idle doesn't change the answer.
function controlsHeight() {
  const bar = $('.player-bottom', player.el);
  return Math.max(0, player.el.clientHeight - bar.offsetTop);
}

// Subtitles sit just above the control bar while it shows (styles.css reads this).
function measureControls() {
  if (player.el.classList.contains('hidden')) return;
  player.el.style.setProperty('--sub-lift', `${Math.round(controlsHeight() + 8)}px`);
}

// `focusInside`: opened from the keyboard, so focus moves to the checked item.
function toggleMediaPanel(open = !mediaPanelOpen(), focusInside = false) {
  const panel = $('#p-media-panel');
  if (open === mediaPanelOpen()) return;
  panel.classList.toggle('hidden', !open);
  $('#p-media').setAttribute('aria-expanded', String(open));
  if (open) {
    placeMediaPanel();
    renderMediaPanel();
    showControls();
    if (focusInside) ($('.media-item.is-checked', panel) || $('.media-item', panel))?.focus({ preventScroll: true });
  } else if (panel.contains(document.activeElement)) {
    $('#p-media').focus({ preventScroll: true });
  }
}

function mediaItemHtml({ attr, label, detail = '', checked = false, disabled = false }) {
  return `<button type="button" class="media-item${checked ? ' is-checked' : ''}" role="radio" aria-checked="${checked}"${disabled ? ' aria-disabled="true"' : ''} ${attr}>
    <svg class="media-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>
    <span class="media-text"><span class="media-label">${esc(label)}</span>${detail ? `<span class="media-detail">${esc(detail)}</span>` : ''}</span>
  </button>`;
}

function renderAudioList() {
  const entries = audioEntries();
  const current = currentAudioKey();
  const probe = player.audioProbe;
  const names = entries.map((e, i) => langName(e.language) || trackTitle(e.title) || `Track ${i + 1}`);
  let html;
  let note = '';
  if (entries.length) {
    html = entries.map((e, i) => {
      const name = names[i];
      const title = trackTitle(e.title);
      const twins = names.filter((n) => n === name).length > 1;
      // Two tracks in one language: tell them apart by title, else by number.
      const label = !twins ? name : title && title !== name ? `${name} · ${title}` : `${name} ${names.slice(0, i + 1).filter((n) => n === name).length}`;
      const parts = [];
      if (!twins && title && !title.toLowerCase().startsWith(name.toLowerCase())) parts.push(title);
      if (e.codec) parts.push([codecLabel(e.codec, e.profile), channelLabel(e.channels)].filter(Boolean).join(' '));
      if (e.decodable === false) parts.push(audioFixReady ? 'plays as stereo' : 'needs VLC');
      return mediaItemHtml({ attr: `data-audio="${e.key}"`, label, detail: parts.join(' · '), checked: e.key === current, disabled: e.decodable === false && !audioFixReady });
    }).join('');
    if (entries.length === 1) note = 'This file has one audio track.';
    else if (entries.some((e) => e.decodable === false) && audioFixReady) note = 'Dolby and DTS tracks are converted while they play, so seeking on them takes a moment.';
  } else if (player.audioProbeState === 'checking' || player.fixPending) {
    html = '<div class="media-empty">Checking audio tracks…</div>';
  } else {
    html = mediaItemHtml({ attr: 'data-audio=""', label: 'Default', checked: true });
    note = probe?.available && !probe.hasAudio ? 'This file has no audio track.' : 'This file\'s audio tracks could not be read.';
  }
  $('#p-audio-list').innerHTML = html;
  $('#p-audio-note').textContent = note;
}

function renderSubList() {
  const subs = player.subs;
  const on = subs?.lang || '';
  let html = mediaItemHtml({ attr: 'data-sub=""', label: 'Off', checked: !on });
  if (!subs || subs.status === 'loading') html += '<div class="media-empty">Looking for subtitles…</div>';
  else if (!subs.groups.length) html += '<div class="media-empty">No subtitles found for this title.</div>';
  else html += subs.groups.map((g) => mediaItemHtml({ attr: `data-sub="${esc(g.key)}"`, label: g.name, detail: g.key === on && subs.loading ? 'Loading…' : '', checked: g.key === on })).join('');
  $('#p-sub-list').innerHTML = html;

  const g = on ? subs.groups.find((x) => x.key === on) : null;
  const many = Boolean(g && g.items.length > 1);
  $('#p-sub-version').classList.toggle('hidden', !many);
  if (many) {
    const s = g.items[subs.version];
    $('#p-sub-version-text').textContent = `Version ${subs.version + 1} of ${g.items.length}`;
    $('#p-sub-version-name').textContent = s.subtitleFileName || s.releaseGroup || 'Out of sync? Try another version.';
  }
}

// Cheap while the panel is closed: only the button's "subtitles on" state changes.
function renderMediaPanel() {
  $('#p-media').classList.toggle('is-on', Boolean(player.subs?.lang));
  if (!mediaPanelOpen()) return;
  // Re-rendering replaces the buttons; keep keyboard focus on the same item.
  const focused = document.activeElement?.closest?.('#p-media-panel [data-audio], #p-media-panel [data-sub]');
  const refocus = focused && (focused.hasAttribute('data-audio') ? `[data-audio="${focused.dataset.audio}"]` : `[data-sub="${focused.dataset.sub}"]`);
  renderAudioList();
  renderSubList();
  if (refocus) $(`#p-media-panel ${refocus}`)?.focus({ preventScroll: true });
}

function onMediaPanelClick(e) {
  const a = e.target.closest('[data-audio]');
  if (a) { if (a.dataset.audio) chooseAudio(a.dataset.audio); return; }
  const s = e.target.closest('[data-sub]');
  if (s && s.dataset.sub !== (player.subs?.lang || '')) chooseSubtitle(s.dataset.sub);
}

async function playStream(ctx) {
  const s = ctx.stream;

  // Streams that can't play inside the app open in the browser.
  if (!s.infoHash && !safeUrl(s.url)) {
    const ext = s.ytId ? `https://www.youtube.com/watch?v=${encodeURIComponent(s.ytId)}` : safeUrl(s.externalUrl);
    if (ext) api.openExternal(ext);
    return;
  }

  closePlayer(false);
  const session = ++player.session;
  player.ctx = ctx;
  player.src = '';
  player.origSrc = '';
  player.torrent = null;
  player.audioProbe = null;
  player.audioProbeState = '';
  player.audioShown = false;
  player.audioTrack = 0;
  player.audioUserPicked = false;
  player.fixAnnounced = false;
  const video = player.video;

  $('#p-title').textContent = ctx.meta.name;
  $('#p-subtitle').textContent = [videoLabel(ctx.video), (s.title || s.name || '').split('\n')[0]].filter(Boolean).join(' · ');
  $('#p-stats').textContent = '';
  $('#p-seek').value = '0';
  $('#p-seek').style.setProperty('--p', '0%');
  $('#p-next').classList.toggle('hidden', !nextVideo(ctx));
  player.el.classList.remove('hidden', 'playing');
  player.el.inert = false;
  measureControls(); // the bar's height depends on the window and on "Next episode"
  showControls();
  setStatus(s.infoHash ? 'Connecting to peers…' : 'Loading…');

  loadSubtitles(session);

  try {
    if (s.infoHash) {
      let stuckSince = Date.now();
      let offered = false;
      player.statsTimer = setInterval(async () => {
        const st = await api.torrent.stats(s.infoHash).catch(() => null);
        if (!st || session !== player.session) return;
        const buffered = bufferedAhead();
        $('#p-stats').textContent = `${st.peers} peers · ↓ ${fmtBytes(st.downloadSpeed)}/s` + (player.src ? ` · ${Math.round(buffered)}s buffered` : '');

        // Stall detection: not playing (connecting or buffering) for 20s+.
        const stalled = !st.ready || player.video.readyState < 3;
        if (!stalled) { stuckSince = Date.now(); offered = false; }
        // Say what is actually happening rather than spinning: how many peers
        // answered, how fast they are sending and how much video is ready. A
        // slow source then looks slow instead of looking frozen.
        const swarm = `${st.peers} peer${st.peers === 1 ? '' : 's'} · ↓ ${fmtBytes(st.downloadSpeed)}/s · ${fmtBytes(st.downloaded)} fetched`;
        if (!st.ready) { setStatus(`Finding peers… ${swarm}`, stallActions(stuckSince)); setBuffer(0); }
        else if (stalled && player.src) { setStatus(`Buffering · ${swarm}`, stallActions(stuckSince)); setBuffer(buffered / BUFFER_TARGET_SECONDS); }
        else setBuffer(null);
        if (stalled && !offered && Date.now() - stuckSince > 20000 && (nextAlternativeExists() || webAlternatives().length)) {
          offered = true;
          toast(st.peers === 0 ? 'No peers for this torrent. Try a faster stream or a web player.' : 'This stream is slow. Try a faster stream or a web player.');
        }
      }, 1000);
      const res = await api.torrent.start({
        infoHash: s.infoHash,
        fileIdx: Number.isInteger(s.fileIdx) ? s.fileIdx : undefined,
        sources: s.sources,
        filename: s.behaviorHints?.filename
      });
      if (session !== player.session) return;
      player.src = res.url;
      player.torrent = { infoHash: s.infoHash.toLowerCase(), size: res.size };
      setStatus('Buffering…');
    } else {
      player.src = s.url;
    }

    player.origSrc = player.src;
    video.src = player.src;
    // Reads the file's audio tracks alongside the player's own start (both need the
    // same header), so the Audio list is ready about when the picture is.
    probeStreamAudio(session);
    const saved = progress.get(ctx.videoId);
    video.addEventListener('loadedmetadata', () => {
      if (!player.fix && saved && saved.time < video.duration - 30) video.currentTime = saved.time;
      // File size over duration is the file's real average bitrate, which is what
      // the read-ahead window should be measured in. Both numbers are known for
      // certain here, so no probing is needed.
      const t = player.torrent;
      if (t && !player.fix && Number.isFinite(video.duration) && video.duration > 1) {
        api.torrent.tune({ infoHash: t.infoHash, bytesPerSecond: t.size / video.duration }).catch(() => {});
      }
    }, { once: true });
    await video.play().catch(() => {});
    if (session !== player.session) return;
    player.saveTimer = setInterval(saveProgress, 5000);
    // Runs alongside playback and never blocks it.
    watchForSilentAudio(session);
  } catch (err) {
    if (session !== player.session) return;
    setStatus(err.message, { error: true, actions: fallbackActions() });
  }
}

function closePlayer(hide = true) {
  saveProgress();
  player.session++;
  clearInterval(player.statsTimer);
  clearInterval(player.saveTimer);
  stopAudioFix(); // kills any ffmpeg remux for this stream
  toggleMediaPanel(false);
  player.subs = null;
  clearSubtitleCues();
  const video = player.video;
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (hide) {
    player.el.classList.add('hidden');
    player.el.inert = true; // hidden player is still in the DOM for the fade-out; keep it out of focus order
    player.ctx = null;
    player.torrent = null;
    setBuffer(null);
    api.torrent.stopAll().catch(() => {});
  }
}

async function playNext() {
  const ctx = player.ctx;
  const next = ctx && nextVideo(ctx);
  if (!next) return;
  saveProgress();
  setStatus('Finding a stream for the next episode…');
  const { streams } = await fetchStreams(ctx.meta.type, next.id);
  const all = streams.filter(isPlayable);
  const playable = all.filter((s) => !isEmbed(s));
  // Prefer a stream from the same release group (Stremio "bingeGroup").
  const group = ctx.stream.behaviorHints?.bingeGroup;
  const sameGroup = group ? playable.filter((s) => s.behaviorHints?.bingeGroup === group) : [];
  // Same release group if it's healthy, otherwise the best-ranked stream.
  const groupBest = bestStream(sameGroup);
  const pick = (groupBest && streamInfo(groupBest).seeders >= 5 ? groupBest : null) || bestStream(playable);
  if (!pick) {
    setStatus('No streams found for the next episode.', { error: true, actions: [{ label: 'Close', onClick: () => closePlayer() }] });
    return;
  }
  playStream({ ...ctx, video: next, videoId: next.id, stream: pick, alternatives: all, tried: [] });
}

// Switch to the next best torrent we haven't tried, keeping the playback position.
function switchToFasterStream() {
  const ctx = player.ctx;
  if (!ctx) return;
  const tried = new Set([...(ctx.tried || []), ctx.stream.infoHash || ctx.stream.url]);
  const next = (ctx.alternatives || [])
    .filter((s) => isPlayable(s) && !isEmbed(s))
    .filter((s) => !tried.has(s.infoHash || s.url))
    .sort(SORTS.best)[0];
  if (!next) { toast('No other streams to try.', true); return; }
  saveProgress(); // resume position carries over to the new stream
  toast(`Switching to: ${(next.title || next.name || '').split('\n')[0]}`);
  playStream({ ...ctx, stream: next, tried: [...tried] });
}

function nextAlternativeExists() {
  const ctx = player.ctx;
  if (!ctx?.alternatives) return false;
  const tried = new Set([...(ctx.tried || []), ctx.stream.infoHash || ctx.stream.url]);
  return ctx.alternatives.some((s) => isPlayable(s) && !isEmbed(s) && (s.infoHash || s.url) && !tried.has(s.infoHash || s.url));
}

// Player controls
function showControls() {
  player.el.classList.remove('idle');
  clearTimeout(player.idleTimer);
  player.idleTimer = setTimeout(() => {
    // An open Audio & subtitles panel keeps the controls up.
    if (!player.video.paused && !mediaPanelOpen()) player.el.classList.add('idle');
  }, 3000);
}

const FLASH_ICONS = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>'
};

// Brief animated icon in the middle of the video (YouTube-style feedback).
function flash(kind) {
  const el = $('#p-flash');
  el.className = 'player-flash' + (kind === 'back' ? ' side-left' : kind === 'fwd' ? ' side-right' : '');
  el.innerHTML = FLASH_ICONS[kind] || (kind === 'back' ? '−10s' : '+10s');
  void el.offsetWidth; // restart the animation
  el.classList.add('go');
}

function togglePlay() {
  const v = player.video;
  const willPlay = v.paused;
  if (willPlay) v.play().catch(() => {}); else v.pause();
  flash(willPlay ? 'play' : 'pause');
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else player.el.requestFullscreen().catch(() => {});
}

(function bindPlayer() {
  const v = player.video;
  const seek = $('#p-seek');
  let seeking = false;

  player.el.addEventListener('mousemove', showControls);
  v.addEventListener('click', togglePlay);
  v.addEventListener('dblclick', toggleFullscreen);
  v.addEventListener('play', () => { player.el.classList.add('playing'); $('#p-play').setAttribute('aria-label', 'Pause'); showControls(); });
  v.addEventListener('pause', () => { player.el.classList.remove('playing'); $('#p-play').setAttribute('aria-label', 'Play'); showControls(); });
  v.addEventListener('waiting', () => { if (player.src && !player.ctx?.stream.infoHash) setStatus('Buffering…'); });
  v.addEventListener('playing', () => {
    setStatus(null);
    // The remuxed stream is up: drop the "converting…" notice and say what changed.
    if (player.fixPending) {
      player.fixPending = false;
      clearTimeout(player.fixWatchdog);
      setAudioNotice(null);
      renderMediaPanel();
      if (!player.fixAnnounced) {
        player.fixAnnounced = true;
        toast('Audio converted to stereo AAC. Seeking restarts the conversion from the nearest keyframe, so it pauses for a moment.');
      }
    }
  });
  v.addEventListener('canplay', () => { if (!v.paused) setStatus(null); });
  v.addEventListener('loadedmetadata', () => {
    $('#p-duration').textContent = fmtTime(playDuration());
    renderMediaPanel(); // the element's own audio tracks are known from here
    // Video loaded but no picture usually means an unsupported codec (e.g. some HEVC).
    if (v.videoWidth || !player.ctx) return;
    if (player.fix) {
      // The audio is fine now, but Chromium still can't decode this video in MP4
      // (HEVC is the usual case). Nothing left to try in-app.
      setAudioNotice('The sound is fixed, but this video track (often HEVC) can\'t be decoded by the built-in player. VLC will play both.', [
        { label: 'Open in VLC', onClick: openExternalPlayer },
        { label: 'Pick another stream', ghost: true, onClick: () => closePlayer() }
      ]);
    } else {
      toast('This file has no video track Chromium can decode. Try "Open in VLC".', true);
    }
  });
  v.addEventListener('timeupdate', () => {
    const t = playTime();
    const dur = playDuration();
    $('#p-time').textContent = fmtTime(t);
    if (!seeking && dur) {
      seek.value = String(Math.round((t / dur) * 1000));
      seek.style.setProperty('--p', (seek.value / 10) + '%');
    }
  });
  // Volume fill follows every volume change (slider, arrow keys, m, mute button).
  const syncVolumeFill = () => { $('#p-volume').style.setProperty('--p', (v.muted ? 0 : v.volume) * 100 + '%'); };
  v.addEventListener('volumechange', syncVolumeFill);
  syncVolumeFill();
  v.addEventListener('ended', () => {
    saveProgress();
    if (nextVideo(player.ctx || {})) playNext();
  });
  v.addEventListener('error', () => {
    if (!player.src || !player.ctx) return;
    const code = v.error?.code;
    // A failure while the remux is loading is the fix failing, not the stream.
    if (player.fix || player.fixPending) {
      player.fixPending = false;
      setAudioNotice('The audio fix could not be played here (the video track is probably one the built-in player cannot decode). VLC will play the original file.', [
        { label: 'Open in VLC', onClick: openExternalPlayer },
        { label: 'Pick another stream', ghost: true, onClick: () => closePlayer() }
      ]);
      return;
    }
    const msg = code === 4 ? 'The built-in player can\'t play this file format.' : 'Playback failed.';
    setStatus(msg, {
      error: true,
      actions: [
        { label: 'Open in VLC', onClick: openExternalPlayer },
        ...fallbackActions().map((a) => ({ ...a, ghost: true }))
      ]
    });
  });

  seek.addEventListener('input', () => { seeking = true; seek.style.setProperty('--p', (seek.value / 10) + '%'); const d = playDuration(); if (d) $('#p-time').textContent = fmtTime((seek.value / 1000) * d); });
  seek.addEventListener('change', () => {
    const d = playDuration();
    if (d) seekTo((seek.value / 1000) * d);
    seeking = false;
  });

  $('#p-play').onclick = togglePlay;
  $('#p-back10').onclick = () => { seekTo(playTime() - 10); flash('back'); };
  $('#p-fwd10').onclick = () => { seekTo(playTime() + 10); flash('fwd'); };
  $('#p-mute').onclick = () => { v.muted = !v.muted; $('#p-mute').setAttribute('aria-label', v.muted ? 'Unmute' : 'Mute'); };
  $('#p-volume').oninput = (e) => { v.volume = Number(e.target.value); v.muted = false; };
  $('#p-fullscreen').onclick = toggleFullscreen;
  $('#p-back').onclick = () => closePlayer();
  $('#p-external').onclick = openExternalPlayer;
  $('#p-next').onclick = playNext;

  // Audio & subtitles panel
  // detail is 0 when Enter/Space pressed the button rather than a pointer.
  $('#p-media').onclick = (e) => toggleMediaPanel(undefined, e.detail === 0);
  $('#p-media-panel').addEventListener('click', onMediaPanelClick);
  $('#p-sub-prev').onclick = () => stepSubtitleVersion(-1);
  $('#p-sub-next').onclick = () => stepSubtitleVersion(1);
  // A click anywhere else closes the panel and does nothing more (no play/pause).
  player.el.addEventListener('click', (e) => {
    if (!mediaPanelOpen() || e.target.closest('#p-media-panel, #p-media')) return;
    e.stopPropagation();
    e.preventDefault();
    toggleMediaPanel(false);
  }, true);
  const relayout = () => { measureControls(); if (mediaPanelOpen()) placeMediaPanel(); };
  window.addEventListener('resize', relayout);
  document.addEventListener('fullscreenchange', relayout);
  // The element's own track list fills in at metadata time and changes on a switch.
  v.audioTracks?.addEventListener('addtrack', () => renderMediaPanel());
  v.audioTracks?.addEventListener('change', () => renderMediaPanel());

  document.addEventListener('keydown', (e) => {
    if (player.el.classList.contains('hidden')) return;
    const el = e.target instanceof Element ? e.target : document.body;
    if (el.closest('select, input[type=text], input[type=search]')) return;
    if (mediaPanelOpen()) {
      if (e.key === 'Escape') { e.preventDefault(); toggleMediaPanel(false); return; }
      const item = el.closest('#p-media-panel .media-item');
      // Space/Enter press the focused item; arrows move within its list.
      if (el.closest('#p-media-panel') && (e.key === ' ' || e.key === 'Enter')) return;
      if (item && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const items = $$('.media-item', item.parentElement);
        items[Math.max(0, Math.min(items.length - 1, items.indexOf(item) + (e.key === 'ArrowUp' ? -1 : 1)))]?.focus();
        return;
      }
    }
    const keys = {
      ' ': togglePlay, k: togglePlay, f: toggleFullscreen, m: () => $('#p-mute').click(), c: toggleSubtitles,
      ArrowLeft: () => $('#p-back10').click(), ArrowRight: () => $('#p-fwd10').click(),
      ArrowUp: () => { v.volume = Math.min(1, v.volume + 0.1); $('#p-volume').value = v.volume; },
      ArrowDown: () => { v.volume = Math.max(0, v.volume - 0.1); $('#p-volume').value = v.volume; },
      Escape: () => { if (!document.fullscreenElement) closePlayer(); }
    };
    const fn = keys[e.key];
    if (fn) { e.preventDefault(); fn(); showControls(); }
  });
})();

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
async function route() {
  const token = ++renderToken;
  const [pathPart, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const params = new URLSearchParams(query);
  const name = parts[0] || 'board';

  view.removeAttribute('aria-busy');
  redrawStreams = null;
  cancelWarm();
  document.body.classList.toggle('is-onboarding', name === 'welcome');
  if (!player.el.classList.contains('hidden')) closePlayer();
  clearInterval(heroTimer);
  view.onclick = null;
  $$('.nav-item').forEach((a) => {
    const active = a.dataset.route === name;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (name !== 'search') $('#search-input').value = '';
  view.scrollTop = 0;
  moveNavIndicator();
  // Re-trigger the page entrance animation.
  view.classList.remove('page-enter');
  void view.offsetWidth;
  view.classList.add('page-enter');

  try {
    switch (name) {
      case 'discover': await renderDiscover(token, parts[1], params); break;
      case 'search': await renderSearch(token, params.get('q') || ''); break;
      case 'library': renderLibrary(); break;
      case 'addons': renderAddons(); break;
      case 'settings': await renderSettings(); break;
      case 'welcome': await renderWelcome(token); break;
      case 'detail': await renderDetail(token, parts[1], parts[2], parts[3]); break;
      default: await renderBoard(token);
    }
  } catch (err) {
    console.error(err);
    if (token === renderToken) view.innerHTML = `<div class="empty">Something went wrong: ${esc(err.message)}</div>`;
  }

  // Straight after first-run setup, once ever.
  if (pendingTour && name === 'board') {
    pendingTour = false;
    if (!store.get(TOUR_SEEN, false)) startTour();
  }
}

$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#search-input').value.trim();
  if (q) location.hash = `#/search?q=${encodeURIComponent(q)}`;
});

// Slides the green highlight to the active sidebar item.
function moveNavIndicator() {
  const ind = $('.nav-indicator');
  const active = $('.nav-item.active');
  if (!ind) return;
  if (!active) { ind.style.opacity = '0'; return; }
  // Rail (column) on desktop, bottom tab bar (row) on mobile: reset the unused dimension each time.
  const horizontal = getComputedStyle(active.parentElement).flexDirection === 'row';
  if (horizontal) { ind.style.height = ''; ind.style.width = `${active.offsetWidth}px`; ind.style.transform = `translateX(${active.offsetLeft}px)`; }
  else { ind.style.width = ''; ind.style.height = `${active.offsetHeight}px`; ind.style.transform = `translateY(${active.offsetTop}px)`; }
  ind.style.opacity = '1';
}
window.addEventListener('resize', moveNavIndicator);

// Stagger card entrances: each newly added batch counts up from 0 (capped).
new MutationObserver((mutations) => {
  let i = 0;
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      const cards = node.matches('.card') ? [node] : node.querySelectorAll('.card');
      for (const c of cards) c.style.setProperty('--i', String(Math.min(i++, 14)));
    }
  }
}).observe(view, { childList: true, subtree: true });

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', saveProgress);

(async function init() {
  view.innerHTML = '';
  // Cold manifest fetches can take up to 20 s each: never hold the splash longer than 6 s.
  const splashCap = setTimeout(() => {
    hideSplash();
    view.innerHTML = skHeroHtml() + skRowsHtml(3);
    busy(view, true);
  }, 6000);
  // Background: decides whether stream badges and the player can offer the audio fix.
  refreshAudioTools();
  try {
    const appInfo = await api.info().catch(() => ({}));
    STORE_EDITION = Boolean(appInfo.storeEdition);
    if (STORE_EDITION) {
      DEFAULT_ADDONS = STORE_DEFAULTS;
      RECOMMENDED = STORE_RECOMMENDED;
      document.body.classList.add('store-edition');
    }
    // Apply saved provider on/off choices before any streams are requested.
    await api.providers.setOverrides(store.get('providerOverrides', {})).catch(() => {});
    await loadAddons();
    // fusionstream:// links: one that launched the app, and any opened while it runs.
    api.addonLinks.onInstallRequest((url) => confirmInstall(url));
    const pendingLink = await api.addonLinks.pending().catch(() => null);
    // First launch: offer the one-click setup instead of an empty-looking app.
    // (Existing users who already picked addons skip it.)
    if (!store.get('setupDone', false) && localStorage.getItem('fs.addons') === null) history.replaceState(null, '', '#/welcome');
    else store.set('setupDone', true);
    route();
    if (pendingLink) confirmInstall(pendingLink);
  } catch (err) {
    console.error(err);
    busy(view, false);
    view.innerHTML = emptyHtml('⚠️', "FusionStream couldn't start", esc(err.message),
      '<button class="btn" id="retry-start">Try again</button>');
    $('#retry-start').onclick = () => location.reload();
  } finally {
    clearTimeout(splashCap);
    hideSplash();
  }
})();
