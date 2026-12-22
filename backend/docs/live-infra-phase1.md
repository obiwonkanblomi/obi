# Live Streaming — Phase 1 Infra Runbook (1984 VPS)

Stand up the self-hosted live pipeline on the **1984 Hosting VPS #3 (Iceland)**:
MediaMTX (RTMPS/WHIP in → LL-HLS out, passthrough) fronted by Caddy, delivered
through a **Bunny pull zone**. Entire path stays off US infra. Pairs with the
already-built backend (`routes/live.js`, `services/live.js`, `sockets/live.js`)
and the Expo UI. See `live-streaming-plan.md` for the why.

> **Co-located on one box.** Backend (`:3000`), MediaMTX, and Caddy all run on
> the same VPS. The MediaMTX → backend hooks are localhost calls; the backend's
> `:3000`, MediaMTX's HLS (`:8888`), playback (`:9996`) and API (`:9997`) stay
> bound to `127.0.0.1` and firewalled — only `443` (Caddy) and `1937` (RTMPS)
> (+ WHIP UDP later) face the internet.

---

## 0. Prerequisites
- Root/sudo on the VPS; the `obi` service user owns `/opt/obi`.
- DNS control for `obi.lat`. A Bunny account.
- Pin a MediaMTX version (e.g. **v1.x.y**) — download the linux-amd64 binary from
  the MediaMTX releases page.

## 1. DNS (keep it off Cloudflare)
Add two records pointing **straight at the VPS IP**. If `obi.lat` is on
Cloudflare, set both to **DNS only (grey cloud)** so live traffic never transits
Cloudflare/US:
```
live.obi.lat          A   <VPS_IP>     # RTMPS + WHIP ingest
live-origin.obi.lat   A   <VPS_IP>     # Caddy TLS origin (Bunny pulls this)
```

## 2. Lay down files
```
/opt/obi/live/
  mediamtx                 # the binary (chmod +x)
  mediamtx.yml             # ← deploy/mediamtx.yml
  live-hook.sh             # ← deploy/live-hook.sh  (chmod +x)
  live.env                 # secrets for the systemd unit (below)
  rec/                     # recording scratch (auto-created; obi-owned)
  tls/                     # RTMPS cert/key (below)
```
Copy `deploy/mediamtx.yml` and `deploy/live-hook.sh` into place; `chmod +x
live-hook.sh`. Install the systemd unit from `deploy/mediamtx.service` →
`/etc/systemd/system/mediamtx.service`.

## 3. Secrets
Generate two strong secrets:
```
openssl rand -hex 32   # → LIVE_KEY_SECRET
openssl rand -hex 32   # → LIVE_AUTH_SHARED_SECRET
```

**Append to the backend env** (`/opt/obi/backend/.env` — NOT synced by deploy.sh):
```
# ── Live streaming ──
LIVE_RTMPS_HOST=live.obi.lat
LIVE_RTMPS_PORT=1937
LIVE_ORIGIN_HOST=live-origin.obi.lat
LIVE_WHIP_HOST=live-origin.obi.lat
LIVE_BUNNY_PULLZONE=<pullzone-name>.b-cdn.net
LIVE_BUNNY_TOKEN_KEY=<bunny pull-zone Token Authentication key>   # from step 5
LIVE_KEY_SECRET=<the first openssl secret>
LIVE_AUTH_SHARED_SECRET=<the second openssl secret>
LIVE_MAX_CONCURRENT=3
LIVE_RECORDING_DELAY_MS=8000
```

**Create the MediaMTX unit env** (`/opt/obi/live/live.env`, `chmod 600`, owned by `obi`):
```
LIVE_AUTH_SHARED_SECRET=<same second secret>
# LIVE_BACKEND_URL=http://127.0.0.1:3000   # optional override for live-hook.sh
```

## 4. TLS cert for RTMPS (`live.obi.lat`)
MediaMTX terminates RTMPS itself and needs a cert for `live.obi.lat`. Easiest:
let Caddy also serve `live.obi.lat` (so it provisions the cert), then point
MediaMTX at Caddy's stored cert, OR issue one with certbot:
```
# Option A (certbot standalone, before opening 443 to Caddy):
certbot certonly --standalone -d live.obi.lat
# then symlink/copy fullchain.pem + privkey.pem → /opt/obi/live/tls/live.obi.lat.crt/.key
```
Ensure the `obi` user can read them. (Plain RTMP on `:1935` works without a cert
but sends the stream key in the clear — avoid for production.)

## 5. Bunny pull zone
1. Bunny dashboard → **CDN → Add Pull Zone**.
   - **Origin URL:** `https://live-origin.obi.lat`
   - Name it → you get `<pullzone-name>.b-cdn.net` → set `LIVE_BUNNY_PULLZONE`.
2. **Security → Token Authentication:** enable it, copy the **key** →
   `LIVE_BUNNY_TOKEN_KEY`. Enable **directory/path-based** tokens (the backend
   signs over `token_path=/<streamPath>/`, matching `services/bunny.js`).
3. **Caching:** segments (`.ts`/`.m4s`) cache fine; keep the manifest
   (`.m3u8`) near-zero TTL so the live edge stays fresh — set a cache rule for
   `*.m3u8` → 1s (or "respect origin"). This is the single most important Bunny
   setting for live to actually update.
4. (Optional) note Bunny's pull-IP ranges → put them in `@notbunny` in the
   Caddyfile to lock the origin.

## 6. Caddy (origin)
Merge `deploy/Caddyfile.live` into the VPS Caddyfile (or `import` it) and reload:
```
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```
This serves `live-origin.obi.lat` → HLS (`:8888`) for Bunny, and `/get` →
playback server (`:9996`) gated by the backend's `/api/live/recording-auth` HMAC.

## 7. Firewall
```
Open:  443/tcp (Caddy) · 1937/tcp (RTMPS) · 1935/tcp (RTMP, optional)
Later: 8889/tcp + 8189/udp (WHIP, when the in-app publisher ships)
Keep CLOSED to the internet: 3000 (backend), 8888 (HLS), 9996 (playback),
  9997 (MediaMTX API) — all localhost-only.
```
Confirm `:3000` is NOT publicly reachable (the `localOnly` guard on the internal
hooks relies on public traffic arriving only via the Cloudflare tunnel).

## 8. Start + deploy backend
```
# Backend picks up the new LIVE_* env + the route/limiter changes:
cd ~/obi && ./deploy.sh api          # rsync + npm i + restart obi-backend
# Live ingest:
systemctl daemon-reload
systemctl enable --now mediamtx
systemctl status mediamtx obi-backend
```

## 9. Smoke test
1. **Provision:** in the app, Create → Channels → **GO LIVE** (or
   `curl -X POST https://api.obi.lat/api/live/input -H "Authorization: Bearer <token>"`).
   You get the RTMPS server + a one-time stream key.
2. **Stream:** OBS/Streamlabs → Custom RTMP →
   Server `rtmps://live.obi.lat:1937`, Key `<streamPath>?user=obi&pass=<secret>` → Go Live.
3. **Backend flips live:** `psql … "SELECT id,is_live FROM posts WHERE is_live"`
   shows a row; `GET /api/posts/<id>/stream-url` returns `{live:true,status:"live",hlsUrl}`.
4. **Watch:** open `/live/<id>` in the app — video plays, viewer count + chat work.
5. **End:** stop the encoder → after ~8s the recording is pulled into Bunny
   (`recording_bunny_uid` + `bunny_uid` set); the post then plays back as VOD.

## 10. Troubleshooting
- **`stream-url` returns `starting` forever:** the publish auth failed — check
  the stream key (`?user=obi&pass=…`) and `journalctl -u mediamtx`. Verify
  `authHTTPAddress` reaches `:3000` and `/api/live/mediamtx-auth` returns 200.
- **Viewers see nothing / 403 from Bunny:** `LIVE_BUNNY_TOKEN_KEY` mismatch, or
  directory-token not enabled on the pull zone, or origin not reachable
  (`curl https://live-origin.obi.lat/<streamPath>/index.m3u8`).
- **Manifest never updates:** `.m3u8` is being cached — set its Bunny TTL to ~1s.
- **Recording not handed off:** check `LIVE_ORIGIN_HOST` is set, the `/get`
  forward_auth returns 200, and `bunnySvc.isConfigured` (Bunny env present).
- **Hooks 403:** a `cf-connecting-ip` header is reaching the internal endpoints —
  means `:3000` is exposed publicly; firewall it.

## Rollback
`systemctl disable --now mediamtx`. The backend live code is dormant when
`LIVE_*` env is unset (`liveSvc.isConfigured` false → `/input` returns 503), so
removing the env + restarting fully disables the feature without reverting code.

## Still after Phase 1
WHIP in-app publisher (react-native-webrtc + dev build) · pHash/cert on
recordings · moderation MVP (per-viewer block filter + creator mute/kick) ·
LIVE badge in the feed · adaptive bitrate (needs a bigger box — see plan §11–12).
