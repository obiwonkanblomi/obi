# Changelog

All notable changes are recorded here. This project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security
- Session revocation: `users.token_version` is embedded in every access token and
  checked on each request, so a password reset (or `POST /api/auth/signout-all`)
  invalidates existing sessions instead of leaving them valid for 7 days.
- Public `/verify` now has a dedicated 20-per-15-minute limiter; it accepts an
  unauthenticated file upload and was previously bounded only by the global limit.
- Owner identity removed from the codebase: the shipped persona is a generic
  template, and owner/DM-allowlist lookups no longer fall back to a real username.
- Instance CORS origins are environment-driven (`EXTRA_ALLOWED_ORIGINS`) rather
  than listing a private network address.

### Added
- `GET /.well-known/obi-instance.json` — secret-free federation discovery.
- `SELF-HOSTING.md`, `SECURITY-REVIEW.md`.
- `EXPO_PUBLIC_API_URL` — self-hosted clients no longer default to obi.lat.
- `scripts/export-public.sh` — produces a clean, history-free public tree.

### Added
- Public, statically rendered `/privacy`, `/terms`, and `/rights` pages, generated
  from `src/lib/legal.ts` during every web deploy.
- Document metadata: title, description, canonical, Open Graph and Twitter card
  tags in the served HTML shell.
- Apache-2.0 (client) and AGPL-3.0-only (backend) licences.
- Contributor documentation: CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, this changelog.
- CI workflow running typecheck, lint, web export, and backend tests.

### Changed
- The in-app legal modal and the public legal pages now share one source of truth,
  so they cannot drift apart.

## [1.0.0]

- Initial public snapshot.
