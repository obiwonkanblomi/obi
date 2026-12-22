# Good first issues

Ready-made starting points for new contributors. Each is self-contained and
doesn't require understanding the whole codebase.

1. **Auth tests for the token-revocation path**
   `backend/test/auth.test.js` — cover: a token minted before a password reset
   is rejected after it, `POST /api/auth/signout-all` invalidates sessions, and
   a banned account is refused on its next request. The middleware logic lives
   in `backend/src/middleware/auth.js`.

2. **Replace `xlsx` in the bank-statement parser**
   `npm audit` reports no fixed version for `xlsx` (abandoned). `adam/bank-parser.js`
   uses it to read uploaded spreadsheets. Swap in a maintained parser and add
   tests for a CSV, an XLSX, and a malformed file.

3. **Accessibility pass on the web client**
   Run an axe or Lighthouse audit against the web export, file the top findings,
   fix the contrast and focus-order issues. `src/app` is the place to look.

4. **Translation completeness**
   `src/lib/i18n.ts` has Spanish entries but the coverage is partial. Add a check
   that fails CI when a key exists in English and is missing in another locale.

5. **Dockerfile for the API**
   `docker-compose.yml` covers Postgres and MinIO but not the backend itself.
   Add a Dockerfile, wire it into compose, and document it in SELF-HOSTING.md.

6. **Self-hosting smoke test**
   A script that boots compose, applies migrations, starts the API, and asserts
   `/health` plus `/.well-known/obi-instance.json` respond. Catches the
   "works on my machine" class of self-hosting bug.

7. **Clear the lint backlog**
   `npx eslint .` reports roughly 150 errors and 250 warnings, almost all
   pre-existing style issues (`Array<T>` → `T[]`, unused vars, missing hook
   deps). Most are auto-fixable with `npx eslint . --fix`. CI runs lint as
   non-blocking until this reaches zero — landing it lets us flip the gate on.
