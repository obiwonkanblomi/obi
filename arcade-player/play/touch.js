// Mobile touch controls for /play. Shown only on touch devices. Synthesizes
// the input the engine reads: KeyboardEvents for movement + actions, mouse for
// fire/look, and — crucially — a POSITIONED mouse click on a quick tap so the
// game's (mouse-driven) menus are usable. A drag on the play area looks; a tap
// clicks. Bindings match the universal cfg.
(function () {
  // A phone/tablet has a COARSE primary pointer AND no hover. A desktop — even
  // a touch-capable one (touchscreen laptop/monitor, which report maxTouchPoints
  // > 0) — has a fine pointer + hover, so it's excluded and keeps mouse control.
  const mm = window.matchMedia;
  const isTouch = !!mm && mm('(pointer: coarse)').matches && mm('(hover: none)').matches;
  if (!isTouch) return;

  const canvas = () => document.getElementById('canvas');

  // Kill page-level gestures that reload/scroll/zoom the page.
  document.documentElement.style.overscrollBehavior = 'none';
  document.body.style.overscrollBehavior = 'none';
  document.body.style.touchAction = 'none';
  { const cv = canvas(); if (cv) cv.style.touchAction = 'none'; }
  document.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });

  const K = {
    w: ['w', 'KeyW', 87], a: ['a', 'KeyA', 65], s: ['s', 'KeyS', 83], d: ['d', 'KeyD', 68],
    space: [' ', 'Space', 32], e: ['e', 'KeyE', 69], r: ['r', 'KeyR', 82],
    f: ['f', 'KeyF', 70], z: ['z', 'KeyZ', 90], q: ['q', 'KeyQ', 81], v: ['v', 'KeyV', 86],
    shift: ['Shift', 'ShiftLeft', 16], esc: ['Escape', 'Escape', 27],
    up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40], enter: ['Enter', 'Enter', 13],
    lb: ['[', 'BracketLeft', 219], rb: [']', 'BracketRight', 221],
  };
  function key(type, name) {
    const k = K[name]; if (!k) return;
    const init = { key: k[0], code: k[1], keyCode: k[2], which: k[2], bubbles: true, cancelable: true };
    canvas().dispatchEvent(new KeyboardEvent(type, init));
    window.dispatchEvent(new KeyboardEvent(type, init));
  }
  const down = {};
  function hold(name, on) { if (!!down[name] === !!on) return; down[name] = on; key(on ? 'keydown' : 'keyup', name); }
  function tap(name) { key('keydown', name); setTimeout(() => key('keyup', name), 70); }
  function mouseAt(type, x, y, button, buttons) {
    canvas().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: button || 0, buttons: buttons || 0 }));
  }
  function clickAt(x, y) { mouseAt('mousemove', x, y, 0, 0); mouseAt('mousedown', x, y, 0, 1); setTimeout(() => mouseAt('mouseup', x, y, 0, 0), 30); }
  function fire(on) { canvas().dispatchEvent(new MouseEvent(on ? 'mousedown' : 'mouseup', { bubbles: true, cancelable: true, button: 0, buttons: on ? 1 : 0 })); }
  function look(dx, dy) { canvas().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, movementX: dx, movementY: dy, buttons: 0 })); }

  const css = document.createElement('style');
  css.textContent = `
  #tc { position:fixed; inset:0; z-index:50; font:600 12px/1 ui-monospace,monospace; color:#cde;
        user-select:none; -webkit-user-select:none; -webkit-touch-callout:none; }
  #tc .z { position:absolute; pointer-events:auto; touch-action:none; }
  #tc-look { inset:0; z-index:1; }                        /* look/tap zone — full screen, behind controls */
  #tc-stick { z-index:2; left:4%; bottom:6%; width:32vmin; height:32vmin; border-radius:50%;
        background:rgba(120,160,200,.10); border:2px solid rgba(150,190,230,.35); }
  #tc-knob { position:absolute; left:50%; top:50%; width:13vmin; height:13vmin; margin:-6.5vmin 0 0 -6.5vmin;
        border-radius:50%; background:rgba(150,200,240,.35); border:2px solid rgba(180,220,255,.6); }
  #tc .btn { z-index:3; display:flex; align-items:center; justify-content:center; border-radius:50%;
        background:rgba(20,30,45,.5); border:2px solid rgba(150,190,230,.45); color:#dff; }
  #tc .btn:active, #tc .btn.on { background:rgba(90,150,210,.7); }
  #tc-fire { right:5%; bottom:20%; width:19vmin; height:19vmin; font-size:13px; }
  #tc-jump { right:26%; bottom:8%; width:12vmin; height:12vmin; }
  #tc-use  { right:5%; bottom:5%; width:12vmin; height:12vmin; }
  #tc-reload { right:18%; bottom:33%; width:11vmin; height:11vmin; }
  #tc-sprint { left:39%; bottom:8%; width:11vmin; height:11vmin; }
  #tc-menu { left:2%; top:4%; width:10vmin; height:10vmin; font-size:10px; }
  #tc-row { z-index:3; position:absolute; right:2%; top:6%; display:flex; gap:2vmin; }
  #tc-row .btn { position:relative; width:11vmin; height:11vmin; font-size:10px; }
  #tc-wp { z-index:3; position:absolute; left:2%; bottom:42%; display:flex; flex-direction:column; gap:2vmin; }
  #tc-wp .btn { position:relative; width:11vmin; height:11vmin; font-size:10px; }
  `;
  document.head.appendChild(css);

  const root = document.createElement('div'); root.id = 'tc';
  root.innerHTML = `
    <div id="tc-look" class="z"></div>
    <div id="tc-stick" class="z"><div id="tc-knob"></div></div>
    <div id="tc-fire" class="z btn">FIRE</div>
    <div id="tc-jump" class="z btn">JUMP</div>
    <div id="tc-use" class="z btn">USE</div>
    <div id="tc-reload" class="z btn">RELOAD</div>
    <div id="tc-sprint" class="z btn">SPRINT</div>
    <div id="tc-menu" class="z btn">MENU</div>
    <div id="tc-row">
      <div class="btn" data-tap="f">LIGHT</div>
      <div class="btn" data-tap="z">FLARE</div>
      <div class="btn" data-tap="q">TRACK</div>
      <div class="btn" data-hold="v">SIGHT</div>
    </div>
    <div id="tc-wp">
      <div class="btn" data-tap="rb">WEP ▸</div>
      <div class="btn" data-tap="lb">◂ WEP</div>
    </div>`;
  document.body.appendChild(root);
  const $ = (id) => document.getElementById(id);

  // --- look / tap zone: drag = look, quick tap = positioned click (menus) ---
  (function () {
    const zone = $('tc-look');
    let id = null, sx = 0, sy = 0, lx = 0, ly = 0, t0 = 0, moved = false;
    const SENS = 1.5, TAP_MOVE = 12, TAP_MS = 300;
    zone.addEventListener('touchstart', (e) => {
      e.preventDefault(); const t = e.changedTouches[0];
      id = t.identifier; sx = lx = t.clientX; sy = ly = t.clientY; t0 = e.timeStamp; moved = false;
    }, { passive: false });
    zone.addEventListener('touchmove', (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) if (t.identifier === id) {
        if (Math.abs(t.clientX - sx) > TAP_MOVE || Math.abs(t.clientY - sy) > TAP_MOVE) moved = true;
        if (moved) { look((t.clientX - lx) * SENS, (t.clientY - ly) * SENS); }
        lx = t.clientX; ly = t.clientY;
      }
    }, { passive: false });
    function end(e) {
      for (const t of e.changedTouches) if (t.identifier === id) {
        if (!moved && (e.timeStamp - t0) < TAP_MS) clickAt(t.clientX, t.clientY);   // menu select
        id = null;
      }
    }
    zone.addEventListener('touchend', end); zone.addEventListener('touchcancel', end);
  })();

  // --- movement joystick → WASD ---
  (function () {
    const base = $('tc-stick'), knob = $('tc-knob');
    let id = null, cx = 0, cy = 0, R = 1;
    function set(nx, ny) {
      hold('w', ny < -0.35); hold('s', ny > 0.35); hold('a', nx < -0.35); hold('d', nx > 0.35);
      knob.style.transform = `translate(${nx * 40}%, ${ny * 40}%)`;
    }
    base.addEventListener('touchstart', (e) => {
      e.preventDefault(); const t = e.changedTouches[0]; id = t.identifier;
      const r = base.getBoundingClientRect(); cx = r.left + r.width / 2; cy = r.top + r.height / 2; R = r.width / 2;
    }, { passive: false });
    base.addEventListener('touchmove', (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) if (t.identifier === id) {
        let nx = (t.clientX - cx) / R, ny = (t.clientY - cy) / R;
        const m = Math.hypot(nx, ny); if (m > 1) { nx /= m; ny /= m; } set(nx, ny);
      }
    }, { passive: false });
    function end(e) { for (const t of e.changedTouches) if (t.identifier === id) { id = null; set(0, 0); } }
    base.addEventListener('touchend', end); base.addEventListener('touchcancel', end);
  })();

  // --- hold + tap buttons ---
  function holdBtn(el, on, off) {
    el.addEventListener('touchstart', (e) => { e.preventDefault(); el.classList.add('on'); on(); }, { passive: false });
    const up = (e) => { e.preventDefault(); el.classList.remove('on'); off(); };
    el.addEventListener('touchend', up); el.addEventListener('touchcancel', up);
  }
  holdBtn($('tc-fire'), () => fire(true), () => fire(false));
  holdBtn($('tc-jump'), () => hold('space', true), () => hold('space', false));
  holdBtn($('tc-use'), () => hold('e', true), () => hold('e', false));
  holdBtn($('tc-reload'), () => hold('r', true), () => hold('r', false));
  (function () { const el = $('tc-sprint'); let on = false; el.addEventListener('touchstart', (e) => { e.preventDefault(); on = !on; el.classList.toggle('on', on); hold('shift', on); }, { passive: false }); })();
  holdBtn($('tc-menu'), () => {}, () => tap('esc'));
  root.querySelectorAll('[data-tap]').forEach((el) => el.addEventListener('touchstart', (e) => { e.preventDefault(); el.classList.add('on'); tap(el.dataset.tap); setTimeout(() => el.classList.remove('on'), 120); }, { passive: false }));
  root.querySelectorAll('[data-hold]').forEach((el) => holdBtn(el, () => hold(el.dataset.hold, true), () => hold(el.dataset.hold, false)));

  console.log('[touch] mobile controls active');
})();
