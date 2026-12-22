#!/bin/bash
# Lab terminal fast path (2026-09-13): cloudflared on the MINI so the browser
# reaches the pi pty as browser → CF edge (~2ms from home) → mini, skipping the
# VPS round trip that costs ~390ms per keystroke echo (VPS is 181ms away and
# the proxy path goes home→VPS→home).
#
# Prereq (interactive, once): `cloudflared tunnel login` — pick the obi.lat
# zone; it drops ~/.cloudflared/cert.pem. Then run this script on the mini.
#
# Exposure is safe by two layers: the ingress below only forwards /term* (the
# rest of the relay 404s), and the relay itself requires an admin JWT on /term
# (backend/adam/term.js authed()) — the IP allowlist was never the auth boundary.
set -euo pipefail

TUNNEL=obi-term
HOSTNAME=term.obi.lat
CFD=/opt/homebrew/bin/cloudflared
CFDIR="$HOME/.cloudflared"
PLIST="$HOME/Library/LaunchAgents/com.obi.term-tunnel.plist"

[ -f "$CFDIR/cert.pem" ] || { echo "✗ $CFDIR/cert.pem missing — run: cloudflared tunnel login (pick obi.lat)"; exit 1; }

# Create the tunnel if it doesn't exist yet (idempotent re-runs).
if ! $CFD tunnel list 2>/dev/null | grep -q " $TUNNEL "; then
  $CFD tunnel create $TUNNEL
fi
UUID=$($CFD tunnel list | awk -v t="$TUNNEL" '$2==t {print $1}')
[ -n "$UUID" ] || { echo "✗ could not resolve tunnel UUID"; exit 1; }

# DNS: term.obi.lat → this tunnel (no-op if the record already exists).
$CFD tunnel route dns $TUNNEL $HOSTNAME || true

cat > "$CFDIR/config.yml" <<EOF
tunnel: $UUID
credentials-file: $CFDIR/$UUID.json
# http2, NOT quic (the default): measured 2026-09-13 — QUIC connections got
# routed through the Santiago POP (204ms keystroke echo); http2 rides the
# local Quito POP (6ms). If latency ever regresses, check `grep Registered
# /tmp/term-tunnel.log` — all connections should be the local colo.
protocol: http2
ingress:
  # ONLY the terminal websocket, and via the dedicated :8790 listener (term.js
  # startPublic) which serves nothing but the JWT-gated /term upgrade — NOT
  # :8787, whose /term-sessions and /term-kill would match a ^/term prefix.
  - hostname: $HOSTNAME
    path: ^/term$
    service: http://127.0.0.1:8790
  - service: http_status:404
EOF

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.obi.term-tunnel</string>
  <key>ProgramArguments</key><array>
    <string>$CFD</string>
    <string>--no-autoupdate</string>
    <string>tunnel</string>
    <string>run</string>
    <string>$TUNNEL</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/term-tunnel.log</string>
  <key>StandardErrorPath</key><string>/tmp/term-tunnel.log</string>
</dict></plist>
EOF

# kickstart doesn't reload an edited plist — bootout + bootstrap (house rule).
launchctl bootout "gui/$(id -u)/com.obi.term-tunnel" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 3
launchctl list | grep com.obi.term-tunnel || { echo "✗ tunnel agent not running — see /tmp/term-tunnel.log"; exit 1; }
# Restart the relay: with config.yml present, term.js skips the quick tunnel
# and /term-host starts advertising the named hostname.
launchctl kickstart -k "gui/$(id -u)/com.obi.adam"
echo "✓ $TUNNEL running ($UUID) — $HOSTNAME → 127.0.0.1:8787 (/term only)"
echo "  Verify: tail /tmp/term-tunnel.log; then reload the Lab — the status dot should connect via $HOSTNAME."
