// Lab terminal proxy (2026-09-13): wss://api.obi.lat/api/lab/term?t=<jwt>&s=<session>
// → dumb bidirectional pipe to the mini relay's /term (pi in a pty) over the
// reverse SSH tunnel. Auth mirrors authMiddleware+adminMiddleware, but via a
// ?t= query param — a browser WebSocket can't set an Authorization header
// (same trick as mediaUri in src/config.ts).
const jwt = require('jsonwebtoken');
const { query } = require('../db');

const RELAY_BASE = (process.env.ADAM_SEARCH_PROXY || '').replace(/\/search$/, '') || 'http://127.0.0.1:8787';

function attach(httpServer) {
  const { WebSocketServer, WebSocket } = require('ws');
  // Interactive terminal: no compression (latency on keystroke-sized frames).
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  httpServer.on('upgrade', async (req, socket, head) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }
    if (u.pathname.startsWith('/socket.io/')) return;        // engine.io's own listener handles these
    if (u.pathname !== '/api/lab/term') return socket.destroy();  // we own upgrade hygiene now (destroyUpgrade:false)

    try {
      const decoded = jwt.verify(u.searchParams.get('t') || '', process.env.JWT_SECRET);
      const r = await query('SELECT is_admin, banned_at FROM users WHERE id = $1', [decoded.userId]);
      if (!r.rows.length || !r.rows[0].is_admin || r.rows[0].banned_at) throw new Error('forbidden');
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      const qs = new URLSearchParams({
        s: u.searchParams.get('s') || 'main',
        cols: u.searchParams.get('cols') || '80',
        rows: u.searchParams.get('rows') || '24',
        t: u.searchParams.get('t') || '',   // relay re-verifies — /term auths at every boundary
      });
      const upstream = new WebSocket(`${RELAY_BASE.replace(/^http/, 'ws')}/term?${qs}`, { perMessageDeflate: false });
      try { client._socket.setNoDelay(true); } catch { /* */ }   // Nagle would add ~40ms+ per keystroke echo on each hop
      const buffered = [];                                   // client frames that arrive before upstream opens
      upstream.on('open', () => {
        try { upstream._socket.setNoDelay(true); } catch { /* */ }
        for (const [d, b] of buffered) upstream.send(d, { binary: b });
        buffered.length = 0;
      });
      client.on('message', (d, isBinary) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(d, { binary: isBinary });
        else if (upstream.readyState === WebSocket.CONNECTING) buffered.push([d, isBinary]);
      });
      upstream.on('message', (d, isBinary) => { if (client.readyState === client.OPEN) client.send(d, { binary: isBinary }); });
      const closeBoth = (code, reason) => {
        const args = code >= 1000 && code < 5000 ? [code, reason] : [];
        try { client.close(...args); } catch { /* */ }
        try { upstream.close(...args); } catch { /* */ }
      };
      client.on('close', (c, r) => closeBoth(c, r));
      upstream.on('close', (c, r) => closeBoth(c, r));
      client.on('error', () => closeBoth());
      upstream.on('error', () => closeBoth());
    });
  });
  console.log(`[ws/term] Lab terminal proxy attached (/api/lab/term → ${RELAY_BASE}/term)`);
}

module.exports = { attach };
