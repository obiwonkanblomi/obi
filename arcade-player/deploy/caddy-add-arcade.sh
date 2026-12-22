#!/usr/bin/env bash
set -uo pipefail
CF=/etc/caddy/Caddyfile
BAK="${CF}.bak.arcade.$(date +%s)"
cp "$CF" "$BAK"; echo "backed up -> $BAK"

python3 - "$CF" <<'PY'
import sys
f = sys.argv[1]; s = open(f).read()
if '/gamepk3/' in s:
    print('arcade handles already present'); sys.exit(0)
needle = '# HLS origin for the Bunny pull zone'
if needle not in s:
    print('ERROR: anchor not found'); sys.exit(2)
i = s.index(needle); ls = s.rfind('\n', 0, i) + 1
block = (
"\t# Arcade: the isolated player fetches game files SAME-ORIGIN here; proxy to\n"
"\t# the backend, which streams the normalized pk3 from R2 / returns metadata.\n"
"\t@gamepk3 path_regexp gp ^/gamepk3/([0-9A-Fa-f-]+)$\n"
"\thandle @gamepk3 {\n"
"\t\trewrite * /api/arcade/{re.gp.1}/pk3\n"
"\t\treverse_proxy 127.0.0.1:3000\n"
"\t}\n"
"\t@gamemeta path_regexp gm ^/gamemeta/([0-9A-Fa-f-]+)$\n"
"\thandle @gamemeta {\n"
"\t\trewrite * /api/arcade/{re.gm.1}\n"
"\t\treverse_proxy 127.0.0.1:3000\n"
"\t}\n"
)
open(f, 'w').write(s[:ls] + block + s[ls:]); print('inserted arcade handles')
PY
[ $? -eq 0 ] || { echo "insert failed; restoring"; cp "$BAK" "$CF"; exit 1; }

if caddy validate --config "$CF" --adapter caddyfile >/tmp/cv.txt 2>&1; then
  echo "caddy validate: OK"; systemctl reload caddy && echo "caddy reloaded ✓"
else
  echo "caddy validate FAILED — restoring:"; tail -8 /tmp/cv.txt; cp "$BAK" "$CF"; exit 1
fi
