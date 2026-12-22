#!/bin/zsh
# Adam connects to his Gears machine and plays.
#   Usage: adam-play.sh [mode] [relay]
#   mode : enemy-squad (default) | enemy-solo | ally-solo | campaign
#   relay: home (default, direct LAN tunnel to winrig) | obi (bounce through the VPS)
MODE=${1:-enemy-squad}
RELAY=${2:-home}
BRAIN_URL=${BRAIN_URL:-http://localhost:11434}
BRAIN_MODEL=${BRAIN_MODEL:-lfm2:24b-a2b}

echo "== Adam plays Gears (mode=$MODE, relay=$RELAY) =="

# 1) ensure the tunnel to the game machine's WarAgent, on local port 18099
if [[ "$RELAY" == "obi" ]]; then
  # game machine reverse-tunnels its agent to VPS:18099; we forward VPS:18099 -> here:18099
  pgrep -f "18099:localhost:18099" >/dev/null || { ssh -f -N -L 18099:localhost:18099 obi-vps && sleep 2; }
else
  # direct: forward winrig:8099 -> here:18099
  pgrep -f "18099:127.0.0.1:8099" >/dev/null || { ssh -f -N -L 18099:127.0.0.1:8099 winrig && sleep 2; }
fi

# 2) wait patiently for a LIVE match (up to ~20 min) — you can queue Adam's role,
#    then launch + set up the game at your own pace; he stays ready and slots in
#    the moment the Warzone match goes live.
tries=0
until printf 'ping\n' | nc -w 4 127.0.0.1 18099 2>/dev/null | grep -q '"ok":true'; do
  tries=$((tries+1)); if (( tries > 300 )); then echo "stood down after ~20 min with no live match — re-select a role when you're ready to play."; exit 1; fi
  echo "  ready & watching for your match..."; sleep 4
done
echo "  match live — slotting in."

# 3) play
cd ~/adam-gears-bridge
AGENT_PORT=18099 BRAIN_URL="$BRAIN_URL" BRAIN_MODEL="$BRAIN_MODEL" MODE="$MODE" node gears-bridge.js
