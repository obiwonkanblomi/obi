#!/usr/bin/env bash
#
# Obi deploy — push site fixes from this Mac to the 1984 VPS.
#
#   ./deploy.sh web          Build the static web export + push it (frontend)
#   ./deploy.sh api          Push backend code + restart the API
#   ./deploy.sh api --deps   ...and sync package.json + reinstall deps
#                            (rebuilds sharp from source — needed on the v1 CPU)
#   ./deploy.sh services     Push phash/watermark code + restart those services
#   ./deploy.sh all          web + api
#
# Local dev is unchanged: `npx expo start` on this Mac as always. This
# script is only for promoting changes to production (obi.lat on the VPS).
#
# NOTE: never syncs backend/.env (the VPS has its own values) or any
# node_modules / venv (those live on the server). See project memory:
# project-deployment, vps_cpu_v1_constraint.

set -euo pipefail
cd "$(dirname "$0")"
VPS=obi-vps

say() { printf '\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }

deploy_web() {
  say "Building web export (npx expo export -p web)…"
  npx expo export -p web
  node scripts/build-legal-pages.mjs
  brand_adam_html
  say "Pushing dist/ → ${VPS}…"
  rsync -az --delete -e ssh dist/ "${VPS}":/opt/obi/dist/
  ssh "${VPS}" 'chmod -R a+rX /opt/obi/dist'
  ok "Frontend live. HTML is no-cache, so it's visible immediately; hashed assets cache-bust on their own."
}

# /adam is Adam's own installable app (2026-09-05): the static export only carries the
# GLOBAL PWA tags from +html.tsx (Obi's), and route-level <Head> tags are not prerendered.
# Patch adam.html so the SERVED HTML already names Adam's manifest/icon/title (iOS reads
# these at "Add to Home Screen"; the route's runtime effect covers in-app navigation).
brand_adam_html() {
  local f=dist/adam.html
  [[ -f "$f" ]] || return 0
  sed -i '' \
    -e 's#<link rel="manifest" href="/manifest.webmanifest"/>#<link rel="manifest" href="/adam.webmanifest"/>#' \
    -e 's#<link rel="apple-touch-icon" href="/icon-192.png"/>#<link rel="apple-touch-icon" href="/adam-apple-touch.png"/>#' \
    -e 's#<meta name="apple-mobile-web-app-title" content="Obi"/>#<meta name="apple-mobile-web-app-title" content="Adam"/>#' \
    -e 's#<meta name="theme-color" content="\#000000"/>#<meta name="theme-color" content="\#0A0A0A"/>#' \
    -e 's#<title>[^<]*</title>#<title>Adam</title>#' "$f"
  grep -q 'adam.webmanifest' "$f" && say "Branded dist/adam.html as the Adam app" || say "⚠ adam.html branding did not apply (markup changed?)"
}


deploy_api() {
  say "Pushing backend/ → ${VPS} (excluding node_modules, .env, key file, runtime files)…"
  # NEVER sync/delete the at-rest encryption key (.enc_key) or .env — they
  # live only on the VPS. Without this exclude, --delete would wipe the key
  # (it's not in the local tree) and make every encrypted column unreadable.
  # Stamp the commit being shipped — adam/ops.js reads backend/BUILD on the VPS (no .git there)
  # so the Lab's version chip shows what's actually running (2026-09-05).
  git rev-parse --short HEAD > backend/BUILD 2>/dev/null || true
  rsync -az --delete \
    --exclude node_modules --exclude .env --exclude .enc_key \
    --exclude '*.log' --exclude '*.pid' \
    -e ssh backend/ "${VPS}":/opt/obi/backend/
  if [[ "${1:-}" == "--deps" ]]; then
    say "Reinstalling deps + rebuilding sharp from source (v1 CPU)…"
    ssh "${VPS}" 'cd /opt/obi/backend && npm install --no-audit --no-fund && \
      SHARP_FORCE_GLOBAL_LIBVIPS=1 npm install --no-save sharp@0.33.5'
  fi
  say "Restarting obi-backend…"
  ssh "${VPS}" 'systemctl restart obi-backend && sleep 2 && systemctl is-active obi-backend'
  ok "Backend deployed."
}

deploy_services() {
  say "Pushing services/ → ${VPS} (excluding venv)…"
  rsync -az --exclude venv -e ssh services/ "${VPS}":/opt/obi/services/
  say "Restarting obi-phash + obi-watermark…"
  ssh "${VPS}" 'systemctl restart obi-phash obi-watermark && sleep 2 && \
    systemctl is-active obi-phash obi-watermark'
  ok "Services deployed."
}

deploy_staging() {
  say "Building staging web export (--clear busts Metro cache)…"
  EXPO_PUBLIC_ENV=staging npx expo export -p web --clear
  brand_adam_html
  say "Pushing dist/ → ${VPS}:/opt/obi/dist-staging (never prod dist/)…"
  rsync -az --delete -e ssh dist/ "${VPS}":/opt/obi/dist-staging/
  ssh "${VPS}" 'chmod -R a+rX /opt/obi/dist-staging'
  ok "Staging frontend live at https://test.obi.lat"
}

# Dispatch over ALL targets, not just $1 — `./deploy.sh web api` used to match only
# `web)` and silently skip the backend (which stranded backend changes on an un-
# restarted server). Now every target runs; --deps is a flag, captured separately.
[ "$#" -eq 0 ] && { echo "Usage: ./deploy.sh {web | api [--deps] | services | staging | all}  (multiple targets allowed)"; exit 1; }
DEPS=""; for a in "$@"; do [ "$a" = "--deps" ] && DEPS="--deps"; done
for a in "$@"; do
  case "$a" in
    web)      deploy_web ;;
    api)      deploy_api "$DEPS" ;;
    services) deploy_services ;;
    staging)  deploy_staging ;;
    all)      deploy_web; deploy_api "$DEPS"; deploy_services ;;
    --deps)   ;;   # flag, already captured into $DEPS
    *) echo "Usage: ./deploy.sh {web | api [--deps] | services | staging | all}  (multiple targets allowed)"; exit 1 ;;
  esac
done
printf '\033[1;32m🚀 Done.\033[0m\n'
