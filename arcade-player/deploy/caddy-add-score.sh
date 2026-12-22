#!/usr/bin/env bash
# Adds the leaderboard same-origin proxies to the live-origin.obi.lat block so
# the cross-origin-isolated player can submit/read scores without CORS. Insert
# alongside the existing @gamepk3 / @gamemeta handles. Idempotent.
set -e
sudo cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.score.$(date +%s)"
sudo python3 - <<'PY'
p = "/etc/caddy/Caddyfile"
s = open(p).read()
marker = "\t# HLS origin for the Bunny pull zone"
block = """\t@gamescore path_regexp gsc ^/gamescore/([0-9A-Fa-f-]+)$
\thandle @gamescore {
\t\trewrite * /api/arcade/{re.gsc.1}/score
\t\treverse_proxy 127.0.0.1:3000
\t}
\t@gamescores path_regexp gss ^/gamescores/([0-9A-Fa-f-]+)$
\thandle @gamescores {
\t\trewrite * /api/arcade/{re.gss.1}/scores
\t\treverse_proxy 127.0.0.1:3000
\t}
"""
if "gamescore" in s:
    print("already present")
else:
    s = s.replace(marker, block + marker, 1)
    open(p, "w").write(s)
    print("inserted")
PY
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy && echo "reloaded"
