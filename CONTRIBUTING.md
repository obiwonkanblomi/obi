# Contributing to Obi

Thanks for helping. Obi handles user identity and ownership evidence, so a
few rules matter more here than in a typical web app.

Questions: join the Discord at https://discord.gg/Hrm5UazQMS.

## Getting set up

Enable the credential guard once per clone:

```bash
git config core.hooksPath .githooks
```


1. `npm install` (app) and `npm install --prefix backend` (API)
2. Copy `.env.example` to `.env` and fill in `DATABASE_URL`
3. Apply `backend/db/init.sql` and the migrations in order
4. `npm run web` for the client, `npm run dev --prefix backend` for the API

## How changes land

`main` is protected: direct pushes are rejected, and a pull request must pass
CI (`Backend (tests)` and `App (typecheck, lint, web export)`) before it can
merge. Fork, branch, open a PR — that's the only path in, for maintainers too.

## Before you open a pull request

- `npm run lint` passes
- `npm run test --prefix backend` passes
- New behaviour that touches auth, ownership certificates, or payments needs a test

## What we especially want

- Tests for existing behaviour (auth, uploads, certificates, search routing)
- Accessibility fixes on web and mobile
- Translations — the app already ships `src/lib/i18n.ts`
- Documentation for the search stack

## Ground rules

- **Never commit secrets.** `.env`, `secrets/`, and VAPID keys are gitignored; a
  pre-commit hook blocks obvious key patterns.
- **Do not weaken the ownership guarantees** (fingerprint, timestamp,
  certificate) without discussion in an issue first.
- **Age-gating is not optional.** Any change that could let minors register
  will be rejected.
- Be decent to each other — see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Commit style

Conventional commits are appreciated (`feat:`, `fix:`, `docs:`), one logical
change per PR. Squash on merge.

## Licence of contributions

Client contributions are accepted under Apache-2.0; backend contributions
under AGPL-3.0-only. By opening a PR you confirm you have the right to submit
the code under those terms.
