<p align="center">
  <img src="assets/logo-square.png" alt="Obi" width="112" />
</p>

# Obi

[![CI](https://github.com/obiwonkanblomi/obi/actions/workflows/ci.yml/badge.svg)](https://github.com/obiwonkanblomi/obi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Backend: AGPL-3.0](https://img.shields.io/badge/backend-AGPL--3.0-blue.svg)](backend/LICENSE)
[![Self-hostable](https://img.shields.io/badge/self--hosting-guide-blueviolet.svg)](SELF-HOSTING.md)

Obi is a privacy-first publishing platform for adult creators. Everything you
post is fingerprinted at publication, timestamped, and registered to you — so
prior ownership is provable even if the content is copied elsewhere.

**Run your own instance** — see [SELF-HOSTING.md](SELF-HOSTING.md). Postgres,
MinIO and the API come up with `docker compose`; point the client at your API
with `EXPO_PUBLIC_API_URL`.

- **Web + mobile app**: Expo / React Native (same codebase, `src/app` router)
- **API**: Node/Express, PostgreSQL, Socket.IO
- **Storage**: S3-compatible buckets, optional Bunny Stream for video
- **Search**: curated web index with SearXNG fallback

> Obi is 18+ only. See [terms](/terms) and [privacy](/privacy).

## What it does

| Area | Summary |
|---|---|
| Ownership proof | SHA-256 fingerprint per post, timestamped certificate, downloadable PDF |
| Protection | Web crawler for unauthorised copies, DMCA takedown assistance |
| Social | Feed, follows, DMs, notifications, channels, live/broadcast |
| Media | Image/video upload, watermarking, perceptual hashing (phash) |
| Adam | In-app assistant with its own installable surface (`/adam`) |

## Repository layout

```
src/              Expo app (routes in src/app, components, stores, lib)
  app/            expo-router routes — privacy.tsx, terms.tsx are public pages
  lib/legal.ts    Single source of truth for legal copy
backend/          Express API (src/routes/*, db/migrations, jobs)
scripts/          Build helpers, including build-legal-pages.mjs
public/           Static assets copied verbatim into the web export
deploy.sh         Promote web/api to the VPS
```

## Quick start (app)

```bash
npm install
npm run web        # http://localhost:8081
```

`src/config.ts` points at the API. For local work you'll usually want the
backend running too (below) and `EXPO_PUBLIC_API_URL` pointed at it.

## Quick start (API)

```bash
cd backend
npm install
cp ../.env.example .env      # then fill in DATABASE_URL at minimum
npm run dev                  # nodemon on src/index.js
```

PostgreSQL is required. Apply `backend/db/init.sql`, then the files in
`backend/db/migrations/` in order.

Minimum viable environment: `DATABASE_URL`, `JWT_SECRET`, `APP_URL`.
Everything else (R2/S3 uploads, Bunny video, Resend email, VAPID push) is
optional and degrades gracefully when unset.

## Testing

```bash
npm test --prefix backend     # node:test — auth, bank parsing, gateway routing
```

Frontend has no test runner yet; CI runs typecheck + lint + a web export so
regressions surface before merge.

## Building and deploying

```bash
./deploy.sh web     # expo export → static legal pages → rsync to VPS
./deploy.sh api     # backend → VPS, restart service
```

`deploy.sh` refuses to sync `.env`, `node_modules`, or virtualenvs. Static
legal pages are regenerated from `src/lib/legal.ts` on every web deploy, so
the public `/privacy` and `/terms` can never drift from the in-app modal.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

**Discord:** https://discord.gg/Hrm5UazQMS — for contributors and
people self-hosting their own instance. Please don't ask for an account on the
hosted deployment there; run your own and we'll help you get it working.

New here? Start with [GOOD-FIRST-ISSUES.md](GOOD-FIRST-ISSUES.md).

## License

- Client (this repository): Apache-2.0 — see [LICENSE](LICENSE)
- Backend (`backend/`): AGPL-3.0-only — see [backend/LICENSE](backend/LICENSE)

The split is deliberate: the client is permissive so people can build clients
freely, while the server stays copyleft so a hosted fork must publish its
changes.
