// Tiny static server for the /play proof. The ONE thing that matters here
// (and that Obi's real /play route must replicate): it sends the
// cross-origin-isolation headers the pthreads WASM engine requires, so
// `crossOriginIsolated === true` and SharedArrayBuffer is available.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'play');
const PORT = process.env.PORT || 8123;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.pk3': 'application/octet-stream',
  '.wad': 'application/octet-stream',
  '.sf2': 'application/octet-stream',
  '.wopl': 'application/octet-stream',
  '.wopn': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
};

function isolate(res) {
  // The cross-origin-isolation trio. Without these, no SharedArrayBuffer.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(ROOT, urlPath));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { isolate(res); res.writeHead(404); return res.end('not found: ' + urlPath); }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;
    isolate(res);
    res.setHeader('Content-Type', type);
    res.setHeader('Accept-Ranges', 'bytes');

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (start > end || end >= stat.size) end = stat.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': stat.size });
      fs.createReadStream(filePath).pipe(res);
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[/play proof] serving ${ROOT}`);
  console.log(`[/play proof] http://localhost:${PORT}/  (COOP+COEP isolation ON)`);
});
