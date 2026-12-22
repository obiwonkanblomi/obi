#!/usr/bin/env bash
# Add a scoped /play handle to live-origin.obi.lat. Backup + validate + reload,
# auto-restore on failure. Idempotent.
set -uo pipefail
CF=/etc/caddy/Caddyfile
BAK="${CF}.bak.play.$(date +%s)"

cp "$CF" "$BAK"
echo "backed up -> $BAK"

python3 - "$CF" <<'PY'
import sys
f = sys.argv[1]
s = open(f).read()
if '/opt/obi/play' in s:
    print('play block already present — no change')
    sys.exit(0)
needle = '# HLS origin for the Bunny pull zone'
if needle not in s:
    print('ERROR: anchor not found; aborting'); sys.exit(2)
i = s.index(needle)
line_start = s.rfind('\n', 0, i) + 1
block = (
"\t# Obi /play - browser Doom (uzdoom-wasm). Served on this separate origin so\n"
"\t# the cross-origin-isolation headers the pthreads engine requires are scoped\n"
"\t# to /play ONLY and never touch the main app (obi.lat) or the HLS handles.\n"
"\thandle /play {\n"
"\t\tredir * /play/ 308\n"
"\t}\n"
"\thandle_path /play/* {\n"
"\t\troot * /opt/obi/play\n"
"\t\theader {\n"
"\t\t\tCross-Origin-Opener-Policy \"same-origin\"\n"
"\t\t\tCross-Origin-Embedder-Policy \"require-corp\"\n"
"\t\t\tCross-Origin-Resource-Policy \"cross-origin\"\n"
"\t\t\tCache-Control \"no-store\"\n"
"\t\t}\n"
"\t\t@wasm path *.wasm\n"
"\t\theader @wasm Content-Type \"application/wasm\"\n"
"\t\tfile_server\n"
"\t}\n\n"
)
open(f, 'w').write(s[:line_start] + block + s[line_start:])
print('inserted /play block')
PY
[ $? -eq 0 ] || { echo "python insert failed; restoring"; cp "$BAK" "$CF"; exit 1; }

if caddy validate --config "$CF" --adapter caddyfile >/tmp/caddyval.txt 2>&1; then
  echo "caddy validate: OK"
  systemctl reload caddy && echo "caddy reloaded ✓"
else
  echo "caddy validate FAILED — restoring backup:"; tail -8 /tmp/caddyval.txt
  cp "$BAK" "$CF"; exit 1
fi
