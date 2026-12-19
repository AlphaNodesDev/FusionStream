// Microsoft Store (AppX/MSIX) build config.
// Extends package.json "build", but leaves out the bundled torrent/web providers
// and the Pirate Bay addon so the Store package doesn't contain them at all.
const pkg = require('./package.json');

module.exports = {
  ...pkg.build,
  // No bundled web providers here, but ffmpeg still ships: the Store edition
  // plays direct links that can carry Dolby/DTS audio, and a Store app may not
  // download executable code at runtime, so it has to be in the package.
  extraResources: [
    { from: 'vendor/ffmpeg/win-x64', to: 'ffmpeg' },
    { from: 'vendor/ffmpeg/LICENSE.txt', to: 'ffmpeg/LICENSE.txt' }
  ],
  files: [
    ...pkg.build.files,
    '!addons/piratebay.js',
    '!providers-host.js',
    '!src/assets/piratebay.svg',
    '!node_modules/webtorrent/**',
    '!node_modules/@ghostery/**'
  ]
};
