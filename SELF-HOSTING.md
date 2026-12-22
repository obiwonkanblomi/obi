# Self-hosting Obi

You can run your own Obi instance: your database, your storage, your rules.
Nothing is sent to obi.lat unless you point your client at it.

## Requirements

- Node.js 20+
- PostgreSQL 16
- Optional: S3-compatible storage (MinIO works), or Cloudflare R2
- Optional: ffmpeg for video processing

## 1. Start the dependencies

```bash
docker compose up -d postgres minio
```

This brings up Postgres (`obi_user` / `obi_password_local`) and MinIO
(`obi_minio` / `obi_minio_secret`). Those are **development defaults** — change
them before exposing anything publicly.

## 2. Configure the API

```bash
cp .env.example backend/.env
```

Set at minimum:

```ini
DATABASE_URL=postgres://obi_user:obi_password_local@localhost:5432/obi
JWT_SECRET=<generate 64 random bytes>
APP_URL=http://localhost:8081
```

Generate a secret with:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

## 3. Create the schema

`init.sql` runs automatically on a fresh Postgres container. To apply it by
hand, then layer the migrations in order:

```bash
psql "$DATABASE_URL" -f backend/db/init.sql
for f in backend/db/migrations/*.sql; do psql "$DATABASE_URL" -f "$f"; done
```

## 4. Run it

```bash
npm install --prefix backend && npm run dev --prefix backend   # API on :3000
npm install && npx expo start --web                            # client on :8081
```

## 5. Point the client at *your* API

The client defaults to `https://api.obi.lat`. For your own instance, build with:

```bash
EXPO_PUBLIC_API_URL=https://api.yourdomain.tld npx expo export -p web
```

Without that variable the client will talk to obi.lat — which is the correct
default for the hosted service and the wrong one for you.

## 6. Publish your instance metadata

Obi exposes a secret-free discovery document so other instances know where to
verify certificates you issue:

```
GET /.well-known/obi-instance.json
```

Configure it with `INSTANCE_NAME`, `INSTANCE_CONTACT`, and
`PUBLIC_VERIFY_BASE` in `backend/.env`.

## Federation status

Today Obi federates **verification, not content**: an instance can confirm that
a certificate ID was issued by another instance by querying its
`/verify/<certificateId>` surface. There is no content mirroring, no shared
feed, and no cross-instance account.

That is deliberate. Content federation brings moderation, spam, and legal
obligations along with it; verification federation gives you the useful part
without the liability.

## Hardening checklist before you expose an instance

- [ ] Replace the default database and MinIO passwords
- [ ] `JWT_SECRET` is 64 random bytes and unique to you
- [ ] HTTPS terminated by a proxy you trust (Cloudflare, Caddy, nginx)
- [ ] Signups gated however you want (`MAX_USER_SIGNUPS`, invite gate)
- [ ] Backups of Postgres configured and tested
- [ ] `EXTRA_ALLOWED_ORIGINS` lists only origins you control
