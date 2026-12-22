# OBI — How The Site Works

*A comprehensive rundown for lawyers, developers, and security analysts.*

---

## 1. Philosophy & Mission

Obi is a social platform built around three deliberate principles:

1. **No surveillance, no profiling, no "algorithm."** Obi does not track user behavior to personalize what you see. Feeds are chronological. Discovery is based on global popularity (follower counts), not on what you've previously engaged with. There is no "for you" model, no dwell-time tracking, no engagement-weighted ranking.
2. **Creators own their work.** Every uploaded image and video is fingerprinted, optionally watermarked, and accompanied by a cryptographically signed ownership certificate. A dedicated infringement scanner ("WiFighter") lets creators find stolen copies of their work.
3. **Privacy is structural, not promised.** IP addresses are truncated and salted before they ever touch a log. Admin accounts are *invisible* — they cannot appear in any user-facing surface. Users control their discoverability with a four-layer privacy stack.

Obi is not ad-supported, not engagement-optimized, and does not sell user data.

---

## 2. Identity & Authentication

**Accounts.** Each user has a unique username, a real email, and an internal `@obi.lat` email used for in-platform messaging. Passwords are hashed with bcrypt. Authentication uses JWT tokens (signed with `JWT_SECRET`) plus a refresh token for rotation. Tokens are passed in `Authorization: Bearer <token>` headers.

**Sign-up gauntlet.** New users must scroll through and accept an 8-clause Terms of Service (bilingual: English + Spanish, every clause and label) before the signup form even appears.

**Recovery.** Users have recovery keys (set up via `recovery-key-settings.tsx`) and 2FA PIN codes (`PinSetupModal.tsx`, `PinModal.tsx`) for sensitive operations.

**Admin invisibility.** Accounts with `is_admin=TRUE` are *fully invisible* throughout the platform. They do not appear in search, suggested users, follower lists, the bot system's target-selection logic, or any other user-facing surface. This is enforced at every query level — including bot SQL paths that bypass the HTTP API. Admins exist to moderate, not to be socially visible.

---

## 3. Privacy Architecture

Obi has a **four-layer privacy stack** that determines who can see what:

| Layer | Controlled By | Effect |
|---|---|---|
| `is_admin` | System (set via direct DB) | Account is completely invisible to everyone |
| `discoverable` | Admin (set via shadowban) | Account is hidden from search/explore but direct follows still work |
| `profile_public` | The user themselves | Profile and post list visible to logged-out viewers |
| `requires_follow_approval` | The user themselves | Follow requests must be approved manually |

Plus a separate **block** system — when A blocks B, both directions of visibility are severed across every discovery, feed, search, and suggestion query. SQL helpers in `backend/src/db/visibility.js` thread this check through every query that could surface another user.

**IP anonymization.** Every incoming request has its IP truncated before any hashing or logging:
- IPv4 → truncated to `/24` (drops the last octet)
- IPv6 → truncated to `/64`

The truncated value is then hashed with HMAC-SHA256 using `secret + YYYY-MM-DD` as the key. This means:
- Same IP within the same UTC day → same hash (rate limiters work consistently)
- Same IP across days → completely different hash (long-term correlation is broken)
- Even within a day, 256 hosts collapse to the same hash (IPv4 `/24` truncation)

This happens at middleware level (`anonymize-ip.js`) — the application code never sees a real IP.

**What Obi does NOT collect:** clickstream data, dwell time, scroll depth, page time, geolocation, device fingerprinting beyond what HTTP provides, third-party tracking pixels, ad attribution data.

---

## 4. Content System

**Post types:** image, video, text. Plus *broadcasts* (lineup-based channel playback — creators curate playlists, viewers watch them like a TV channel).

**Upload flow:**
1. User selects media in `create.tsx`
2. Client POSTs multipart form to `/api/upload`
3. Backend calls **pHash service** (`:5001`) to fingerprint the media
4. If watermark enabled, backend calls **watermark service** (`:5002`) to embed a per-viewer invisible mark
5. Original media stored in **Cloudflare R2** (S3-compatible object storage). The platform migrated off self-hosted MinIO; the legacy MinIO call interface is preserved as a thin compatibility shim (`objectStore`) so call sites were unchanged. Media is served via `/api/media/<key>` (a 302 → short-lived presigned GET).
6. Post row inserted with `phash_image`/`phash_video`, `watermark_enabled`, ownership-certificate ID

**Video pipeline.** Channel video is uploaded to and streamed from **Bunny Stream** (a GB-priced video provider), which transcodes to HLS and serves it behind signed, short-TTL directory tokens (the same token authorizes the playlist and every segment). New uploads land on Bunny; a shrinking set of pre-migration videos still play from **Cloudflare Stream** or directly from R2. The backend re-mints playback tokens per view, so streaming stays gated by Obi's own visibility rules.

**Containers.** Obi uses a custom `.obi` file extension which is a 7z-wrapped zip. Upload handler detects format, unwraps `.obi` containers, serves the inner content.

**Translation infrastructure** exists (`services/translate.js`) — Spanish/English heuristic detection + SHA256-keyed translation cache + background fan-out — but is currently feature-gated off (`UNIVERSAL_TRANSLATOR_ENABLED=false`).

---

## 5. Content Protection (Ownership Stack)

This is one of Obi's defining systems.

**Perceptual hashing (pHash).** Every uploaded image/video gets a 16-character hex fingerprint computed by a dedicated Python microservice (`services/phash-service/app.py`, port 5001). pHash is *perceptual* — it captures what the content looks like, not its exact bytes, so slight modifications (compression, resize, color shift) produce similar hashes.

**Hamming distance matching.** Two pHashes are compared by counting bit differences. Thresholds:
- Distance ≤ 3 → "certain match" (essentially identical)
- Distance ≤ 20 → "match" (likely stolen/modified copy)

**Invisible watermarking.** Optionally, the watermark service (`services/watermark-service/app.py`, port 5002) embeds a 128-bit truncated SHA-256 of the viewer's user ID into the image using DWT+DCT (discrete wavelet + cosine transforms). The mark is visually undetectable but forensically recoverable: if a watermarked image is found leaked, the embedded bits identify which user's session leaked it.

**Ownership certificates.** When a creator publishes, the backend generates a JSON certificate with: owner identity, fingerprint (SHA-256 of content bytes), perjury declaration, crawler prohibition clauses. It's signed and stored with the post. A **public endpoint at `/verify/:certId`** lets anyone verify a certificate's authenticity — useful for legal claims.

**WiFighter.** Creator-initiated theft scanner:
1. Creator opens `wifighter.tsx`
2. Backend runs the creator's pHashes against all other posts (Hamming distance ≤ 20)
3. Past decisions (in `wifighter_actions` table) are excluded so the same pair doesn't reappear
4. Creator reviews matches and chooses action: ignore, send DMCA, or `take_down` (auto-executes)
5. WiFighter has its own visibility rules — it sees shadowbanned users (otherwise thieves could hide by being shadowbanned) but cannot see admins
6. Anti-tamper: Hamming distance is re-verified server-side at decide-time to prevent a client from forcing takedowns on unrelated pairs

**Downloadable broadcasts (burned-in provenance marks).** Creators can download a broadcast as an MP4 with the channel chrome **baked into the pixels** — the same bottom-left stack the player draws: `@handle`, a visibility badge, and a **Protected** (original) / **Fair Use** (free-use) badge. This is the *visible, cosmetic* provenance overlay, deliberately distinct from the *invisible* forensic watermark above — it lets a creator repost their own work elsewhere without screen-recording, while the marks travel with the file.

- **Gating.** The owner can always download their own video. A non-owner can download only when the creator turns on a per-post "allow downloads" switch (`downloads_enabled`, default off) **and** passes the same visibility / block / follow gate as playback. The server re-enforces this regardless of the client.
- **How the overlay is rendered.** The servers' ffmpeg builds lack the `freetype`/`drawtext` text filter, so text is rendered font-independently: `opentype.js` vectorizes a vendored font to paths → `sharp` rasterizes a transparent PNG → ffmpeg composites it with the universally-available `overlay` filter and re-encodes to a faststart H.264 MP4.
- **Performance.** Output is capped at 720p (downscale-only) to bound encode cost. Each result is cached in R2 (`downloads/{postId}-{markFingerprint}.mp4`) and **pre-generated in the background the moment a video finishes processing**, so a creator's first download is an instant cache hit rather than an on-the-fly encode. The file is handed back as a short-lived presigned URL with a `Content-Disposition: attachment` so the browser saves it.

---

## 6. Feed & Discovery

**Home feed** (`(tabs)/feed.tsx`): chronological, filtered by the four-layer privacy stack + blocks. Optionally seed-shuffled — a per-refresh seed deterministically reorders the feed via Postgres's `hashtextextended(post_id || seed)` so users see variation without behavioral profiling. Same seed = same order, regardless of who you are.

**Video feed** (`(tabs)/video.tsx`): vertical TikTok-style swipeable feed. Same chronological + visibility model.

**Broadcasts/channels.** Creators publish curated playlists. Viewers maintain a "lineup" of up to 100 pinned creators in numbered slots. Empty slots are auto-filled deterministically using `hashtextextended(creator_id || viewer_id || YYYY-MM-DD)` — different viewers get different fills, but the fill rotates at midnight Central time. No collaborative filtering, no ML.

**Suggested users / explore.** Ranked by global follower count (descending), then post count. Excludes: people you already follow, admins, shadowbanned users (unless searched by exact username), blocked users.

**Search.** Username search uses ILIKE pattern matching with one exception: exact-username matches surface shadowbanned users (so typed-out follows still work).

There is no "for you" feed, no recommendation model, no behavior-driven ranking anywhere.

---

## 7. Social Graph

**Follows.** Mutual via the `follows` table (`follower_id`, `following_id`). If a target user has `requires_follow_approval=TRUE`, follows go into a pending state until approved.

**Blocks.** Bidirectional severance — A blocking B means A cannot see B in any surface, and B cannot see A. Threaded through every visibility query.

**Notifications** (`(tabs)/notifications.tsx`): real-time via Socket.IO. The backend maintains a `userId → socketId` map and pushes events when likes, comments, follows, or mentions occur.

---

## 8. Direct Messaging & Internal Email

**DMs** (`conversation/[id].tsx`): one-on-one threaded conversations stored in `conversations` + `messages` tables.

**Internal email (`@obi.lat`).** Every user gets an internal email address. Used for: ownership certificate delivery, DMCA receipts, system notifications, in-platform formal correspondence. Two-table model (envelopes + bodies). The `deliverEmail` helper handles fan-out — for example, every user report gets auto-delivered to all admin inboxes with red "BIG THREE" subjects when applicable.

---

## 9. Moderation & Reports

**Unified reporting.** Users can report other users or any post (broadcasts count as posts). All reports go through the same endpoints and the same `ReportSheet` component.

**Report priority.** Reports are categorized:
- **BIG THREE** (CSAM, terrorism, animal abuse) → priority 1, red subject color in admin inbox
- All others (copyright, abuse, spam, etc.) → standard priority

Every report fans out to *all* admin inboxes via internal email + notification.

**Admin actions:**
- **Shadowban** — sets `discoverable=FALSE`, demotes the user's public/obi_only posts to followers-only, snapshots the prior visibility state. Lifting restores the exact pre-ban state. Idempotent (re-shadowbanning preserves the original snapshot).
- **Post restriction** — softer demotion that forces a single post to followers-only without touching the user's other content.
- **Takedown** — full removal.

The admin triage UI is not yet built (this is one of the active development surfaces).

---

## 10. Bots

Obi runs ~500 LLM-driven bot accounts (`backend/bots/`) for testing and to populate early-stage activity. Key facts for legal/security review:

- Bots are **clearly internal** — they exist for development testing, not deception of real users at scale
- Each bot is a distinct persona across 10 categories (celebrities, athletes, musicians, streamers, politicians, influencers, government, studios, adult creators, regular users)
- Bot passwords are deterministically derived from `BOT_MASTER_KEY` via HMAC-SHA256 (no plaintext passwords stored, but reproducible for debugging)
- Bots use a **local LM Studio** instance (`LM_STUDIO_URL`) for text generation — no external LLM API calls, no data leaves the host
- Bots write to the database directly (bypassing HTTP rate limits) for performance
- Bots cannot target admin accounts (admin invisibility holds even in bot SQL)
- Bot activity follows per-persona schedules (active hour windows, jittered intervals, daily action budgets)

---

## 11. Public Surfaces (Unauthenticated)

**Public feed** (`public-feed.tsx`): chronological feed of posts where the creator has `profile_public=TRUE` AND the post visibility is `public`. Gated behind an **18+ AgeGate** before the feed renders. The CRT-monitor visual frame is intentional brand identity (not a debug artifact).

**Verify endpoint** (`/verify/:certId`): public certificate authenticity check. No login required. Used for external legal claims.

---

## 12. Technical Stack

**Frontend:** Expo SDK 55 (React Native) with Expo Router for file-based routing. State via Zustand stores (`auth`, `upload`, `notifications`, `videoStore`) + React Context for theming. Runs on iOS, Android, and web.

**Backend:** Node.js + Express. Routes in `backend/src/routes/`. Middleware in `backend/src/middleware/` (auth, admin, security, anonymize-ip). Direct SQL via `pg` Pool (no ORM). Socket.IO for real-time events.

**Database:** PostgreSQL 16. Schema in `backend/db/init.sql`, migrations in `backend/db/migrations/`.

**Object storage:** Cloudflare R2 (S3-compatible), accessed through an `objectStore` shim that preserves the retired MinIO call signatures. Media served via `/api/media/<key>` → presigned GET.

**Video:** Bunny Stream for transcoding + HLS delivery behind signed directory tokens (migrated from Cloudflare Stream, which still serves legacy pre-migration videos). Server-side ffmpeg (with `opentype.js` + `sharp`) burns provenance marks into downloadable MP4s.

**Microservices:**
- pHash service — Python Flask, port 5001, fingerprints media
- Watermark service — Python Flask, port 5002, embeds invisible per-viewer marks

**Local-only AI:** LM Studio for bot generation. No external AI APIs.

**Infrastructure:** Docker Compose for local dev (postgres, minio, phash, watermark). The Node backend and Expo frontend run on the host.

---

## 13. Security Posture

- **Bcrypt** for password hashing
- **JWT** for session tokens (signed with `JWT_SECRET`), refresh tokens for rotation
- **Helmet** for HTTP security headers
- **Tiered rate limiters:** auth (10/15min), posts (30/hr), messages (100/hr), upload (20/hr), sensitive operations like account delete (5/hr), WiFighter (120/hr)
- **Input sanitization middleware** on every request
- **2FA PIN codes** for sensitive operations
- **Recovery keys** for account recovery
- **HMAC-derived bot credentials** (no plaintext storage)
- **IP anonymization** at middleware entry (before any logging)
- **Anti-tamper checks** server-side on WiFighter decisions

---

## 14. What Obi Deliberately Does NOT Do

This list matters for legal and security review because it defines the *absence* of standard industry practices that often create privacy/liability exposure:

- No behavioral profiling
- No personalized "for you" feed
- No engagement-weighted ranking
- No third-party analytics
- No third-party ad networks
- No ad targeting
- No data sales
- No cross-site tracking
- No device fingerprinting beyond standard HTTP
- No long-term IP correlation (broken by daily-rotating salt)
- No external AI API calls (LM Studio is local)
- No A/B testing on users
- No dark patterns around consent (ToS is shown *before* the signup form, not buried)

---

## Document Provenance

This rundown was assembled from a structural code exploration of the Obi codebase as of 2026-05-23, current branch `master`. For specific technical claims, the authoritative source is always the code at the file paths cited. Recommended verification before sharing externally: confirm details around recovery key cryptography, DM transport security, and data retention policies, which were not exhaustively covered in this pass.

**Update — 2026-06-20.** Revised to reflect the storage/video migration (MinIO → Cloudflare R2; Cloudflare Stream → Bunny Stream) and the new **downloadable broadcasts** feature, which burns the visible channel provenance marks into a downloadable, pre-generated MP4 (§4, §5, §12).
