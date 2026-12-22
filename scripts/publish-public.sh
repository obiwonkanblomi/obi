#!/usr/bin/env bash
# Publish the release-prep tree as a pull request.
#
# `main` is protected: direct pushes (including force pushes) are rejected by
# the repository ruleset. So publishing now means: build the clean tree, sync
# it into a persistent clone, commit on a branch, push the branch, open a PR.
#
#   ./scripts/publish-public.sh          # branch + push, prints the PR URL
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PUBLIC="${PUBLIC_DIR:-$HOME/obi-public}"
REMOTE="${PUBLIC_REMOTE:-git@github.com:obiwonkanblomi/obi.git}"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

echo "▶ building clean tree…"
"$SRC/scripts/export-public.sh" "$STAGE/tree" >/dev/null

if [ ! -d "$PUBLIC/.git" ]; then
  echo "▶ cloning $REMOTE"
  git clone -q "$REMOTE" "$PUBLIC"
fi

cd "$PUBLIC"
git config user.name  >/dev/null 2>&1 || git config user.name  "Obi"
git config user.email >/dev/null 2>&1 || git config user.email "dev@obi.lat"

echo "▶ syncing tree into $PUBLIC (keeping .git)…"
git fetch -q origin
git checkout -q main 2>/dev/null || git checkout -q -B main origin/main
git reset -q --hard origin/main
rsync -a --delete --exclude '.git' "$STAGE/tree/" "$PUBLIC/"

if [ -z "$(git status --porcelain)" ]; then
  echo "✓ nothing to publish — the public tree already matches"
  exit 0
fi

BRANCH="release/$(date +%Y-%m-%d-%H%M)"
git checkout -q -b "$BRANCH"
git add -A
git commit -qm "Release $(date +%Y-%m-%d)"
git push -q -u origin "$BRANCH"

REPO_PATH="$(printf '%s' "$REMOTE" | sed -E 's#.*github\.com[:/]##; s#\.git$##')"
echo
echo "✓ pushed $BRANCH"
echo "  open the PR: https://github.com/$REPO_PATH/compare/main...$BRANCH?expand=1"
