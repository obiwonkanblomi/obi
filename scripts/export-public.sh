#!/usr/bin/env bash
# Produce a clean, history-free copy of the project for the public repository.
#
# Why not just publish this repo? An early commit (38de708) contained a
# backend/.env with a real DATABASE_URL and MinIO credentials. It was deleted
# later, so it is gone from the working tree but still present in history.
# Exporting HEAD into a fresh repository publishes current code without that
# history — and without any uncommitted work in progress.
#
#   ./scripts/export-public.sh [target-dir]
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-$HOME/obi-public}"

if [ -e "$DEST" ]; then
  echo "refusing to overwrite existing $DEST" >&2
  exit 1
fi

echo "▶ exporting tracked files from HEAD…"
mkdir -p "$DEST"
git -C "$SRC" archive HEAD | tar -x -C "$DEST"

# Overlay the release-prep changes that are not committed yet (so this works
# before anything is pushed) while deliberately EXCLUDING in-progress feature
# work such as the unfinished adam-1.3 branch changes.
echo "▶ overlaying release-prep files…"
OVERLAY="
LICENSE
README.md
CONTRIBUTING.md
CODE_OF_CONDUCT.md
SECURITY.md
CHANGELOG.md
.env.example
.githooks/pre-commit
.github/workflows/ci.yml
deploy.sh
package.json
scripts/build-legal-pages.mjs
scripts/export-public.sh
src/app/+html.tsx
src/app/privacy.tsx
src/app/terms.tsx
src/app/rights.tsx
src/app/settings.tsx
src/components/legal-page.tsx
src/lib/legal.ts
src/config.ts
SELF-HOSTING.md
GOOD-FIRST-ISSUES.md
.github/ISSUE_TEMPLATE/bug_report.yml
.github/ISSUE_TEMPLATE/feature_request.yml
package-lock.json
backend/package-lock.json
eslint.config.js
SECURITY-REVIEW.md
backend/src/middleware/security.js
backend/LICENSE
backend/adam/config.js
backend/adam/mlx.js
backend/adam/term.js
backend/adam/gears-models.js
backend/adam/gears-external/gears-bridge.js
backend/src/routes/lab.js
backend/src/index.js
backend/src/routes/messages.js
backend/src/routes/auth.js
backend/src/middleware/auth.js
backend/db/migrations/2026-12-22-token-version.sql
backend/adam/persona.example.js
backend/adam/proactive.js
backend/adam/consolidate.js
backend/scripts/bunny-dryrun.js
backend/scripts/adam-benchmark-run.js
backend/scripts/download-watermark-dryrun.js
arcade-player/README.md
backend/package.json
backend/test/hamming.test.js
backend/test/bank-parser.test.js
"
for f in $OVERLAY; do
  if [ -e "$SRC/$f" ]; then
    mkdir -p "$DEST/$(dirname "$f")"
    cp -R "$SRC/$f" "$DEST/$f"
  else
    echo "  warning: missing $f" >&2
  fi
done

# Personal ops tooling: reverse-tunnel scripts, the owner's private agent
# rigging, and local Claude settings describe a specific set of machines and
# have no meaning in a public repo. Excluded deliberately, not by accident.
# Internal planning material — agent instructions, handoff notes, roadmap PDFs
# and editor settings. Useful to the owner, noise (or worse) in a public repo.
echo "▶ removing internal planning docs…"
for p in AGENTS.md CLAUDE.md Adam-Benchmark.md Obi-Handoff-2026-06-03.pdf \
         Obi-Rundown.md Obi-Rundown.pdf .vscode; do
  [ -e "$DEST/$p" ] && rm -rf "$DEST/$p" && echo "  removed $p"
done

echo "▶ removing owner-specific ops tooling…"
for p in backend/tunnel-ollama.sh backend/run-school.sh backend/adam/pi-extensions .claude; do
  [ -e "$DEST/$p" ] && rm -rf "$DEST/$p" && echo "  removed $p"
done

# The owner's persona names a real person and describes private hardware.
# Ship the generic example as persona.js instead.
if [ -f "$DEST/backend/adam/persona.example.js" ]; then
  cp "$DEST/backend/adam/persona.example.js" "$DEST/backend/adam/persona.js"
  echo "  substituted generic persona for the owner's"
fi

echo "▶ stripping anything secret-shaped…"
# Remove real secrets but KEEP the template a new contributor needs.
find "$DEST" -name ".env" -print -delete || true
find "$DEST" -name ".env.*" \
     ! -name ".env.example" ! -name ".env.sample" ! -name ".env.template" \
     -print -delete || true
find "$DEST" \( -name "secrets" -o -name "*.pem" -o -name "*.key" \) -print -delete || true

echo "▶ scanning for credentials…"
PATTERNS='sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----'
if grep -rIlE "$PATTERNS" "$DEST" 2>/dev/null | grep -v node_modules; then
  echo "✗ credential patterns found — investigate before publishing" >&2
  exit 1
fi
echo "✓ no credential patterns found"

echo "▶ initialising fresh repository (single commit, no history)…"
cd "$DEST"
git init -q
git add -A
git -c user.name="Obi" -c user.email="dev@obi.lat" commit -qm "Initial public release"
echo
echo "✓ ready at $DEST"
echo "  files: $(git ls-files | wc -l | tr -d ' ')"
echo
echo "Next:"
echo "  cd $DEST && git remote add origin git@github.com:<you>/obi.git && git push -u origin main"
