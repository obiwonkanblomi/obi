# Obi Arcade — browser Doom player

The static player served at **`https://live-origin.obi.lat/play`**. It runs Obi's
own Doom games (`.pk3` mods built on the UZDoom engine) entirely in the browser
via a WebAssembly build of UZDoom — no install, no IWAD hunting, no config.

The gallery UI lives in the app (`src/app/games.tsx`, reachable from the header
🎮 **Games** menu). The backend that stores/serves games is
`backend/src/routes/arcade.js` (mounted at `/api/arcade`), and the audio
normalizer is `backend/src/services/pk3-normalize.js`.

## What's in git (this folder)

| Path | What |
|------|------|
| `play/play.js` | Loader. Instantiates the MODULARIZE Emscripten factory, streams the IWAD + game `.pk3` into the engine FS, applies the universal control/settings cfg, mounts IDBFS for saves, handles quit → close-tab. |
| `play/touch.js` | Mobile touch overlay (joystick→WASD, drag-to-look, tap-to-click menus, action buttons). Shown only on real touch devices (`pointer:coarse` + `hover:none`). |
| `play/index.html` | Player page (canvas + status + controls hint). |
| `server.js` | Local test server (COOP/COEP headers) for developing the player off-VPS. |
| `play-capture.js` | Debug log sink (the `obi-playlog` systemd unit); receives `/play-log` beacons. |
| `deploy/caddy-add-*.sh` | Caddyfile vhost blocks: `/play` (cross-origin isolated), `/play-log` proxy, and `@gamepk3`/`@gamemeta` reverse-proxy to the backend. |

## What's NOT in git (see `.gitignore`)

The engine binaries and bundled demo assets — ~283 MB — live on the VPS at
`/opt/obi/play/` and are **not** committed:

- `uzdoom.js` / `uzdoom.wasm` / `uzdoom.data` — UZDoom **4.12.1** compiled to
  WASM (Emscripten 4.0.19), taken from the doom.ws build. This is the version
  that correctly auto-loads embedded WADs (the older ~3.x build rendered maps
  with no lighting). GPLv3.
- `uzdoom.pk3`, `lights.pk3`, `brightmaps.pk3`, `game_support.pk3`,
  `game_widescreen_gfx.pk3` — engine resource paks.
- `freedoom/` — Freedoom IWADs (the free `DOOM2`-compatible base).
- `game/`, `fm_banks/`, `soundfonts/` — bundled demo game + MIDI banks.

## How a game is served

1. Admin uploads a `.pk3` via the Games gallery (web only). The client presigns
   a PUT (`POST /api/arcade/presign`), uploads the raw pk3 straight to R2
   (bypasses the Cloudflare tunnel size cap), then finalizes
   (`POST /api/arcade/finalize`).
2. `finalize` fetches the raw pk3, runs `normalizePk3()` (converts audio the
   WASM engine can't decode — 24/32-bit/float PCM WAV, ADPCM, FLAC, MP3, raw
   DMX → 16-bit PCM WAV — while **preserving lump order**), re-stores the
   normalized pk3 in R2, and inserts an `arcade_games` row.
3. The player opens `…/play?g=<id>`. It fetches `/api/arcade/<id>` for the IWAD
   name, loads `freedoom/<iwad>.wad` (static) + `/api/arcade/<id>/pk3`
   (normalized, streamed **same-origin** so COEP doesn't block it), and boots.

CLI equivalent for publishing from a local file:
`node backend/scripts/arcade-add.js <file.pk3> --title "…" --iwad freedoom2 --creator demo-user`

## Known limits

- **iOS**: WebKit caps tab memory at ~1–1.5 GB regardless of device RAM (all
  iOS browsers are WebKit). A full-size game (~176 MB) blows the ceiling on map
  load and the tab is killed. Android + desktop are the reliable targets. A
  trimmed pk3 or a PROXY_TO_PTHREAD engine rebuild (to enable worker-side lazy
  file loading) would be the path to iOS.
