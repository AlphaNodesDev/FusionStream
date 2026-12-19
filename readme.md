# 🎬 FusionStream

**FusionStream** is a desktop media center for Windows. It finds movies and series
through Stremio-compatible addons and plays them in its own player, with torrent
streaming built in.

<p align="center">
  <img src="https://github.com/user-attachments/assets/c238fb8d-24e1-437c-b6a1-19d24004b937" width="100" />
</p>

<p align="center">
  <a href="https://github.com/AlphaNodesDev/FusionStream/releases/latest"><b>⬇ Download the latest version for Windows</b></a>
</p>

---

## 🚀 Features

- 🧩 **Addons and Addon Store**
  Catalogs, details, streams and subtitles come from addons. Install them with one
  click from the built-in store, or from any `fusionstream://` link.

- ⚡ **Torrent streaming in the app**
  Streams start while they download. FusionStream starts looking for peers while you
  read the details page, and "Best match" picks a healthy, smooth-playing stream.

- 🗣️ **Audio languages**
  Every stream shows its audio languages. Filter the list by language, set a
  preferred language, and switch between a file's audio tracks while it plays.

- 🔊 **Sound for Dolby and DTS files**
  Dolby (AC3, EAC3, TrueHD) and DTS audio is converted on the fly with the bundled
  ffmpeg, so those files don't play silent.

- 💬 **Subtitles**
  Subtitles are grouped by language, with a version switcher for releases whose first
  subtitle file is out of sync. Press **C** to turn them on or off.

- 📚 **Library and progress**
  Save titles, continue where you stopped, and go straight to the next episode.

---

## 🛠️ Building from source

The app is in `FS V5/` (Electron).

```powershell
cd "FS V5"
npm install
npm start
```

If `npm start` says Electron failed to install, run `node node_modules/electron/install.js` once.

**ffmpeg** (about 150 MB) is not stored in the repo. Download
`ffmpeg-master-latest-win64-lgpl-shared` from
[BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases) and copy
`ffmpeg.exe`, `ffprobe.exe` and the DLLs from its `bin` folder into
`FS V5/vendor/ffmpeg/win-x64/`. See [`FS V5/vendor/ffmpeg/NOTICE.md`](FS%20V5/vendor/ffmpeg/NOTICE.md).
Without it the app still runs, but Dolby/DTS audio is not converted.

| Build | Command (in `FS V5`) | Output |
| --- | --- | --- |
| Windows installer | `npx electron-builder --win nsis "--config.npmRebuild=false"` | `dist/FusionStream-<version>-setup.exe` |
| Microsoft Store package | `npm run build:store` | `dist/FusionStream-<version>-store.appx` |

Each Microsoft Store upload needs a higher version: run `npm version <x.y.z> --no-git-tag-version` first.

## 📁 Repository layout

| Path | What it is |
| --- | --- |
| `FS V5/` | The app |
| `providers/` | Web player providers. The app downloads updates to them from here. |
| `addons/catalog.json` | The list shown in the Addon Store |
| `news.json`, `providers.json`, `plugins/` | Read by older FusionStream versions (1.x–2.0.0). Keep them at these paths. |
| `PRIVACY.md` | Privacy policy, linked from the app's Settings |

---

## ⚠️ Disclaimer

> FusionStream does **not host** or stream any media content itself.
> All content is fetched from **third-party public sources** through addons.
> This project is intended **for educational and development purposes only**.
> We do not encourage piracy or unauthorized use of copyrighted material.
> Please comply with your local laws and the terms of use of the services you access.

---

MIT License · **Made with ❤️ by AlphaNodesDev**
