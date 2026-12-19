# ffmpeg bundled with FusionStream

FusionStream ships `ffmpeg` and `ffprobe` so that files with Dolby (AC3/EAC3/TrueHD)
or DTS audio play with sound in the built-in player. Chromium, which the player is
built on, has no decoder for those formats, so the audio is converted to stereo AAC
on the fly while the video is copied untouched.

## What is included

- `win-x64/ffmpeg.exe`, `win-x64/ffprobe.exe` and the shared libraries they need
  (`avcodec`, `avformat`, `avfilter`, `avdevice`, `avutil`, `swresample`, `swscale`).
- `ffplay.exe` is deliberately not included; the app never uses it.

## Origin

- Build: `ffmpeg-master-latest-win64-lgpl-shared`
- Version string reported by the binary: `N-128227-g4811625b5f-20261031`
- Source of the build: https://github.com/BtbN/FFmpeg-Builds (release tag `latest`)
- Upstream project: https://ffmpeg.org

## Licence

This is an **LGPL** build of ffmpeg: it is configured without GPL-only components.
The binaries are used as separate programs, launched as child processes; FusionStream
does not link against the libraries.

- The licence text as shipped by the build is in `LICENSE.txt`, which is packaged
  next to the binaries (it lands in `resources/ffmpeg/LICENSE.txt`).
- The ffmpeg source for this build is available from the upstream project and from
  the build repository linked above.
- The binaries are unmodified.

## Replacing it

Settings has an optional "Audio converter" field. Pointing it at another `ffmpeg.exe`
(or the folder containing it) overrides the bundled copy, which is useful for testing
or for a build with different codec support.
