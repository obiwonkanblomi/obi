#!/usr/bin/env bash
# live-hook.sh <event> <streamPath>
#
# Called by MediaMTX runOnPublish / runOnUnpublish (see deploy/mediamtx.yml).
# Notifies the Obi backend so it can flip is_live, notify followers, and kick
# off the recording→Bunny handoff. Sends JSON (the backend only parses JSON) and
# the shared secret header. Best-effort: never fail the MediaMTX process.
#
# Requires LIVE_AUTH_SHARED_SECRET in the environment (provided by the systemd
# unit's EnvironmentFile). streamPath is our opaque "obi_<hex>" id — no escaping
# concerns. Deploy to /opt/obi/live/live-hook.sh and `chmod +x`.

set -uo pipefail

EVENT="${1:-}"
STREAM_PATH="${2:-}"
BACKEND="${LIVE_BACKEND_URL:-http://127.0.0.1:3000}"

[ -z "$EVENT" ] || [ -z "$STREAM_PATH" ] && exit 0

curl -fsS -m 5 -X POST "${BACKEND}/api/live/event" \
  -H "Content-Type: application/json" \
  -H "x-live-secret: ${LIVE_AUTH_SHARED_SECRET:-}" \
  -d "{\"event\":\"${EVENT}\",\"path\":\"${STREAM_PATH}\"}" \
  >/dev/null 2>&1 || true

exit 0
