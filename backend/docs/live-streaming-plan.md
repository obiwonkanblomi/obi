# Obi Live Streaming — Implementation Plan

**Goal:** Add Instagram-Live-style live streaming to Obi where the creator keeps
using **Streamlabs** (or OBS) and multistreams to other platforms simultaneously,
while Obi appears as one more destination — with the **entire live path kept off
US infrastructure** to minimize server-side shutdown risk.

**Sovereignty posture (the whole reason for this design):**
- **Ingest + packaging:** self-hosted on the **1984 Hosting VPS (Iceland)**.
- **Delivery:** **Bunny CDN (Slovenia, EU)** — the provider we already use for VOD.
- **No managed live SaaS** anywhere in the path → no third-party account that can
  be terminated under legal/payment/ToS pressure. The live pipeline is a commodity
  binary that can be redeployed to any host/country in an afternoon.
- The only client-side US touchpoint is Streamlabs itself, which runs on the
  *creator's* machine (never our server path) and is swappable for OBS instantly.

**Deployment decision (chosen):** ship on the **existing 1984 VPS #3** (2 vCPU,
4 GB RAM, 80 GB SSD, **4 TB/mo transfer**, ~100 Mbps port) with **passthrough**
(single-bitrate, no re-encode). The whole design is **upgrade-ready**: moving
ingest to a dedicated 1984 box and/or enabling ABR later is a config + DNS change,
not a code change (see §14). Guardrails (§11) keep live usage inside the VPS #3
ceilings until then.

> ⚠️ Out of scope but noted: the backend currently reaches the world through a
> **Cloudflare tunnel** (US). That is a larger US dependency than video and should
> be addressed separately if end-to-end sovereignty is the objective. The live
> **ingest and origin paths in this plan deliberately bypass the CF tunnel** so
> live traffic never transits US infrastructure (see §9).

---

## 1. Architecture

```
  Creator goes live two ways:
   (A) Streamlabs / OBS  ──RTMPS──▶  (power users; multistream to Twitch/YT too)
   (B) Obi app "Go Live" ──WHIP───▶  (one tap, no setup, browser/mobile WebRTC)
        │
        ▼
  ┌─────────────────────────────────────────┐
  │  1984 VPS #3 (Iceland)                     │
  │   • MediaMTX  — RTMPS + WHIP in, LL-HLS out│
  │       - passthrough (no re-encode)        │
  │       - HTTP auth hook → Obi backend      │
  │       - records to disk for VOD handoff   │
  │   • TLS reverse proxy → HLS origin        │  (direct, NOT via CF tunnel)
  └─────────────────────────────────────────┘
        │  origin pull (HLS segments)
        ▼
  ┌─────────────────────────────────────────┐
  │  Bunny CDN pull zone (EU)                 │
  │   • caches/serves .m3u8 + .ts to viewers  │
  │   • URL token auth (same as VOD)          │
  └─────────────────────────────────────────┘
        │  signed HLS URL
        ▼
  Viewers (Obi app)  ── Socket.IO ──▶ live chat / hearts / viewer count
```

**Why MediaMTX + passthrough:** a single open-source Go binary (RTMP/RTMPS/SRT in,
LL-HLS out) with HTTP auth hooks and built-in recording. Passthrough mode
repackages the broadcaster's stream without re-encoding → cheap CPU, so a modest
VPS handles several concurrent streams. Adaptive bitrate (ABR) can be added later
by enabling transcoding, at a CPU cost.

**Why this reuses what we already have:** Bunny pull zones support the *exact*
URL-token signing already implemented in `services/bunny.js:185` (`playbackUrl`).
So per-view signed playback, the visibility/block/follow gate in
`GET /:id/stream-url` (`routes/posts.js:1504`), and the recording→VOD path via
`bunnySvc.copyFromUrl()` (`bunny.js:110`) all carry over with minimal new code.

---

## 2. Data model

Follow the existing inline `ALTER TABLE … IF NOT EXISTS` bootstrap pattern used in
`routes/posts.js` (e.g. `posts.js:45`) and `routes/channels.js:55`.

### `posts` — a live broadcast is a post row
```sql
ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_live BOOLEAN DEFAULT FALSE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_input_id TEXT;        -- FK → live_inputs.id
ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_started_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_ended_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS recording_bunny_uid TEXT;  -- set after VOD handoff
CREATE INDEX IF NOT EXISTS idx_posts_live ON posts(is_live) WHERE is_live = TRUE;
```
A live post is `media_type='video'` with `is_live=true`. When the stream ends it
becomes a normal VOD post (`bunny_uid` populated, `is_live=false`) — so it flows
into the channel/broadcast/feed surfaces unchanged.

### `live_inputs` — one persistent ingest endpoint per creator
```sql
CREATE TABLE IF NOT EXISTS live_inputs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stream_key_hash TEXT NOT NULL,        -- HMAC/bcrypt of the key (never plaintext)
  stream_path     TEXT NOT NULL UNIQUE, -- opaque path segment used in the RTMP URL
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  rotated_at      TIMESTAMPTZ,
  UNIQUE (creator_id)
);
```
Stored **hashed**, mirroring the bot-credential pattern (`services/crypto.js`). The
plaintext key is shown to the creator once at provision/rotate time. The
`stream_path` is what appears in `rtmps://live.obi.lat/<stream_path>` and is what
MediaMTX presents to the auth hook.

---

## 3. New service — `services/live.js`

Mirrors the shape of `services/stream.js` / `services/bunny.js`.

```
isConfigured

provisionInput({ creatorId })        // get-or-create live_inputs row;
                                     // returns { rtmpsUrl, streamKey, streamPath }
                                     // (streamKey plaintext returned ONCE)
rotateKey({ creatorId })             // new key, re-hash, return plaintext once

verifyStreamKey(streamPath, key)     // used by the auth-hook endpoint
                                     // → { ok, creatorId } | { ok:false }

livePlaybackUrl(streamPath, ttl)     // signed Bunny pull-zone HLS URL for the live
                                     // stream — REUSE the token logic from
                                     // bunny.js:185 (token_path over the stream's
                                     // HLS directory on the pull zone)

recordingUrl(streamPath)             // short-lived signed URL to the recorded file
                                     // on the VPS origin, for the VOD handoff (§7)
```

Env (add to `backend/.env`):
```
LIVE_RTMPS_HOST      live.obi.lat            # MediaMTX RTMPS ingest host
LIVE_ORIGIN_HOST     live-origin.obi.lat     # MediaMTX HLS origin (TLS, direct)
LIVE_BUNNY_PULLZONE  <pullzone>.b-cdn.net    # Bunny pull zone fronting the origin
LIVE_BUNNY_TOKEN_KEY <token auth key>        # pull-zone URL token key
LIVE_AUTH_SHARED_SECRET <secret>             # MediaMTX ↔ backend auth-hook secret
```

---

## 4. MediaMTX setup (on the 1984 VPS)

Run as a Docker container (or systemd). Key `mediamtx.yml` config:

```yaml
# Ingest — RTMPS (Streamlabs/OBS) + WHIP (in-app browser/mobile "Go Live")
rtmp: yes
rtmpsAddress: :1937          # RTMPS so the stream key isn't sent in cleartext
encryption: optional
webrtc: yes                  # WHIP ingest → tap-to-go-live from the Obi app
webrtcAddress: :8889         #   (no Streamlabs needed; same auth hook applies)

# Packaging — Low-Latency HLS, passthrough (no re-encode)
hls: yes
hlsVariant: lowLatency
hlsAddress: 127.0.0.1:8888   # fronted by the TLS reverse proxy → live-origin.obi.lat

# Recording for the VOD handoff
record: yes
recordPath: /var/lib/mediamtx/rec/%path/%Y-%m-%d_%H-%M-%S
recordFormat: fmp4
playback: yes                # playback server (default :9996) — concatenates a
                             # session into ONE mp4 over /get?path&start&duration,
                             # which the VOD handoff hands to Bunny copyFromUrl.
                             # TLS proxy exposes it at live-origin.obi.lat/get and
                             # validates the HMAC token from services/live.js.

# Auth + lifecycle hooks → Obi backend
authMethod: http
authHTTPAddress: http://127.0.0.1:3000/api/live/mediamtx-auth
runOnPublish: curl -fsS -X POST http://127.0.0.1:3000/api/live/event \
  -H "x-live-secret: $LIVE_AUTH_SHARED_SECRET" \
  -d "event=publish&path=$MTX_PATH"
runOnUnpublish: curl -fsS -X POST http://127.0.0.1:3000/api/live/event \
  -H "x-live-secret: $LIVE_AUTH_SHARED_SECRET" \
  -d "event=unpublish&path=$MTX_PATH"
```

- **RTMPS on :1937** opened directly on the VPS public IP (not via CF tunnel).
- **HLS origin** exposed at `live-origin.obi.lat` via a direct TLS reverse proxy
  (Caddy/nginx) on the VPS — Bunny's pull zone uses this as origin. Lock the origin
  to Bunny's pull IPs / a shared-secret header so only Bunny can pull it.

---

## 5. Backend endpoints (`routes/live.js`)

| Method & path | Purpose |
|---|---|
| `POST /api/live/input` | Auth'd. Get-or-create the creator's ingest endpoint; returns `rtmpsUrl` + `streamKey` (plaintext once) to paste into Streamlabs. New tight limiter. |
| `POST /api/live/rotate` | Auth'd. Rotate the stream key. `sensitiveLimiter`. |
| `POST /api/live/mediamtx-auth` | Internal (shared secret). MediaMTX calls on publish to validate `path` + key via `verifyStreamKey`. 200/401. |
| `POST /api/live/event` | Internal (shared secret). `publish` → create/flip live post `is_live=true`, set `live_started_at`, emit "went live" to followers via Socket.IO. `unpublish` → `is_live=false`, set `live_ended_at`, kick off VOD handoff (§7). |

### Playback: extend `GET /:id/stream-url` (`posts.js:1504`)
Add a `live` branch **before** the existing `bunny`/`cf` branches. The gate above
it (private / block / follow / `obi_only`, `posts.js:1528-1552`) applies unchanged:

```js
if (post.is_live) {
  // reuse the same visibility gate already executed above
  const url = liveSvc.livePlaybackUrl(post.stream_path, 60); // short TTL, re-minted per view
  return res.json({ stream: true, live: true, status: 'live', hlsUrl: url });
}
```

Rate limiting: add a `liveProvisionLimiter` in `middleware/security.js` for
`/api/live/input` + `/rotate`; the internal hooks are secret-gated, not IP-limited.
Owner/`@adam` exemption (`skipExempt`) already applies.

---

## 6. The Streamlabs creator flow

**Path A — Streamlabs/OBS (power users who multistream):**
1. Creator taps **Go Live → External encoder** in Obi → `POST /api/live/input` → app shows:
   - Server: `rtmps://live.obi.lat:1937`
   - Stream key: `<plaintext, shown once>`
2. They paste both into **Streamlabs → Settings → Stream → Custom RTMP** (set once;
   persists). Streamlabs **Ultra** or **Restream** fans the same broadcast out to
   Twitch/YouTube **and** Obi simultaneously — Obi is just one endpoint.
3. They hit "Go Live" in Streamlabs → MediaMTX `runOnPublish` → Obi flips `is_live`,
   the post appears with a **LIVE** badge, followers get notified.

**Path B — in-app, one tap (easiest; no Streamlabs):**
1. Creator taps **Go Live → From this device** → the app opens camera/mic and
   publishes straight to MediaMTX over **WHIP (WebRTC)** with a short-lived token
   from `POST /api/live/input`. Same auth hook, same `is_live` flip.
2. Best for phone/laptop spontaneous streams; no setup, no external app.

**Both paths then:**
4. Viewers open it → gated `stream-url` → signed Bunny HLS → watch + chat.
5. They stop → `runOnUnpublish` → VOD handoff (§7).

---

## 7. Recording → Bunny VOD → protection stack

When the stream ends:
1. `runOnUnpublish` → `POST /api/live/event` (`unpublish`) → flips `is_live=false`,
   stamps `live_ended_at`, and schedules the handoff after a flush grace
   (`LIVE_RECORDING_DELAY_MS`, default 8s, so the last segment is on disk).
2. `liveSvc.recordingUrl(streamPath, startISO, durationSec)` builds a short-lived
   HMAC-signed **playback-server** URL (`/get?path&start&duration&format=mp4`) that
   returns the whole session as ONE mp4 (no per-segment stitching needed).
3. Call **`bunnySvc.copyFromUrl({ url, name, creatorId })`** (`bunny.js:110`) —
   Bunny fetches the file itself; bytes go VPS(Iceland)→Bunny(EU), no US, no proxy.
4. Store the returned `guid` as `recording_bunny_uid` **and** `bunny_uid`
   (`bunny_status='queued'`). The post is now a normal Bunny VOD → the existing
   stream-url status polling + watermarked-download pre-gen pick it up automatically.
5. ⚠️ **pHash + ownership cert are NOT auto-computed** (the bytes go VPS→Bunny
   directly; the backend never sees them). Follow-up: fingerprint the recording
   once Bunny reports `ready`. Tracked as a TODO in `finalizeRecording()`.
6. Delete the local VPS recording once Bunny confirms `ready` (poll via existing
   `bunnySvc.getVideo`).

> Live window itself is unprotected (no final artifact exists mid-stream) — the
> recording is the protected artifact. This matches the constraint noted in the
> rundown's content-protection section.

---

## 8. Live chat, hearts, viewer count — Socket.IO

Current `io` (`index.js:85`) is a flat `userId→socketId` map with **no rooms**.
Live needs rooms:

- **Join/leave:** `socket.join('live:'+postId)` on enter. `room.size` gives the
  **live viewer count** for free; broadcast it on join/leave.
- **Events:** `live:chat`, `live:heart` → `io.to('live:'+postId).emit(...)`.
- **Gating on join:** run the same visibility/block checks (`db/visibility.js`
  `notBlockedSql`, follow/`obi_only`/private) before admitting a socket to the room,
  so blocked users can't see each other's chat — consistent with every other
  surface.
- `io` is already exposed via `app.set('io')` (`index.js:102`) so `routes/live.js`
  can emit (e.g. the "went live" notification).

This is the largest net-new piece; everything else is mostly mirroring existing code.

---

## 9. Sovereignty / routing details (do not skip)

- **RTMPS ingest** terminates directly on the 1984 VPS public IP — **not** through
  the Cloudflare tunnel. Live encoder traffic never touches US infra.
- **HLS origin** (`live-origin.obi.lat`) is served by a direct TLS proxy on the VPS,
  **bypassing the CF tunnel**, so Bunny pulls Iceland→EU directly. (If it went
  through the CF tunnel, segments would transit Cloudflare/US — defeating the goal.)
- **Viewer delivery** is Bunny CDN only; viewers never learn the VPS IP, and IPs
  terminate at Bunny's edge — consistent with the `anonymize-ip` posture.
- **Alternative considered:** push segments to Bunny *Storage* instead of
  origin-pull (avoids exposing an origin at all). Slightly more moving parts; keep
  as a fallback if exposing the origin proves undesirable.
- **Bigger fish:** the whole backend on the CF tunnel remains the dominant US
  dependency. Recommend a follow-up to evaluate an Iceland/EU ingress (direct TLS,
  or an EU anycast provider) if full sovereignty is the end goal.

---

## 10. Moderation MVP (real-time gap)

Existing moderation is async/report-based; live chat needs faster intervention.
Minimum viable:
- Creator can **mute/kick** a viewer from their own live room (socket event →
  remove from room + suppress their `live:chat`).
- **Fast-path report** on a live post that pings admin inboxes immediately (reuse
  `routes/reports.js` + the `deliverEmail` BIG-THREE fan-out).
- Optional: a simple word filter on `live:chat` payloads before broadcast.

---

## 11. Capacity on VPS #3 + guardrails

**Viewers per stream are NOT the limit** — Bunny CDN absorbs fan-out, so a stream
scales to thousands+ concurrent viewers (bounded by the Bunny bill, ~$0.01/GB, not
the VPS). The VPS #3 ceilings bound the *broadcast* side:

| Resource | VPS #3 | Practical live limit |
|---|---|---|
| Port | ~100 Mbps (shared w/ API + phash + watermark) | **~single-digit concurrent broadcasters** |
| Transfer | 4 TB/mo (shared w/ API) | **~few hundred stream-hours/mo** of origin-pull egress |
| CPU | 2 vCPU (shared) | passthrough only — **no ABR** (viewers get source bitrate) |

**Guardrails to stay under the cap (all config-driven, raise after upgrade):**
- `LIVE_MAX_CONCURRENT` — hard cap on simultaneous live inputs (start ~3–5). The
  `mediamtx-auth` hook rejects a new publish past the cap.
- Per-creator **live-minutes/month budget** (new column, analogous to
  `video_quota_gb`), decremented on `unpublish`.
- **VPS transfer monitor** — a `jobs/` task that reads the month's egress and
  auto-pauses new lives at a safety threshold (e.g. 80% of 4 TB) so live never
  starves the API.
- Optional early-stage: **live is opt-in / allowlisted** to trusted creators
  (mirror the `downloads_enabled` default-off pattern) until volume is understood.

## 12. Upgrade path (no rewrite)

Everything that would change at scale is **env/config/DNS**, not application code:

1. **Dedicated streaming box** (1984 VPS #4/#5, separate from the backend): stand up
   MediaMTX there, repoint `LIVE_RTMPS_HOST` / `LIVE_ORIGIN_HOST` DNS + env. The
   auth/event hooks move from `127.0.0.1:3000` to the backend's internal URL. Frees
   the backend box and adds transfer headroom. **No code change.**
2. **Enable ABR** (smooth playback on weak connections): on the bigger box, flip
   MediaMTX to a transcoding profile emitting a rendition ladder. Bunny serves
   whatever renditions exist; `services/live.js` and the player are unchanged.
3. **Raise guardrails**: bump `LIVE_MAX_CONCURRENT` and per-creator live-minutes.
4. **(Optional) managed EU burst**: because `services/live.js` is a provider
   interface (like `stream.js`/`bunny.js`), a managed provider could be slotted in
   later for overflow without touching the gate or the chat layer.

---

## 13. Phased rollout

| Phase | Scope | Est. |
|---|---|---|
| 1 | MediaMTX on VPS (RTMPS passthrough + HLS), TLS origin, Bunny pull zone, auth hook | ~2 d |
| 2 | `services/live.js` + schema + `routes/live.js` (provision/rotate/auth/event) + `stream-url` live branch | ~2–3 d |
| 3 | Recording → `copyFromUrl` → Bunny VOD handoff + cleanup | ~1 d |
| 4 | Socket.IO rooms: live chat, hearts, viewer count, gated join | ~3–5 d |
| 5 | Expo UI: Go Live screen (key + instructions), LIVE badge in feed, live player + chat overlay | ~3–5 d |
| 6 | Moderation MVP + per-creator live caps | ~1–2 d |

---

## 14. Open decisions

- ✅ **Provider:** self-host MediaMTX on 1984 VPS #3 + Bunny CDN (decided).
- ✅ **Ingest:** RTMPS (Streamlabs/OBS) **and** WHIP (in-app go-live) — both (decided).
- ✅ **Delivery:** Bunny origin-pull (Storage-push kept as fallback, §9) (decided).

Still open:
1. **SRT ingest** too? (Better on lossy connections; MediaMTX supports it — low cost
   to add alongside RTMPS.)
2. **Ephemeral vs saved:** is every live auto-saved as a VOD, or creator opt-in
   (mirror the `downloads_enabled` default-off pattern)?
3. **Initial guardrail values:** `LIVE_MAX_CONCURRENT`, per-creator live-minutes/mo,
   and whether live is allowlisted at first.
4. **CF-tunnel follow-up:** scope a sovereign backend ingress separately (the larger
   US dependency, §9).
