// Transient debug log sink for the /play proof. Receives the browser's
// mirrored GZDoom console via POST /play-log and overwrites a file we read
// over SSH. Localhost-only; fronted by a scoped Caddy handle. Debug-only —
// stop with `systemctl stop obi-playlog`.
const http = require('http');
const fs = require('fs');
const LOG = '/opt/obi/play-engine.log';
http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 8e6) req.destroy(); });
    req.on('end', () => {
      try {
        // If the log suddenly gets much shorter, the tab restarted (likely a
        // crash/OOM reload) — preserve the prior session so we can read the crash.
        const prev = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
        if (prev && b.length < prev.length * 0.6) fs.writeFileSync(LOG + '.prev', prev);
        fs.writeFileSync(LOG, b);
      } catch (_) {}
      res.writeHead(204); res.end();
    });
  } else {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(fs.existsSync(LOG) ? fs.readFileSync(LOG) : '(no log yet)');
  }
}).listen(9998, '127.0.0.1', () => console.log('play-capture on 127.0.0.1:9998'));
