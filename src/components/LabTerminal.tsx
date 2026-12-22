// LabTerminal — the Lab IS pi now (2026-09-13): an xterm.js view of a real pi
// process in a pty on the Mac mini, streamed over wss://api…/api/lab/term
// (VPS proxy → reverse tunnel → relay → node-pty, backend/adam/term.js).
// Nothing is simulated: same TUI, same /model /pull /rigging verbs, same tools.
//
// DOM-island rules (the LivePlayer lesson, LivePlayer.tsx): the wrapper View is
// STABLE (never an inline component or the div remounts and orphans xterm), the
// xterm/ws/timer instances live in refs only (React Compiler is on), and
// everything tears down in the effect cleanup. CSS: SDK 55 Metro loads .css on
// web and ignores it on native.
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { API_URL } from '@/config';
import { useAuthStore } from '@/stores/auth';

type Status = 'connecting' | 'connected' | 'connected-direct' | 'connected-proxy' | 'reconnecting' | 'superseded' | 'ended';

const BG = '#0A0A0A', BORDER = '#2A2A2A', MUTED = '#888888', ACCENT = '#4ADE80';
const KEY_BG = '#141414';

// Control frames are JSON text; terminal bytes are binary (see term.js).
//
// Two routes to the same pty, tried in order:
//   1. DIRECT — cloudflared terminating on the mini itself. Browser → CF edge
//      (~2ms from home) → mini. Keystroke echo ~tens of ms. The hostname comes
//      from GET /api/lab/term-host (named tunnel term.obi.lat, or the current
//      quick-tunnel hostname — quick tunnels rotate names on restart).
//   2. PROXY — wss via api.obi.lat → VPS → reverse tunnel → mini. Works from
//      anywhere but pays the WAN round trip twice (~390ms echo — the VPS is
//      181ms away and the traffic goes home→VPS→home).
// The relay verifies the admin JWT itself, so both routes are equally gated.
// If DIRECT fails once, this page load rides the proxy from then on.
const PROXY_WS = `${API_URL.replace(/^http/, 'ws')}/api/lab/term`;
let directDown = false;         // module-level: give the fast path one shot per page load
let hostCache: string | null = null;

// Typed at pi's prompt to open the session picker — intercepted in the browser
// so pi never receives it (see the onData handler). Change here + the hint text.
const SESSIONS_CMD = '/sessions';

export default function LabTerminal({ session = 'main', onStatus, onSessionsCommand }: { session?: string; onStatus?: (s: Status) => void; onSessionsCommand?: () => void }) {
  const { token } = useAuthStore();
  const hostRef = useRef<any>(null);          // the raw <div> xterm attaches to
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  const cmdBufRef = useRef('');               // mirror of the current input line, for command detection
  const cmdCbRef = useRef(onSessionsCommand);
  cmdCbRef.current = onSessionsCommand;        // keep latest without re-running the terminal effect
  const wsRef = useRef<WebSocket | null>(null);
  const timersRef = useRef<{ ping?: any; reconnect?: any; fit?: any }>({});
  const backoffRef = useRef(1000);
  const stoppedRef = useRef(false);           // superseded/ended — no auto-reconnect
  const ctrlRef = useRef(false);              // sticky Ctrl (ExtraKeys)
  const [status, setStatus] = useState<Status>('connecting');
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [epoch, setEpoch] = useState(0);      // bump = full teardown + fresh terminal/socket ("Take over here")
  const [kbInset, setKbInset] = useState(0);  // px the on-screen keyboard covers at the page bottom
  const touch = Platform.OS === 'web' && typeof window !== 'undefined' && 'ontouchstart' in window;

  const report = (s: Status) => { setStatus(s); onStatus?.(s); };

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !hostRef.current || !token) return;
    stoppedRef.current = false;
    const { Terminal } = require('@xterm/xterm');
    const { FitAddon } = require('@xterm/addon-fit');
    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: touch ? 12 : 13,
      // ui-monospace = SF Mono on Apple. letterSpacing/lineHeight pinned: the
      // DOM renderer's per-cell spans read the metrics oddly on some fonts —
      // and the WebGL atlas below is what actually makes glyphs sit right.
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
      letterSpacing: 0,
      lineHeight: 1,
      theme: { background: BG, foreground: '#E6E6E6', cursor: ACCENT, selectionBackground: 'rgba(74,222,128,0.3)' },
      allowTransparency: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    // WebGL renderer: the default DOM renderer is the source of both the weird
    // glyph spacing (per-glyph spans) and slow redraws (pi repaints whole lines
    // per keystroke). Falls back to DOM silently where WebGL is unavailable.
    try {
      const { WebglAddon } = require('@xterm/addon-webgl');
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => { try { webgl.dispose(); } catch { /* back to DOM renderer */ } });
      term.loadAddon(webgl);
    } catch { /* DOM renderer fallback */ }
    termRef.current = term; fitRef.current = fit;
    try { fit.fit(); } catch { /* zero-size during first layout */ }
    // If a late-loading font changes cell metrics, remeasure once fonts settle.
    (document as any).fonts?.ready?.then(() => { try { fit.fit(); send({ t: 'r', c: term.cols, r: term.rows }); } catch { /* */ } });

    const send = (o: object) => { const w = wsRef.current; if (w && w.readyState === 1) w.send(JSON.stringify(o)); };

    const openSocket = (url: string, ticket: string, onFail: (() => void) | null) => {
      const ws = new WebSocket(`${url}?` + new URLSearchParams({ t: ticket, s: session, cols: String(term.cols || 80), rows: String(term.rows || 24) }));
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      let opened = false;
      // Fast-path probe: if DIRECT hasn't opened in 1.5s, abandon it for good
      // (this page load) and ride the proxy. When provisioned it opens in ~50ms.
      const failTimer = onFail ? setTimeout(() => { if (!opened) { ws.onclose = null; try { ws.close(); } catch { /* */ } onFail(); } }, 1500) : null;
      ws.onopen = () => {
        opened = true;
        if (failTimer) clearTimeout(failTimer);
        backoffRef.current = 1000;
        report('connected');
        clearInterval(timersRef.current.ping);
        timersRef.current.ping = setInterval(() => send({ t: 'p' }), 25000);   // Cloudflare idles out quiet sockets
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          let m: any; try { m = JSON.parse(ev.data); } catch { return; }
          if (m.t === 'hello') {
            term.reset();                             // ring-buffer replay follows — don't duplicate scrollback
            if (m.via) report(m.via === 'direct' ? 'connected-direct' : 'connected-proxy');   // which route the mini saw
          }
          else if (m.t === 'exit') { term.write(`\r\n\x1b[33m[pi exited (${m.code}) — reconnect to resume this session]\x1b[0m\r\n`); }
        } else {
          term.write(new Uint8Array(ev.data));
        }
      };
      ws.onclose = (ev) => {
        if (failTimer) clearTimeout(failTimer);
        if (!opened && onFail) { onFail(); return; }   // never connected → try the other route now
        clearInterval(timersRef.current.ping);
        if (stoppedRef.current) return;
        if (ev.code === 4000) { stoppedRef.current = true; report('superseded'); return; }   // opened on another device
        if (ev.code === 4001 || ev.code === 4002 || ev.code === 4003) {
          stoppedRef.current = true; report('ended');
          term.write(`\r\n\x1b[31m[terminal unavailable: ${ev.reason || ev.code}]\x1b[0m\r\n`);
          return;
        }
        report('reconnecting');
        timersRef.current.reconnect = setTimeout(connect, backoffRef.current);
        backoffRef.current = Math.min(backoffRef.current * 2, 10000);
      };
      ws.onerror = () => { try { ws.close(); } catch { /* */ } };
    };

    const connect = async () => {
      if (stoppedRef.current) return;
      report(backoffRef.current > 1000 ? 'reconnecting' : 'connecting');
      // Every connect mints a fresh 120s scope-limited ticket — the session
      // token itself never rides in a ws URL (URLs traverse CF and can be
      // logged). The same response carries the fast-path hostname.
      let ticket = '';
      try {
        const r = await fetch(`${API_URL}/api/lab/term-access`, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000) });
        const j = await r.json();
        ticket = j?.ticket || '';
        if (!directDown) hostCache = j?.host || null;
      } catch { /* API unreachable — fall through to retry */ }
      if (stoppedRef.current) return;
      if (!ticket) {
        report('reconnecting');
        timersRef.current.reconnect = setTimeout(connect, backoffRef.current);
        backoffRef.current = Math.min(backoffRef.current * 2, 10000);
        return;
      }
      if (!directDown && hostCache) {
        openSocket(`wss://${hostCache}/term`, ticket, () => { directDown = true; hostCache = null; openSocket(PROXY_WS, ticket, null); });
      } else {
        openSocket(PROXY_WS, ticket, null);
      }
    };

    const dataSub = term.onData((d: string) => {
      if (ctrlRef.current && d.length === 1) {      // sticky Ctrl from the ExtraKeys bar
        ctrlRef.current = false; setCtrlArmed(false);
        cmdBufRef.current = '';
        const code = d.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) { send({ t: 'i', d: String.fromCharCode(code & 31) }); return; }
      }
      // Client-side command interception: mirror the typed line so `/sessions` +
      // Enter opens the picker instead of going to pi. Only tracks the simple
      // type-at-prompt case; any escape/paste/edit resets it (worst case the
      // command isn't caught and pi harmlessly reports it unknown).
      if (d === '\r' || d === '\n') {
        if (cmdBufRef.current.trim() === SESSIONS_CMD) {
          const n = cmdBufRef.current.length;
          if (n) send({ t: 'i', d: '\x7f'.repeat(n) });   // erase the echoed command from pi's line; swallow Enter
          cmdBufRef.current = '';
          cmdCbRef.current?.();
          return;
        }
        cmdBufRef.current = '';
      } else if (d === '\x7f' || d === '\b') {
        cmdBufRef.current = cmdBufRef.current.slice(0, -1);
      } else if (d === '\x03' || d === '\x15' || d === '\x1b') {   // Ctrl-C / Ctrl-U / Esc → line reset
        cmdBufRef.current = '';
      } else if (d.length === 1 && d >= ' ') {
        cmdBufRef.current = (cmdBufRef.current + d).slice(-64);
      } else {
        cmdBufRef.current = '';                         // arrows, pastes, multibyte — stop matching
      }
      send({ t: 'i', d });
    });

    const refit = () => {
      clearTimeout(timersRef.current.fit);
      timersRef.current.fit = setTimeout(() => {
        try { fit.fit(); send({ t: 'r', c: term.cols, r: term.rows }); } catch { /* */ }
      }, 150);
    };
    window.addEventListener('resize', refit);
    window.visualViewport?.addEventListener('resize', refit);   // iOS keyboard show/hide

    connect();

    return () => {
      stoppedRef.current = true;
      dataSub.dispose();
      window.removeEventListener('resize', refit);
      window.visualViewport?.removeEventListener('resize', refit);
      clearInterval(timersRef.current.ping);
      clearTimeout(timersRef.current.reconnect);
      clearTimeout(timersRef.current.fit);
      try { wsRef.current?.close(); } catch { /* */ }
      wsRef.current = null;
      try { term.dispose(); } catch { /* */ }
      termRef.current = null; fitRef.current = null;
    };
    // session/token identity change = a genuinely different terminal → full remount is correct.
  }, [token, session, epoch]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Track how much of the page bottom the on-screen keyboard covers. We reserve
  // exactly that much as padding on THIS component (dark, behind the keyboard) —
  // never by resizing the page (that left a white/dark strip). So the terminal
  // and its key bar rise to sit right above the keyboard, flush, no gap.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    const update = () => setKbInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => { vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update); };
  }, []);

  // Refit the terminal whenever the keyboard opens/closes (its area changed).
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
        const term = termRef.current;
        if (term && wsRef.current?.readyState === 1) wsRef.current.send(JSON.stringify({ t: 'r', c: term.cols, r: term.rows }));
      } catch { /* not ready */ }
    }, 120);
    return () => clearTimeout(t);
  }, [kbInset]);

  if (Platform.OS !== 'web' || typeof window === 'undefined') {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: BG }}>
        <Text style={{ color: MUTED }}>The Lab terminal is web-only — open obi.lat/lab</Text>
      </View>
    );
  }

  const keyInput = (d: string) => { const w = wsRef.current; if (w && w.readyState === 1) w.send(JSON.stringify({ t: 'i', d })); termRef.current?.focus(); };
  const EXTRA_KEYS: [string, () => void][] = [
    ['esc', () => keyInput('\x1b')],
    ['tab', () => keyInput('\t')],
    ['ctrl', () => { ctrlRef.current = !ctrlRef.current; setCtrlArmed(ctrlRef.current); termRef.current?.focus(); }],
    ['↑', () => keyInput('\x1b[A')],
    ['↓', () => keyInput('\x1b[B')],
    ['←', () => keyInput('\x1b[D')],
    ['→', () => keyInput('\x1b[C')],
    ['/', () => keyInput('/')],
    ['paste', async () => { try { keyInput(await navigator.clipboard.readText()); } catch { /* denied */ } }],
  ];

  return (
    // paddingBottom = keyboard height: pushes the terminal + key bar up above the
    // keyboard. The reserved space is this View's own dark background, sitting
    // behind the keyboard — so no white/dark strip is ever exposed.
    <View style={{ flex: 1, backgroundColor: BG, paddingBottom: kbInset }}>
      {/* Stable wrapper + raw div: xterm owns this node (LivePlayer pattern). */}
      <View style={{ flex: 1 }}>
        <div ref={hostRef} style={{ position: 'absolute', inset: 0, paddingLeft: 6 }} />
      </View>
      {status === 'superseded' && (
        <View style={{ position: 'absolute', inset: 0 as any, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.75)' }}>
          <Text style={{ color: '#E6E6E6', marginBottom: 12 }}>Terminal opened on another device.</Text>
          <Text
            onPress={() => setEpoch((e) => e + 1)}
            style={{ color: ACCENT, borderWidth: 1, borderColor: ACCENT, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6, overflow: 'hidden' }}
          >
            Take over here
          </Text>
        </View>
      )}
      {touch && (
        // paddingBottom via safe-area env: respects the home indicator when the
        // keyboard is closed, and collapses to 0 while it's open (inset → 0), so
        // the keys sit flush above the keyboard with no gap.
        <View style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: BORDER, backgroundColor: KEY_BG, paddingBottom: 'env(safe-area-inset-bottom, 0px)' as any }}>
          {EXTRA_KEYS.map(([label, fn]) => (
            <button
              key={label}
              onPointerDown={(e: any) => { e.preventDefault(); fn(); }}   // preventDefault keeps the iOS keyboard up
              style={{
                flex: 1, background: label === 'ctrl' && ctrlArmed ? 'rgba(74,222,128,0.2)' : 'transparent',
                color: label === 'ctrl' && ctrlArmed ? ACCENT : '#BBBBBB', border: 'none', borderRight: `1px solid ${BORDER}`,
                padding: '10px 0', fontFamily: 'monospace', fontSize: 13,
              } as any}
            >
              {label}
            </button>
          ))}
        </View>
      )}
    </View>
  );
}
