// FusionStream V5 - main process
// Responsibilities:
//  - Create the app window (sandboxed renderer, context isolation)
//  - Proxy addon HTTP requests (avoids CORS issues with third-party addons)
//  - Run the torrent engine (WebTorrent) and expose torrent files over a
//    local-only HTTP server so the <video> element can stream them
//  - Probe streams with ffprobe and, on request, remux them with ffmpeg so that
//    Dolby/DTS audio (which Chromium cannot decode) plays inside the app
//  - Launch external players (VLC) for files Chromium can't decode

import { app, BrowserWindow, ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as archive from './addons/archive.js';

// Store edition: true when running from the Microsoft Store (AppX/MSIX) package,
// or when forced with FUSION_STORE=1 for local testing. The Store package is built
// without torrent and third-party stream code (Microsoft Store policy 11.8), so those
// modules are only loaded in the full edition.
const STORE_EDITION = Boolean(process.windowsStore) || process.env.FUSION_STORE === '1';
// Keep the Store edition's data (addons, library, settings) separate from the full
// edition, so addons installed in one never show up in the other.
if (STORE_EDITION) app.setPath('userData', path.join(app.getPath('appData'), 'FusionStream Store'));
const { default: WebTorrent } = STORE_EDITION ? { default: null } : await import('webtorrent');
const piratebay = STORE_EDITION ? null : await import('./addons/piratebay.js');
const providerHost = STORE_EDITION ? null : await import('./providers-host.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Runtime icon lives in src/assets (build/ is not packed into app.asar).
const APP_ICON = path.join(__dirname, 'src', 'assets', process.platform === 'win32' ? 'app-icon.ico' : 'app-icon-256.png');
// Matches the AUMI electron-builder writes on NSIS shortcuts, so the taskbar groups under the new icon.
if (process.platform === 'win32' && !STORE_EDITION) app.setAppUserModelId('com.alphanodes.fusionstream');
const CACHE_DIR = path.join(app.getPath('temp'), 'fusionstream-cache');

const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.stealth.si:80/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://opentracker.i2p.rocks:6969/announce'
];

// Community-maintained list of the most reliable public trackers.
// More healthy trackers = more peers found = faster start and less buffering.
const TRACKER_LIST_URLS = [
  'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt',
  'https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt'
];
let extraTrackers = [];

async function refreshTrackers() {
  for (const url of TRACKER_LIST_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const list = (await res.text()).split(/\s+/).filter((t) => /^(udp|https?|wss?):\/\//i.test(t));
      if (list.length) { extraTrackers = list; return; }
    } catch { /* try next mirror */ }
  }
}

// Read-ahead window: pieces in this range are downloaded with top priority
// (and from multiple peers at once), so playback stays ahead of the download.
//
// The size adapts to the file's real bitrate. A fixed window is wrong in both
// directions: 40 MB is only ~16 s of a 20 Mbps remux (so it buffers), and about
// 4 minutes of a 1.3 Mbps web-dl (so it over-fetches and competes with the
// playhead). The renderer measures the bitrate exactly - it knows the file size
// from torrent:start and the duration from the video element - and reports it
// through torrent:tune, after which the window becomes READ_AHEAD_SECONDS of
// video, clamped. Until then the old fixed window is used.
const READ_AHEAD_BYTES = 40 * 1024 * 1024;
const READ_AHEAD_SECONDS = 30;
const READ_AHEAD_MIN = 12 * 1024 * 1024;
const READ_AHEAD_MAX = 160 * 1024 * 1024;
const bitrates = new Map(); // infoHash -> bytes of file per second of video

function readAheadBytes(infoHash) {
  const bps = bitrates.get(infoHash);
  if (!bps) return READ_AHEAD_BYTES;
  return Math.min(READ_AHEAD_MAX, Math.max(READ_AHEAD_MIN, Math.round(bps * READ_AHEAD_SECONDS)));
}

// Bytes grabbed up front so the container header (MP4 moov / MKV cues) and the
// first seconds of video are there before the user presses Play.
const HEAD_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;

const VIDEO_EXT = /\.(mkv|mp4|m4v|webm|avi|mov|wmv|flv|ts|m2ts|mpg|mpeg)$/i;
const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', mov: 'video/quicktime', ts: 'video/mp2t', m2ts: 'video/mp2t',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv'
};

let mainWindow = null;

// ---------------------------------------------------------------------------
// Torrent engine
// ---------------------------------------------------------------------------
let client = null;
const torrents = new Map(); // infoHash -> torrent

function getClient() {
  if (!WebTorrent) throw new Error('Torrent streaming is not available in this edition.');
  if (!client) {
    // More simultaneous peer connections spreads the download across more peers.
    client = new WebTorrent({ maxConns: 150 });
    client.on('error', (err) => console.error('[webtorrent]', err?.message || err));
  }
  return client;
}

function buildMagnet(infoHash, sources = []) {
  const fromSources = sources
    .filter((s) => typeof s === 'string' && s.startsWith('tracker:'))
    .map((s) => s.slice('tracker:'.length));
  const trackers = [...new Set([...fromSources, ...DEFAULT_TRACKERS, ...extraTrackers])];
  return `magnet:?xt=urn:btih:${infoHash}` + trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
}

function addTorrent(infoHash, sources) {
  if (torrents.has(infoHash)) return torrents.get(infoHash);
  const torrent = getClient().add(buildMagnet(infoHash, sources), {
    path: path.join(CACHE_DIR, infoHash),
    deselect: true // only download pieces that are actually streamed
  });
  torrent.on('error', (err) => {
    console.error('[torrent]', infoHash, err?.message || err);
    torrents.delete(infoHash);
  });
  torrents.set(infoHash, torrent);
  return torrent;
}

function destroyTorrent(infoHash) {
  const torrent = torrents.get(infoHash);
  torrents.delete(infoHash);
  warm.delete(infoHash);
  bitrates.delete(infoHash);
  if (!torrent || torrent.destroyed) return;
  try {
    torrent.destroy({ destroyStore: true });
  } catch (err) {
    console.error('[torrent] destroy failed', err?.message || err);
  }
}

function waitReady(torrent, timeoutMs = 120000) {
  if (torrent.ready) return Promise.resolve(torrent);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Could not find peers for this torrent. Try another stream.'));
    }, timeoutMs);
    const onReady = () => { cleanup(); resolve(torrent); };
    const onError = (err) => { cleanup(); reject(err instanceof Error ? err : new Error(String(err))); };
    const onClose = () => { cleanup(); reject(new Error('Torrent was stopped.')); };
    function cleanup() {
      clearTimeout(timer);
      torrent.removeListener('ready', onReady);
      torrent.removeListener('error', onError);
      torrent.removeListener('close', onClose);
    }
    torrent.once('ready', onReady);
    torrent.once('error', onError);
    torrent.once('close', onClose);
  });
}

function pickFileIndex(torrent, fileIdx, filename) {
  const files = torrent.files;
  if (Number.isInteger(fileIdx) && files[fileIdx]) return fileIdx;
  if (filename) {
    const byName = files.findIndex((f) => f.name === filename);
    if (byName >= 0) return byName;
  }
  let best = -1;
  files.forEach((f, i) => {
    if (VIDEO_EXT.test(f.name) && (best < 0 || f.length > files[best].length)) best = i;
  });
  if (best < 0) throw new Error('No playable video file found in this torrent.');
  return best;
}

// Marks the head and tail of a file as wanted, at high priority. `deselect: true`
// means nothing is wanted by default, and torrent.critical() on its own only
// raises the priority of pieces that some selection already asks for, so the
// select() calls are what actually makes these pieces download.
function selectEnds(torrent, fileIdx) {
  const file = torrent.files[fileIdx];
  if (!file) return;
  const pl = torrent.pieceLength;
  const first = Math.floor(file.offset / pl);
  const headEnd = Math.floor((file.offset + Math.min(file.length, HEAD_BYTES)) / pl);
  const tailStart = Math.floor((file.offset + Math.max(0, file.length - TAIL_BYTES)) / pl);
  const tailEnd = Math.floor((file.offset + file.length - 1) / pl);
  try {
    torrent.select(first, headEnd, 1);
    torrent.select(tailStart, tailEnd, 1);
    torrent.critical(first, headEnd);
  } catch { /* torrent may be closing */ }
}

// ---------------------------------------------------------------------------
// Warm-up: peer discovery, metadata and the first pieces, fetched while the user
// is still looking at the detail page. Pressing Play then starts from a torrent
// that already has peers and a container header instead of a cold magnet, which
// is where most of the wait used to go.
//
// Rules: capped (WARM_MAX besides whatever is playing), cancellable (unwarm),
// never re-adds a torrent that is already running, and unavailable in the Store
// edition because there is no torrent engine there.
// ---------------------------------------------------------------------------
const WARM_MAX = 2;
const warm = new Map(); // infoHash -> last time the renderer asked for it

function warmTorrent(infoHash, { sources, filename, fileIdx } = {}) {
  // Already running (warm or playing): just refresh its place in the queue.
  if (torrents.has(infoHash)) {
    if (warm.has(infoHash)) warm.set(infoHash, Date.now());
    return;
  }
  // Drop the least recently requested warm torrents to stay under the cap.
  const queue = [...warm.entries()].sort((a, b) => a[1] - b[1]);
  while (queue.length >= WARM_MAX) destroyTorrent(queue.shift()[0]);

  warm.set(infoHash, Date.now());
  const torrent = addTorrent(infoHash, Array.isArray(sources) ? sources : []);
  // Background: the renderer is not waiting, and a magnet with no peers must not
  // leave a dead torrent sitting in the map.
  waitReady(torrent, 60000)
    .then(() => {
      if (!warm.has(infoHash)) return; // cancelled, or promoted to playing
      selectEnds(torrent, pickFileIndex(torrent, Number.isInteger(fileIdx) ? fileIdx : undefined, filename));
    })
    .catch(() => { if (warm.has(infoHash)) destroyTorrent(infoHash); });
}

// ---------------------------------------------------------------------------
// Local streaming server (127.0.0.1 only, random token in every URL)
// ---------------------------------------------------------------------------
const TOKEN = crypto.randomBytes(16).toString('hex');
let serverPort = 0;

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');

    // Audio-fixed stream: /<token>/fix/<jobId>/stream.mp4 (ffmpeg remux, see below).
    const fix = pathname.match(/^\/([a-f0-9]{32})\/fix\/([a-f0-9]{16})(?:\/.*)?$/i);
    if (fix) {
      if (fix[1] !== TOKEN) { res.writeHead(404); return res.end(); }
      return serveFixedAudio(fix[2].toLowerCase(), req, res);
    }

    const m = pathname.match(/^\/([a-f0-9]{32})\/([a-f0-9]{40})\/(\d+)(?:\/.*)?$/i);
    if (!m || m[1] !== TOKEN) { res.writeHead(404); return res.end(); }

    const torrent = torrents.get(m[2].toLowerCase());
    if (!torrent) { res.writeHead(404); return res.end(); }
    await waitReady(torrent);

    const file = torrent.files[Number(m[3])];
    if (!file) { res.writeHead(404); return res.end(); }

    const total = file.length;
    const ext = path.extname(file.name).slice(1).toLowerCase();
    let start = 0;
    let end = total - 1;
    let status = 200;

    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      if (range[1] === '') {
        start = Math.max(0, total - Number(range[2]));
      } else {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), total - 1);
      }
      if (start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', end - start + 1);
    res.writeHead(status);
    if (req.method === 'HEAD') return res.end();

    // Mark the next chunk after the playhead as critical so it's fetched first,
    // with the same piece requested from several peers ("endgame" style).
    const pieceLen = torrent.pieceLength;
    const absStart = file.offset + start;
    const firstPiece = Math.floor(absStart / pieceLen);
    const lastPiece = Math.min(
      Math.floor((file.offset + end) / pieceLen),
      Math.floor((absStart + readAheadBytes(torrent.infoHash)) / pieceLen)
    );
    try { torrent.critical(firstPiece, lastPiece); } catch { /* torrent may be closing */ }

    const stream = file.createReadStream({ start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    console.error('[server]', err?.message || err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

function startServer() {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Audio fix (ffmpeg / ffprobe)
//
// Chromium decodes AAC, MP3, Opus, Vorbis, FLAC and PCM, but it has no Dolby or
// DTS decoder. An MKV with AC3/EAC3/TrueHD/DTS audio therefore shows a picture
// and plays nothing, without firing an error. ffprobe tells us the real codec and
// ffmpeg can remux the stream on the fly, copying the video and re-encoding only
// the audio to stereo AAC, which Chromium plays.
//
// ffmpeg and ffprobe ship with the app (vendor/ffmpeg, an LGPL build), so the
// fix works out of the box and the user never has to install anything. The
// bundled copy is preferred; a path set in Settings still overrides it, and a
// copy found on the machine is used if the bundled one is ever missing.
// ---------------------------------------------------------------------------
const EXE = process.platform === 'win32' ? '.exe' : '';

// Codecs Chromium's built-in player can decode.
const CHROMIUM_AUDIO = new Set(['aac', 'mp3', 'mp2', 'mp1', 'opus', 'vorbis', 'flac', 'alaw', 'ulaw']);
const canChromiumDecode = (codec) => {
  const c = String(codec || '').toLowerCase();
  return CHROMIUM_AUDIO.has(c) || c.startsWith('pcm_');
};

// The copy that ships with the app: extraResources puts vendor/ffmpeg/win-x64
// in resources/ffmpeg when packaged; in development it is read from the repo.
function bundledFfmpegDir() {
  const sub = process.platform === 'win32' ? 'win-x64' : process.platform === 'darwin' ? 'mac' : 'linux';
  return app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg')
    : path.join(app.getAppPath(), 'vendor', 'ffmpeg', sub);
}

// Where to look for ffmpeg, in order. A user-set path wins (handled in
// resolveAudioTools), then the copy bundled with the app, then PATH, then the
// usual install locations, then a copy the user dropped into our userData folder.
function ffmpegSearchDirs() {
  const dirs = [];
  const add = (dir, source) => { if (dir) dirs.push({ dir: dir.replace(/^"|"$/g, ''), source }); };
  add(bundledFfmpegDir(), 'bundled with FusionStream');
  for (const d of String(process.env.PATH || '').split(path.delimiter)) add(d.trim(), 'PATH');
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local');
    add('C:\\ffmpeg\\bin', 'common location');
    add(path.join(pf, 'ffmpeg', 'bin'), 'common location');
    add(path.join(pf86, 'ffmpeg', 'bin'), 'common location');
    add('C:\\ProgramData\\chocolatey\\bin', 'common location');
    add(path.join(app.getPath('home'), 'scoop', 'shims'), 'common location');
    add(path.join(local, 'Microsoft', 'WinGet', 'Links'), 'common location');
  } else {
    for (const d of ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin', '/snap/bin']) add(d, 'common location');
  }
  // Last resort: a manual copy in the app's own data folder (never downloaded automatically).
  add(path.join(app.getPath('userData'), 'ffmpeg'), 'app data folder');
  return dirs;
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// Accepts either the ffmpeg executable itself or the folder holding it.
function fromUserPath(custom, name) {
  const p = path.resolve(custom);
  if (isFile(p)) {
    const dir = path.dirname(p);
    const base = path.basename(p);
    if (new RegExp(`^ffmpeg${EXE ? '\\' + EXE : ''}$`, 'i').test(base)) {
      const sibling = path.join(dir, name + EXE);
      return name === 'ffmpeg' ? p : (isFile(sibling) ? sibling : null);
    }
    // Some other executable was given; try its folder.
    const inDir = path.join(dir, name + EXE);
    return isFile(inDir) ? inDir : null;
  }
  const inDir = path.join(p, name + EXE);
  return isFile(inDir) ? inDir : null;
}

let toolCache = { key: null, at: 0, value: null };

// Returns { ffmpeg, ffprobe, source, error }. Never throws: the renderer uses this
// to decide whether to offer the fix at all.
function resolveAudioTools(customPath = '') {
  const custom = typeof customPath === 'string' ? customPath.trim() : '';
  const key = custom;
  if (toolCache.key === key && Date.now() - toolCache.at < 10000) return toolCache.value;

  let value;
  if (custom) {
    const ffmpeg = fromUserPath(custom, 'ffmpeg');
    value = ffmpeg
      ? { ffmpeg, ffprobe: fromUserPath(custom, 'ffprobe'), source: 'Settings' }
      : { ffmpeg: null, ffprobe: null, source: null, error: 'The ffmpeg path in Settings does not point at ffmpeg.' };
  } else {
    value = { ffmpeg: null, ffprobe: null, source: null };
    for (const { dir, source } of ffmpegSearchDirs()) {
      const ffmpeg = path.join(dir, 'ffmpeg' + EXE);
      if (!isFile(ffmpeg)) continue;
      const ffprobe = path.join(dir, 'ffprobe' + EXE);
      value = { ffmpeg, ffprobe: isFile(ffprobe) ? ffprobe : null, source };
      break;
    }
    // ffmpeg and ffprobe are occasionally installed in different folders.
    if (value.ffmpeg && !value.ffprobe) {
      for (const { dir } of ffmpegSearchDirs()) {
        const ffprobe = path.join(dir, 'ffprobe' + EXE);
        if (isFile(ffprobe)) { value.ffprobe = ffprobe; break; }
      }
    }
  }
  toolCache = { key, at: Date.now(), value };
  return value;
}

// Runs a short-lived tool and resolves with its stdout. Always killed on timeout.
function runTool(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } reject(new Error('Timed out.')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split('\n').pop() || `Exited with code ${code}.`));
    });
  });
}

// `-c:v copy` can only start at a keyframe, and ffmpeg silently rewinds to the
// one before the requested time (a whole GOP, often 10 s). The remuxed stream
// also always starts its timeline at 0 - Chromium refuses a fragmented MP4 whose
// first sample carries the original timestamps (verified: it loads nothing) - so
// the renderer has to add the offset back itself. Asking ffprobe for the keyframe
// ffmpeg will land on makes that offset exact. One tiny range read, ~80 ms.
async function keyframeAtOrBefore(ffprobe, url, offset) {
  if (!ffprobe || !(offset > 1)) return null;
  try {
    const out = await runTool(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'packet=pts_time', '-of', 'csv=p=0',
      '-read_intervals', `${offset.toFixed(3)}%+#1`,
      url
    ], 10000);
    const t = Number(String(out).trim().split(/[\s,]+/)[0]);
    return Number.isFinite(t) && t >= 0 && t <= offset + 0.5 ? t : null;
  } catch {
    return null; // fall back to the requested offset
  }
}

// ffmpeg jobs that are remuxing a stream right now. The HTTP route below owns the
// process: it is spawned when the player connects and killed when it disconnects.
const MAX_FIX_JOBS = 2;
const fixJobs = new Map(); // id -> { exe, url, offset, proc, reaper }

function killFixJob(id) {
  const job = fixJobs.get(id);
  if (!job) return;
  fixJobs.delete(id);
  clearTimeout(job.reaper);
  if (job.proc) { try { job.proc.kill('SIGKILL'); } catch { /* already gone */ } }
  job.proc = null;
}

function killAllFixJobs() {
  for (const id of [...fixJobs.keys()]) killFixJob(id);
}

// Forget a job that has no ffmpeg running and no reader, so an abandoned remux
// (the player moved on without saying so) can't sit in the map until quit.
function armReaper(id) {
  const job = fixJobs.get(id);
  if (!job) return;
  clearTimeout(job.reaper);
  job.reaper = setTimeout(() => { if (!job.proc) killFixJob(id); }, 30000);
}

function serveFixedAudio(id, req, res) {
  const job = fixJobs.get(id);
  if (!job) { res.writeHead(404); return res.end(); }
  clearTimeout(job.reaper);
  // Only one reader per job: Chromium sometimes opens, drops and reopens the stream.
  if (job.proc) { try { job.proc.kill('SIGKILL'); } catch { /* already gone */ } job.proc = null; }

  // Fragmented MP4: the moov box is written up front (empty_moov) and every
  // keyframe starts a new fragment, so Chromium can start playing before ffmpeg
  // has finished. The length is unknown, so the response is chunked and
  // byte-range requests are refused; the renderer keeps its own timeline and
  // restarts the job when the user seeks.
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(200);
  if (req.method === 'HEAD') return res.end();

  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    // Input seeking: fast, and already snapped to a keyframe by the caller.
    ...(job.offset > 1 ? ['-ss', job.offset.toFixed(3)] : []),
    '-i', job.url,
    '-map', '0:v:0?', '-map', `0:a:${job.track || 0}?`,
    '-c:v', 'copy',
    '-c:a', 'aac', '-ac', '2', '-b:a', '192k',
    // faststart is deliberately absent: it needs a seekable output and does nothing on a pipe.
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1'
  ];
  const proc = spawn(job.exe, args, { windowsHide: true });
  job.proc = proc;
  let err = '';
  proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  proc.on('error', (e) => { console.error('[audio-fix] could not start ffmpeg:', e.message); res.destroy(); });
  proc.on('close', (code) => {
    if (job.proc === proc) { job.proc = null; armReaper(id); }
    if (code) console.error(`[audio-fix] ffmpeg exited with ${code}`, err.trim());
    if (!res.writableEnded) res.end();
  });
  proc.stdout.on('error', () => { /* pipe closed by the player */ });
  proc.stdout.pipe(res);
  res.on('close', () => {
    if (job.proc !== proc) return;
    job.proc = null;
    try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    armReaper(id);
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

function assertHttpUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed.');
  return u;
}

// Built-in addons, reachable from the renderer as fusion://<name>/...
const BUILTIN_ADDONS = STORE_EDITION ? { archive } : { archive, piratebay, providers: providerHost };

function requireFullEdition() {
  if (STORE_EDITION) throw new Error('Not available in the Microsoft Store edition.');
}
handle('providers:info', async () => { requireFullEdition(); return providerHost.publicInfo(); });
handle('providers:update', async () => { requireFullEdition(); return providerHost.updateFromGitHub({ force: true }); });
handle('providers:setOverrides', async (map) => {
  if (STORE_EDITION) return null; // called at startup; nothing to configure
  providerHost.setOverrides(map);
  return providerHost.publicInfo();
});
handle('providers:openEmbed', async (providerId, url, title) => {
  requireFullEdition();
  return providerHost.openEmbed(String(providerId), String(url), String(title || '').slice(0, 120));
});

handle('net:fetch', async (url, asText) => {
  if (typeof url === 'string' && url.startsWith('fusion://')) {
    const u = new URL(url);
    const addon = BUILTIN_ADDONS[u.hostname];
    if (!addon) throw new Error('Unknown built-in addon.');
    return addon.handle(u.pathname);
  }
  const res = await fetch(assertHttpUrl(url), {
    signal: AbortSignal.timeout(20000),
    headers: { 'User-Agent': 'FusionStream/2.0' }
  });
  if (!res.ok) throw new Error(`Request failed (HTTP ${res.status})`);
  return asText ? res.text() : res.json();
});

handle('torrent:start', async ({ infoHash, fileIdx, sources, filename } = {}) => {
  if (typeof infoHash !== 'string' || !/^[a-f0-9]{40}$/i.test(infoHash)) throw new Error('Invalid info hash.');
  const hash = infoHash.toLowerCase();

  // Only one active torrent at a time keeps bandwidth focused on what's playing,
  // so any torrent we warmed up for a different stream goes now. The one being
  // played is kept exactly as it is: a warmed torrent is never re-added or
  // restarted, it just stops being warm and becomes the active one.
  for (const other of [...torrents.keys()]) if (other !== hash) destroyTorrent(other);
  warm.delete(hash);

  const torrent = addTorrent(hash, Array.isArray(sources) ? sources : []);
  await waitReady(torrent);

  const idx = pickFileIndex(torrent, Number.isInteger(fileIdx) ? fileIdx : undefined, filename);
  const file = torrent.files[idx];
  file.select();
  // Players read the file's tail (MP4 moov / MKV cues) right after the head,
  // so grab both ends up front to make the first seek and start instant.
  // Warm-up has usually done this already; select/critical are idempotent enough
  // that repeating them costs nothing.
  selectEnds(torrent, idx);

  return {
    url: `http://127.0.0.1:${serverPort}/${TOKEN}/${hash}/${idx}/${encodeURIComponent(file.name)}`,
    fileName: file.name,
    size: file.length
  };
});

handle('torrent:stats', async (infoHash) => {
  const torrent = torrents.get(String(infoHash).toLowerCase());
  if (!torrent) return null;
  return {
    ready: torrent.ready,
    peers: torrent.numPeers,
    downloadSpeed: torrent.downloadSpeed,
    uploadSpeed: torrent.uploadSpeed,
    downloaded: torrent.downloaded,
    progress: torrent.progress,
    readAhead: readAheadBytes(torrent.infoHash)
  };
});

// Start peer discovery for a stream the user is looking at but has not played.
// Cheap and silent: no error is reported, because nothing is waiting on it.
handle('torrent:warm', async ({ infoHash, sources, filename, fileIdx } = {}) => {
  if (!WebTorrent) return false; // Store edition: no torrent engine
  if (typeof infoHash !== 'string' || !/^[a-f0-9]{40}$/i.test(infoHash)) return false;
  warmTorrent(infoHash.toLowerCase(), { sources, filename, fileIdx });
  return true;
});

// Cancels warm-up. With no argument it drops every warmed torrent and leaves the
// one that is playing alone, which is what navigating away should do.
handle('torrent:unwarm', async (infoHash) => {
  if (typeof infoHash === 'string' && /^[a-f0-9]{40}$/i.test(infoHash)) destroyTorrent(infoHash.toLowerCase());
  else for (const hash of [...warm.keys()]) destroyTorrent(hash);
  return true;
});

// The renderer's measured bitrate (file bytes per second of video) sizes the
// read-ahead window. Ignored unless it is a believable video bitrate.
handle('torrent:tune', async ({ infoHash, bytesPerSecond } = {}) => {
  if (typeof infoHash !== 'string' || !/^[a-f0-9]{40}$/i.test(infoHash)) return 0;
  const bps = Number(bytesPerSecond);
  // 50 kbps to 400 Mbps: anything outside that is a bad duration, not a bitrate.
  if (!Number.isFinite(bps) || bps < 6000 || bps > 50e6) return 0;
  bitrates.set(infoHash.toLowerCase(), bps);
  return readAheadBytes(infoHash.toLowerCase());
});

handle('torrent:stopAll', async () => {
  killAllFixJobs(); // the player closed, so nothing can be reading a remux
  for (const hash of [...torrents.keys()]) destroyTorrent(hash);
  return true;
});

handle('shell:open', async (url) => {
  const u = new URL(url);
  if (!['http:', 'https:', 'magnet:'].includes(u.protocol)) throw new Error('Unsupported link.');
  await shell.openExternal(u.toString());
  return true;
});

function findPlayer(customPath) {
  if (customPath) {
    if (!fs.existsSync(customPath)) throw new Error('The external player path in Settings does not exist.');
    return customPath;
  }
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'VideoLAN', 'VLC', 'vlc.exe')
      ]
    : process.platform === 'darwin'
      ? ['/Applications/VLC.app/Contents/MacOS/VLC']
      : ['/usr/bin/vlc', '/snap/bin/vlc'];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('VLC was not found. Install VLC or set the player path in Settings.');
  return found;
}

handle('player:external', async (url, customPath) => {
  assertHttpUrl(url);
  const exe = findPlayer(customPath);
  // Arguments are passed as an array (no shell), so the URL can't inject commands.
  const child = spawn(exe, [url], { detached: true, stdio: 'ignore' });
  child.on('error', (err) => console.error('[player]', err.message));
  child.unref();
  return true;
});

// --- Audio fix IPC ---------------------------------------------------------
handle('audio:tools', async (customPath) => {
  const t = resolveAudioTools(customPath);
  return { ffmpeg: t.ffmpeg, ffprobe: t.ffprobe, source: t.source, error: t.error || null };
});

// Reads the real audio codec of a stream. Best effort: returns { available: false }
// when ffprobe is missing, and throws on a failed or slow probe so the caller can
// fall back to its own guess. Playback never waits for this.
handle('audio:probe', async (url, customPath) => {
  assertHttpUrl(url);
  const { ffprobe } = resolveAudioTools(customPath);
  if (!ffprobe) return { available: false };
  const out = await runTool(ffprobe, [
    '-v', 'error', '-hide_banner',
    '-analyzeduration', '4000000', '-probesize', '6000000',
    '-print_format', 'json', '-show_streams',
    url
  ], 15000);
  const streams = JSON.parse(out).streams || [];
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const video = streams.find((s) => s.codec_type === 'video');
  // Chromium plays the first audio track (or the one flagged default).
  const first = audio.find((s) => s.disposition?.default) || audio[0] || null;
  // Every audio track, in the order ffmpeg's `0:a:<n>` mapping uses, so the
  // player can offer a track picker. Switching track always goes through the
  // remux: Chromium exposes no way to select one itself.
  const audioTracks = audio.map((s, i) => ({
    index: i,
    codec: s.codec_name || '',
    profile: s.profile || '', // e.g. "DTS-HD MA", "Dolby TrueHD + Dolby Atmos"
    channels: s.channels || 0,
    layout: s.channel_layout || '',
    language: s.tags?.language || s.tags?.LANGUAGE || '',
    title: s.tags?.title || s.tags?.TITLE || '',
    isDefault: Boolean(s.disposition?.default),
    decodable: canChromiumDecode(s.codec_name)
  }));
  return {
    available: true,
    hasAudio: audio.length > 0,
    tracks: audio.length,
    audioTracks,
    // The file's default track (flagged default, else the first), as an index into
    // audioTracks. Chromium itself ignores the MKV default flag, so the renderer
    // switches to this track once the probe is in.
    nativeIndex: first ? Math.max(0, audio.indexOf(first)) : -1,
    codec: first?.codec_name || '',
    channels: first?.channels || 0,
    layout: first?.channel_layout || '',
    decodable: first ? canChromiumDecode(first.codec_name) : null,
    videoCodec: video?.codec_name || ''
  };
});

// Registers a remux job and returns the local URL to play. ffmpeg itself only
// starts once the player connects to that URL.
handle('audio:fixStart', async ({ url, offset = 0, track = 0, ffmpegPath } = {}) => {
  assertHttpUrl(url);
  const { ffmpeg, ffprobe, error } = resolveAudioTools(ffmpegPath);
  if (!ffmpeg) throw new Error(error || 'The bundled ffmpeg could not be found. Reinstall FusionStream or set its path in Settings.');
  const wanted = Math.max(0, Number(offset) || 0);
  const startedAt = (await keyframeAtOrBefore(ffprobe, url, wanted)) ?? wanted;
  // Which audio track to take. Anything odd falls back to the first one.
  const wantedTrack = Number.isInteger(track) && track >= 0 && track < 64 ? track : 0;
  // Hard cap: drop the oldest job rather than pile up encoders.
  while (fixJobs.size >= MAX_FIX_JOBS) killFixJob(fixJobs.keys().next().value);
  const id = crypto.randomBytes(8).toString('hex');
  const job = { exe: ffmpeg, url, offset: startedAt, track: wantedTrack, proc: null, reaper: null };
  // If the player never connects (navigated away mid-request), forget the job.
  job.reaper = setTimeout(() => { if (!job.proc) killFixJob(id); }, 30000);
  fixJobs.set(id, job);
  // startedAt is where the remuxed stream really begins; the renderer shows that.
  return { id, startedAt, url: `http://127.0.0.1:${serverPort}/${TOKEN}/fix/${id}/stream.mp4` };
});

handle('audio:fixStop', async (id) => {
  if (typeof id === 'string' && id) killFixJob(id.toLowerCase());
  else killAllFixJobs();
  return true;
});

handle('app:info', async () => ({ version: app.getVersion(), cacheDir: CACHE_DIR, storeEdition: STORE_EDITION }));

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 860,
    minWidth: 360,
    minHeight: 560,
    backgroundColor: '#050807',
    title: 'FusionStream',
    icon: APP_ICON,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.removeMenu();
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // Fallback in case ready-to-show never fires (renderer hang).
  setTimeout(() => { if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show(); }, 3000);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // A dead or closed renderer can't be reading a remux any more. (A reload is
  // covered too: the HTTP response closes, which kills the ffmpeg process.)
  mainWindow.webContents.on('render-process-gone', killAllFixJobs);
  mainWindow.on('closed', killAllFixJobs);

  // Never navigate the app window away; open web links in the browser.
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Surface renderer warnings/errors in the terminal.
  mainWindow.webContents.on('console-message', (e) => {
    if (e.level === 'warning' || e.level === 'error') console.log(`[renderer:${e.level}] ${e.message} (${e.sourceId}:${e.lineNumber})`);
  });
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') mainWindow.webContents.toggleDevTools();
  });
}

// ---------------------------------------------------------------------------
// One-click addon install links
//   fusionstream://install?url=https://host/manifest.json   (our own links)
//   fusionstream://host/path/manifest.json                   (short form)
//   stremio://host/path/manifest.json                        (full edition only)
// The link is only turned into an https manifest URL here; the renderer shows the
// addon's details and asks the user before anything is installed.
// ---------------------------------------------------------------------------
const PROTOCOLS = STORE_EDITION ? ['fusionstream'] : ['fusionstream', 'stremio'];
let pendingInstall = null;

function linkToManifest(link) {
  try {
    const u = new URL(link);
    const scheme = u.protocol.replace(':', '');
    if (!PROTOCOLS.includes(scheme)) return null;
    let target;
    if (scheme === 'fusionstream' && (u.hostname === 'install' || u.hostname === 'addon')) {
      target = u.searchParams.get('url') || '';
      if (target.startsWith('stremio://')) target = 'https://' + target.slice('stremio://'.length);
    } else {
      target = 'https://' + link.slice(u.protocol.length + 2);
    }
    const t = new URL(target);
    if (t.protocol !== 'https:' || !t.hostname) return null;
    if (!/\/manifest\.json$/i.test(t.pathname)) t.pathname = t.pathname.replace(/\/+$/, '') + '/manifest.json';
    return t.toString();
  } catch {
    return null;
  }
}

function handleLink(link) {
  const manifestUrl = linkToManifest(link);
  if (!manifestUrl) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('addon:install-request', manifestUrl);
  } else {
    pendingInstall = manifestUrl; // delivered when the renderer asks on startup
  }
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
}

const findLink = (argv) => argv.find((a) => PROTOCOLS.some((p) => String(a).toLowerCase().startsWith(p + '://')));

// Exposes HTMLMediaElement.audioTracks, so the player can switch between a
// file's audio tracks natively (instant, seekable) instead of remuxing.
app.commandLine.appendSwitch('enable-blink-features', 'AudioVideoTracks');

// One running copy: a second launch (from a link) hands its link to the first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = findLink(argv);
    if (link) handleLink(link);
    else if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
}
app.on('open-url', (e, url) => { e.preventDefault(); handleLink(url); }); // macOS

handle('addon:pending-install', async () => {
  const url = pendingInstall;
  pendingInstall = null;
  return url;
});

function registerProtocols() {
  // The Store package declares fusionstream:// in its AppX manifest instead, and the
  // local Store test (FUSION_STORE=1) must not take over the full edition's handler.
  if (STORE_EDITION) return;
  for (const p of PROTOCOLS) {
    if (process.defaultApp) {
      // Running from source (npm start): register electron.exe + this app folder.
      app.setAsDefaultProtocolClient(p, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(p);
    }
  }
}

app.whenReady().then(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  registerProtocols();
  const startLink = findLink(process.argv);
  if (startLink) pendingInstall = linkToManifest(startLink);
  refreshTrackers(); // background; streams started before it finishes use the built-in list
  if (!STORE_EDITION) {
    providerHost.setIcon(APP_ICON);
    providerHost.loadProviders();
    providerHost.updateFromGitHub(); // background: picks up new providers pushed to the repo
  }
  await startServer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  killAllFixJobs();
  for (const hash of [...torrents.keys()]) destroyTorrent(hash);
  try { client?.destroy(); } catch { /* ignore */ }
  if (!STORE_EDITION) providerHost.closeAll?.();
  server.close();
  // Only our own temp cache folder is removed.
  try { fs.rmSync(CACHE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

// --- TEMP VERIFICATION HARNESS (remove before shipping) -------------------
// Enabled only with FS_HARNESS=<dir>. Polls <dir> for cmd-*.json files:
//   { "js": "<renderer expression>", "shot": "name.png", "width": 1400, "height": 860 }
// and writes res-<n>.json with the result.
if (process.env.FS_HARNESS) {
  const hdir = process.env.FS_HARNESS;
  let busy = false;
  setInterval(async () => {
    if (busy || !mainWindow || mainWindow.isDestroyed()) return;
    let files = [];
    try { files = fs.readdirSync(hdir).filter((f) => /^cmd-.*\.json$/.test(f)).sort(); } catch { return; }
    if (!files.length) return;
    busy = true;
    const f = files[0];
    const full = path.join(hdir, f);
    const out = { cmd: f, ok: true };
    try {
      const c = JSON.parse(fs.readFileSync(full, 'utf8'));
      fs.unlinkSync(full);
      if (c.width) { mainWindow.setContentSize(c.width, c.height || 860); await new Promise((r) => setTimeout(r, 700)); }
      if (c.js) out.value = await mainWindow.webContents.executeJavaScript(c.js, true);
      if (c.key) {
        mainWindow.focus();
        const mods = c.shift ? ['shift'] : [];
        mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: c.key, modifiers: mods });
        mainWindow.webContents.sendInputEvent({ type: 'char', keyCode: c.key, modifiers: mods });
        mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: c.key, modifiers: mods });
        await new Promise((r) => setTimeout(r, 250));
      }
      if (c.after) out.after = await mainWindow.webContents.executeJavaScript(c.after, true);
      if (c.wait) await new Promise((r) => setTimeout(r, c.wait));
      if (c.shot) {
        const img = await mainWindow.capturePage();
        fs.writeFileSync(path.join(hdir, c.shot), img.toPNG());
        out.shot = c.shot;
      }
    } catch (err) {
      out.ok = false;
      out.error = String(err && err.message || err);
      try { fs.unlinkSync(full); } catch { /* already gone */ }
    }
    fs.writeFileSync(path.join(hdir, 'res-' + f.replace(/^cmd-/, '')), JSON.stringify(out));
    busy = false;
  }, 250);
}
// --- END TEMP VERIFICATION HARNESS ---------------------------------------
