// Static checks for the FS V5 UI rework: assets, CSS invariants, class coverage, contrast, installer script.
// Usage: node scripts/verify-ui.mjs   (exit 1 + list of failures on any problem)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));
const failures = [];
const fail = (msg) => failures.push(msg);

// ---- Assets ----
const pngSize = (p) => { const b = fs.readFileSync(path.join(root, p)); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), type: b[25] }; };
const bmpInfo = (p) => { const b = fs.readFileSync(path.join(root, p)); return { w: b.readInt32LE(18), h: Math.abs(b.readInt32LE(22)), bpp: b.readUInt16LE(28) }; };
const icoHas256 = (p) => { const b = fs.readFileSync(path.join(root, p)); const n = b.readUInt16LE(4); for (let i = 0; i < n; i++) if (b[6 + 16 * i] === 0) return true; return false; };

const pngs = {
  'build/icon.png': [512, 512], 'src/assets/app-icon-256.png': [256, 256], 'src/assets/favicon-32.png': [32, 32],
  'src/assets/logo-mark.png': [512, 512], 'src/assets/logo-mark-256.png': [256, 256],
  'build/appx/StoreLogo.png': [50, 50], 'build/appx/Square44x44Logo.png': [44, 44], 'build/appx/Square150x150Logo.png': [150, 150],
  'build/appx/Wide310x150Logo.png': [310, 150], 'build/appx/SmallTile.png': [71, 71], 'build/appx/LargeTile.png': [310, 310]
};
for (const [p, [w, h]] of Object.entries(pngs)) {
  if (!exists(p)) { fail(`missing asset ${p}`); continue; }
  const s = pngSize(p);
  if (s.w !== w || s.h !== h) fail(`${p} is ${s.w}x${s.h}, expected ${w}x${h}`);
  if (p.startsWith('build/appx/') && s.type !== 6) fail(`${p} is not RGBA (colour type ${s.type})`);
}
const bmps = {
  'build/installerSidebar.bmp': [164, 314], 'build/uninstallerSidebar.bmp': [164, 314], 'build/installerHeader.bmp': [150, 57],
  'build/installer/fs-logo-96.bmp': [96, 96], 'build/installer/fs-btn-install.bmp': [280, 44], 'build/installer/fs-btn-launch.bmp': [280, 44]
};
for (const [p, [w, h]] of Object.entries(bmps)) {
  if (!exists(p)) { fail(`missing asset ${p}`); continue; }
  const s = bmpInfo(p);
  if (s.w !== w || s.h !== h || s.bpp !== 24) fail(`${p} is ${s.w}x${s.h}@${s.bpp}, expected ${w}x${h}@24`);
}
for (const p of ['build/icon.ico', 'src/assets/app-icon.ico']) if (!exists(p) || !icoHas256(p)) fail(`${p} missing or has no 256 entry`);
const appx = exists('build/appx') ? fs.readdirSync(path.join(root, 'build/appx')).sort() : [];
const appxWant = ['LargeTile.png', 'SmallTile.png', 'Square150x150Logo.png', 'Square44x44Logo.png', 'StoreLogo.png', 'Wide310x150Logo.png'];
if (appx.join() !== appxWant.join()) fail(`build/appx has ${appx.join(', ')}`);
if (exists('src/assets/logo.png')) fail('src/assets/logo.png should be deleted');

// ---- Old references ----
const srcFiles = ['main.js', 'providers-host.js', 'src/index.html', 'src/app.js', 'src/styles.css'];
for (const f of srcFiles) {
  const t = read(f);
  for (const bad of ['assets/logo.png', 'var(--green', "'build', process.platform"]) if (t.includes(bad)) fail(`${f} still contains ${bad}`);
}

// ---- CSS ----
const css = read('src/styles.css');
const html = read('src/index.html');
const js = read('src/app.js');
const rootBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] || '';
const token = (n) => rootBlock.match(new RegExp(`--${n}:\\s*(#[0-9a-fA-F]{6})`))?.[1];
const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const pairs = [['c-text', 'c-bg-0', 7], ['c-text-2', 'c-bg-0', 4.5], ['c-text-2', 'c-bg-2', 4.5], ['c-text-2', 'c-bg-3', 4.5],
  ['c-text-3', 'c-bg-2', 4.5], ['c-on-brand', 'c-brand-500', 4.5], ['c-brand-500', 'c-bg-0', 4.5], ['c-focus', 'c-bg-0', 3]];
for (const [a, b, min] of pairs) {
  const ca = token(a), cb = token(b);
  if (!ca || !cb) { fail(`token --${!ca ? a : b} missing from :root`); continue; }
  const r = contrast(ca, cb);
  if (r < min) fail(`contrast --${a}/--${b} = ${r.toFixed(2)} < ${min}`);
}
if (!/@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(css)) fail('no prefers-reduced-motion block');

const invariants = ['.hidden', '.toast.show', '.toast.error', '.player-flash.go', '.player-flash.side-left', '.player-flash.side-right', '.btn.small',
  '.hero-slide.active', '.hero-dot.active', '.nav-item.active', '.tab.active', '.pill.active', '.page-enter',
  '.player.hidden', '.player.idle', '.player.playing', '.player-status.error', '.stream.is-best', '.sr-only', '.skip-link', 'var(--i',
  '.is-loaded', '.is-broken', 'body.is-onboarding', '.is-paused', '.is-done'];
for (const s of invariants) if (!css.includes(s)) fail(`styles.css lacks ${s}`);

// Every static class token used in markup must have a selector in styles.css (design-review finding 1).
const markup = html + js;
const tokens = new Set();
for (const m of markup.matchAll(/class(?:Name)?\s*=\s*["'`]([^"'`]+)/g)) {
  // Drop template expressions (closed or cut off by a quote) and prefixes like "seed-${x}" (covered below).
  for (const t of m[1].replace(/\$\{[^}]*\}/g, ' ').replace(/\$\{.*$/, ' ').split(/\s+/)) if (/^[a-z][\w-]*[a-z0-9]$/i.test(t)) tokens.add(t);
}
for (const m of markup.matchAll(/classList\.(?:add|toggle|remove)\('([\w-]+)'/g)) tokens.add(m[1]);
// Dynamic class names built from data.
for (const q of ['4k', '1080p', '720p', '480p', 'other', 'web']) tokens.add('q-' + q);
for (const h of ['good', 'ok', 'low']) tokens.add('seed-' + h);
const ALLOW = new Set(['store-edition', 'q-480p', 'q-other', 'is-onboarding' /* styled as body.is-onboarding */, 'side-left', 'side-right' /* checked above */]);
const missing = [...tokens].filter((t) => !ALLOW.has(t) && !new RegExp(`\\.${t.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
if (missing.length) fail(`styles.css has no rule for: ${missing.join(', ')}`);

// ---- Templates ----
for (const m of markup.matchAll(/<img\b[^>]*>/g)) if (!/\salt=/.test(m[0])) fail(`<img> without alt: ${m[0].slice(0, 60)}`);
if (js.includes('skEpisodesHtml')) fail('skEpisodesHtml should not exist');
for (const m of js.matchAll(/function (sk\w+Html)\(/g)) {
  const n = (js.match(new RegExp(`${m[1]}\\(`, 'g')) || []).length;
  if (n < 2) fail(`${m[1]} is defined but never called`);
}
const startFn = js.match(/const start = \(\) => \{[\s\S]*?\n {2}\};/)?.[0] || '';
if (!/isStopped\(\)/.test(startFn) || !/reduceMotion\.matches/.test(js.match(/const isStopped[^\n]*/)?.[0] || '')) fail('renderHero start() is missing the reduced-motion gate');

// ---- package.json ----
const pkg = JSON.parse(read('package.json'));
const nsis = pkg.build.nsis;
for (const k of ['include', 'installerIcon', 'uninstallerIcon', 'installerHeaderIcon', 'installerSidebar', 'uninstallerSidebar', 'installerHeader']) {
  if (!nsis[k] || !exists(nsis[k])) fail(`nsis.${k} path missing: ${nsis[k]}`);
}
if (!pkg.build.files.includes('!scripts/**')) fail('build.files lacks !scripts/**');
if (nsis.allowToChangeInstallationDirectory !== false) fail('allowToChangeInstallationDirectory must be false');

// ---- installer.nsh ----
if (exists('build/installer.nsh')) {
  const nsh = read('build/installer.nsh');
  for (const m of ['customWelcomePage', 'customFinishPage', 'customInstallMode', 'customPageAfterChangeDir']) if (!new RegExp(`!macro ${m}\\b`).test(nsh)) fail(`installer.nsh lacks !macro ${m}`);
  if (nsh.includes('StrContains')) fail('installer.nsh must not use StrContains');
  if (!nsh.includes('1046')) fail('installer.nsh does not hide control 1046');
  if (!nsh.includes('SetAutoClose true')) fail('installer.nsh lacks SetAutoClose true');
  if (!nsh.includes('ExecShellAsUser')) fail('installer.nsh lacks ExecShellAsUser');
  if (/^\s*ExecShell\s/m.test(nsh)) fail('installer.nsh uses plain ExecShell');
  let macro = 0, un = 0;
  for (const line of nsh.split(/\r?\n/)) {
    const l = line.trim();
    if (/^!macro\s/.test(l)) macro++;
    else if (/^!macroend/.test(l)) macro--;
    else if (/^!ifdef BUILD_UNINSTALLER/.test(l)) un++;
    else if (/^Function\s/.test(l) && !macro && !/^Function un\./.test(l)) fail(`top-level Function outside a macro: ${l}`);
  }
} else fail('build/installer.nsh missing');

if (failures.length) {
  console.log(`verify-ui: ${failures.length} problem(s)\n - ` + failures.join('\n - '));
  process.exit(1);
}
console.log('verify-ui: all checks passed');
