#!/usr/bin/env bash
set -uo pipefail
CF=/etc/caddy/Caddyfile
BAK="${CF}.bak.playlog.$(date +%s)"
cp "$CF" "$BAK"; echo "backed up -> $BAK"

python3 - "$CF" <<'PY'
import sys
f = sys.argv[1]; s = open(f).read()
if '/play-log' in s:
    print('play-log handle already present'); sys.exit(0)
needle = '# Obi /play - browser Doom'
if needle not in s:
    print('ERROR: anchor not found'); sys.exit(2)
i = s.index(needle); ls = s.rfind('\n', 0, i) + 1
block = (
"\t# Debug log sink for /play: the browser mirrors GZDoom's stdout/stderr here\n"
"\t# so we can read the real renderer / GLDEFS / lights output server-side.\n"
"\thandle /play-log {\n"
"\t\treverse_proxy 127.0.0.1:9998\n"
"\t}\n"
)
open(f, 'w').write(s[:ls] + block + s[ls:]); print('inserted /play-log handle')
PY
[ $? -eq 0 ] || { echo "insert failed; restoring"; cp "$BAK" "$CF"; exit 1; }

if caddy validate --config "$CF" --adapter caddyfile >/tmp/cv.txt 2>&1; then
  echo "caddy validate: OK"; systemctl reload caddy && echo "caddy reloaded ✓"
else
  echo "caddy validate FAILED — restoring:"; tail -8 /tmp/cv.txt; cp "$BAK" "$CF"; exit 1
fi

# (re)start the transient log-capture service
systemctl stop obi-playlog 2>/dev/null || true
systemd-run --unit=obi-playlog --collect $(command -v node) /opt/obi/play-capture.js >/dev/null 2>&1 && echo "play-capture started (unit obi-playlog)"
sleep 1
echo "capture health: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9998/)"
