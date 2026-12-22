// Battleship — rules module for the games framework.
//
// Two phases: SETUP (both players arrange their fleets simultaneously, then
// "ready up") then PLAY (alternate firing). State is server-authoritative and
// holds both full boards; view() redacts the opponent's un-hit ships. canAct()
// lets the framework allow off-turn actions during setup (placing is simultaneous).
const SIZE = 10;
const FLEET = [
  { name: 'Carrier', size: 5 }, { name: 'Battleship', size: 4 },
  { name: 'Cruiser', size: 3 }, { name: 'Submarine', size: 3 }, { name: 'Destroyer', size: 2 },
];
const rnd = (n) => Math.floor(Math.random() * n);
const neighbors = (i) => {
  const r = Math.floor(i / SIZE), c = i % SIZE; const out = [];
  if (r > 0) out.push(i - SIZE); if (r < SIZE - 1) out.push(i + SIZE);
  if (c > 0) out.push(i - 1); if (c < SIZE - 1) out.push(i + 1);
  return out;
};
const otherId = (state, id) => state.order.find((k) => k !== id);
const shipSunk = (ship, incoming) => ship.cells.every((c) => incoming[c]);

function placeRandom() {
  const occupied = new Set(); const ships = [];
  for (const s of FLEET) {
    let placed = false, guard = 0;
    while (!placed && guard++ < 800) {
      const horiz = Math.random() < 0.5;
      const r0 = rnd(SIZE), c0 = rnd(SIZE), cells = []; let ok = true;
      for (let k = 0; k < s.size; k++) {
        const r = horiz ? r0 : r0 + k, c = horiz ? c0 + k : c0;
        if (r >= SIZE || c >= SIZE) { ok = false; break; }
        const idx = r * SIZE + c;
        if (occupied.has(idx)) { ok = false; break; }
        cells.push(idx);
      }
      if (ok) { cells.forEach((i) => occupied.add(i)); ships.push({ name: s.name, size: s.size, cells }); placed = true; }
    }
  }
  return ships;
}

// Validate a player-submitted layout: right fleet, in-line, in-bounds, no overlap.
function validateLayout(ships) {
  if (!Array.isArray(ships) || !ships.length) throw new Error('Bad layout');
  const all = [];
  const norm = ships.map((s) => {
    const cells = (s.cells || []).map(Number);
    if (!cells.length) throw new Error('Empty ship');
    if (cells.some((c) => c < 0 || c >= SIZE * SIZE)) throw new Error('Ship off the board');
    const sorted = [...cells].sort((a, b) => a - b);
    const sameRow = sorted.every((c) => Math.floor(c / SIZE) === Math.floor(sorted[0] / SIZE));
    const sameCol = sorted.every((c) => c % SIZE === sorted[0] % SIZE);
    const horiz = sameRow && sorted.every((c, i) => i === 0 || c === sorted[i - 1] + 1);
    const vert = sameCol && sorted.every((c, i) => i === 0 || c === sorted[i - 1] + SIZE);
    if (!horiz && !vert) throw new Error('Ships must be straight lines');
    all.push(...cells);
    return { size: cells.length, cells };
  });
  if (new Set(all).size !== all.length) throw new Error('Ships overlap');
  const want = FLEET.map((f) => f.size).sort((a, b) => a - b).join(',');
  const got = norm.map((s) => s.size).sort((a, b) => a - b).join(',');
  if (want !== got) throw new Error('Wrong fleet (need 5,4,3,3,2)');
  const names = [...FLEET].sort((a, b) => a.size - b.size);
  return [...norm].sort((a, b) => a.size - b.size).map((s, i) => ({ name: names[i].name, size: s.size, cells: s.cells }));
}

function init(playerA, playerB) {
  return {
    state: {
      size: SIZE, phase: 'setup', order: [playerA, playerB],
      boards: { [playerA]: { ships: placeRandom(), incoming: {} }, [playerB]: { ships: placeRandom(), incoming: {} } },
      ready: { [playerA]: false, [playerB]: false },
    },
    turnId: playerA,
  };
}

// During setup either player may place/ready/shuffle any time; in play, only on turn.
function canAct(state, playerId, action, turnId) {
  if (state.phase === 'setup') return ['place', 'ready', 'shuffle'].includes(action?.type);
  if (state.phase === 'play') return action?.type === 'fire' && turnId === playerId;
  return false;
}

function move(state, playerId, action) {
  if (state.phase === 'setup') {
    if (action.type === 'shuffle') { state.boards[playerId].ships = placeRandom(); state.ready[playerId] = false; }
    else if (action.type === 'place') { state.boards[playerId].ships = validateLayout(action.ships); state.ready[playerId] = false; }
    else if (action.type === 'ready') {
      if (action.ships) state.boards[playerId].ships = validateLayout(action.ships);
      state.ready[playerId] = true;
      if (state.order.every((p) => state.ready[p])) state.phase = 'play';
    } else throw new Error('Invalid setup action');
    return { state, turnId: state.order[0], status: 'active', winnerId: null };
  }

  if (action.type !== 'fire') throw new Error('Unknown action');
  const oppId = otherId(state, playerId);
  const cell = Number(action.cell);
  if (!(cell >= 0 && cell < SIZE * SIZE)) throw new Error('Off the board');
  const opp = state.boards[oppId];
  if (opp.incoming[cell]) throw new Error('Already fired there');
  opp.incoming[cell] = true;
  const won = opp.ships.every((s) => shipSunk(s, opp.incoming));
  if (won) state.phase = 'over';
  return { state, turnId: won ? playerId : oppId, status: won ? 'over' : 'active', winnerId: won ? playerId : null };
}

function view(state, viewerId) {
  const oppId = otherId(state, viewerId);
  const me = state.boards[viewerId], opp = state.boards[oppId];
  const myShipAt = {}; me.ships.forEach((s) => s.cells.forEach((c) => { myShipAt[c] = true; }));
  const oppShipBy = {}; opp.ships.forEach((s) => s.cells.forEach((c) => { oppShipBy[c] = s; }));
  const incoming = {}; Object.keys(me.incoming).forEach((c) => { incoming[c] = myShipAt[c] ? 'hit' : 'miss'; });
  const shots = {}; Object.keys(opp.incoming).forEach((c) => { shots[c] = oppShipBy[c] ? 'hit' : 'miss'; });
  opp.ships.forEach((s) => { if (shipSunk(s, opp.incoming)) s.cells.forEach((c) => { shots[c] = 'sunk'; }); });
  return {
    size: SIZE, phase: state.phase,
    iAmReady: !!state.ready[viewerId], oppReady: !!state.ready[oppId],
    myShips: me.ships.map((s) => ({ name: s.name, size: s.size, cells: s.cells })),
    incoming, shots,
    myFleet: me.ships.map((s) => ({ name: s.name, size: s.size, sunk: shipSunk(s, me.incoming) })),
    oppFleet: opp.ships.map((s) => ({ name: s.name, size: s.size, sunk: shipSunk(s, opp.incoming) })),
  };
}

// Adam: ready up during setup (keeps his random fleet), hunt/target in play.
function aiMove(state, aiId) {
  if (state.phase === 'setup') return state.ready[aiId] ? null : { type: 'ready' };
  if (state.phase !== 'play') return null;
  const oppId = otherId(state, aiId);
  const opp = state.boards[oppId];
  const fired = new Set(Object.keys(opp.incoming).map(Number));
  const occupied = new Set(); opp.ships.forEach((s) => s.cells.forEach((c) => occupied.add(c)));
  const liveHits = [...fired].filter((c) => occupied.has(c) && !shipSunk(opp.ships.find((s) => s.cells.includes(c)), opp.incoming));
  const targets = [];
  for (const h of liveHits) for (const n of neighbors(h)) if (!fired.has(n)) targets.push(n);
  let cell;
  if (targets.length) cell = targets[rnd(targets.length)];
  else {
    let hunt = [];
    for (let i = 0; i < SIZE * SIZE; i++) if (!fired.has(i) && (Math.floor(i / SIZE) + (i % SIZE)) % 2 === 0) hunt.push(i);
    if (!hunt.length) for (let i = 0; i < SIZE * SIZE; i++) if (!fired.has(i)) hunt.push(i);
    cell = hunt[rnd(hunt.length)];
  }
  return { type: 'fire', cell };
}

module.exports = { type: 'battleship', init, move, view, aiMove, canAct, SIZE, FLEET };
