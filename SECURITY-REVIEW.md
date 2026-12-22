# Security review — December 2026

Scope: the Obi client, the Express API, the public deployment surface
(`obi.lat`, `api.obi.lat`, `chat.obi.lat`), and everything that would be
included in a public release.

Method: source review of authentication, authorisation, rate limiting and the
admin surfaces; live probing of the public API and the web sockets; a scan of
the working tree and full git history for credentials and personal
identifiers; and a review of what a public export would actually contain.

## Controls verified working

| Control | Evidence |
|---|---|
| Passwords hashed with bcrypt cost 12 | `auth.js:188`, `:193` |
| Login lockout after repeated failures | `MAX_LOGIN_ATTEMPTS` + `login_attempts` table |
| Token checked against the database on every request | `middleware/auth.js` (rejects deleted and banned accounts immediately) |
| Admin routes require auth **and** `is_admin` | `middleware/admin.js`; live probe returns 401 |
| Admin terminal WebSocket verifies JWT and admin flag | `ws/term-proxy.js`, 401 otherwise |
| Public profile endpoint omits email and respects privacy flags | `users.js:459` (`profile_public`, `discoverable`) |
| Global + per-route rate limiting | `middleware/security.js`, `apiLimiter` = 3000/15 min |
| Security headers | `helmet` |
| Reverse tunnel binds VPS-localhost only | `tunnel-ollama.sh` |
| Origin not directly reachable | DNS resolves to Cloudflare; ports 22/5432/6379/3000/11434/11435 filtered |
| Personal chat instance closed to signup | `chat.obi.lat/api/config` → `enable_signup: false` |

## Fixed during this review

1. **Home network published in the client/server source.** LAN IPs, the Mac's
   hostname, and absolute home-directory paths appeared in Adam's modules, the Lab
   route, and the CORS allowlist. All are now environment-driven, and the
   owner-specific ops tooling (reverse-tunnel script, private agent rigging,
   local editor settings) is excluded from the public export.
2. **Unbounded public upload endpoint.** `/verify/:id/check` accepted 50 MB
   uploads with only the global limiter. Now capped at 20 attempts / 15 min.
3. **Self-hosted clients phoned home.** `API_URL` was hardcoded to
   `https://api.obi.lat`. It now honours `EXPO_PUBLIC_API_URL`, so a fork does
   not silently send its users' traffic to the hosted service.

## Residual risks (accepted or recommended)

| # | Risk | Severity | Recommendation |
|---|---|---|---|
| 1 | Access tokens live 7 days and are not revocable — a leaked token works until expiry even after a password change | **High** | Add `users.token_version`, include it in the JWT, verify in `authMiddleware`, bump on password change and "log out everywhere" |
| 2 | No second factor anywhere (app, API, OWUI) | **High** for the owner account | TOTP on the admin account at minimum; Cloudflare Access in front of `chat.obi.lat` |
| 3 | The owner's personal chat instance is internet-facing | **High** | Put Cloudflare Access (Zero Trust) in front; it is login-only but still exposed to credential stuffing |
| 4 | A real `backend/.env` was committed in `38de708` and removed later; it remains in local git history | **High** | Rotate `DATABASE_URL` password, `JWT_SECRET`, MinIO keys. Never push that repository — publish via `scripts/export-public.sh` |
| 5 | Login lockout is keyed by email, so an attacker can lock a known account for 15 minutes | Low | Acceptable; optionally key on email+IP |
| 6 | Default compose passwords (`obi_password_local`, `obi_minio_secret`) | Low (dev) | Documented; self-hosters must change them |
| 7 | Dependency vulnerabilities not assessed | Unknown | Run `npm audit` in both packages before release and in CI |
| 8 | No automated test covers authentication | Medium | Tests exist for pHash and bank parsing; auth tests are the next priority |

## What a public repository now contains

Verified by running `scripts/export-public.sh`:

- 393 files, a single fresh commit, no prior history
- no `.env`, no `.pem`/`.key`, no `secrets/`
- no LAN IPs, no machine hostnames, no home-directory paths
- no `tunnel-ollama.sh`, `run-school.sh`, `adam/pi-extensions/`, or `.claude/`

## Reporting

See [SECURITY.md](SECURITY.md). Do not open a public issue for a vulnerability.
