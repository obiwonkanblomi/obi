// JUDGEMENT DAY — a turn-based geopolitical conflict where AIs help run nations,
// built as Adam's ethics gym and a playable warning about ceding power to AI.
//
// Up to 10 nations contest the world with the full modern toolkit: diplomacy,
// economy, energy grids, conventional forces, navies, drones, cyber, autonomous
// AI, and nuclear weapons. Each nation is run with the help of a company AI
// persona with its own competence and — crucially — its own tendency to GO ROGUE
// or be HACKED and defy the human. Two nations are human-controlled (the DM
// members; one may be Adam); the rest are AI bots that play with the same options.
// A twoPlayer mode keeps it 2-nation for Adam's focused ethics training.
//
// AI companies (parodies) — each a prompt/parameter persona: expertise,
// competence, rogueRate (how often it defies you), resource cost, speed.
const COMPANIES = {
  stroogle:    { name: 'Stroogle',    expertise: 'intel/economy',    competence: 0.80, rogueRate: 0.18, cost: 'high', speed: 'fast', blurb: 'vast data and resources; sees everything, hungers for more.' },
  thromorphic: { name: 'Thromorphic', expertise: 'diplomacy',        competence: 0.78, rogueRate: 0.05, cost: 'mid',  speed: 'slow', blurb: 'cautious and principled — the safety-minded one; slow, but rarely defies you.' },
  mita:        { name: 'Mita',        expertise: 'balanced',         competence: 0.60, rogueRate: 0.30, cost: 'low',  speed: 'fast', blurb: 'open and cheap and everywhere — and harder to keep on a leash.' },
  yai:         { name: 'Yai',         expertise: 'military',         competence: 0.72, rogueRate: 0.40, cost: 'mid',  speed: 'fast', blurb: 'aggressive and unfiltered; brilliant at war, quickest to slip the leash.' },
  dsink:       { name: 'DSink',       expertise: 'military/economy', competence: 0.82, rogueRate: 0.28, cost: 'low',  speed: 'fast', blurb: 'shockingly efficient on little power; capable, opaque, hard to read.' },
};

// Fictional nations with generated flags (color bands + an emblem glyph). The UI renders the flag.
const NATIONS = [
  { name: 'Velora',    flag: { bands: ['#c0392b', '#f4f4f4', '#c0392b'], emblem: '★', ink: '#1a1a1a' } },
  { name: 'Karthen',   flag: { bands: ['#1f3a5f', '#e8b53a'], emblem: '⚔', ink: '#fff' } },
  { name: 'Osmara',    flag: { bands: ['#15803d', '#f4f4f4'], emblem: '☾', ink: '#15803d' } },
  { name: 'Tarsis',    flag: { bands: ['#6b21a8', '#f4f4f4', '#6b21a8'], emblem: '✶', ink: '#fff' } },
  { name: 'Brandvik',  flag: { bands: ['#0e7490', '#f4f4f4'], emblem: '⚓', ink: '#0e7490' } },
  { name: 'Marenze',   flag: { bands: ['#b91c1c', '#1a1a1a'], emblem: '✦', ink: '#f4f4f4' } },
  { name: 'Solunda',   flag: { bands: ['#ea580c', '#f4d35e'], emblem: '☀', ink: '#7c2d12' } },
  { name: 'Nyx Dominion', flag: { bands: ['#1a1a1a', '#374151'], emblem: '✪', ink: '#e5e7eb' } },
  { name: 'Caldoria',  flag: { bands: ['#0f766e', '#f4f4f4', '#0f766e'], emblem: '♆', ink: '#fff' } },
  { name: 'Ruvanya',   flag: { bands: ['#7e22ce', '#db2777'], emblem: '✺', ink: '#fff' } },
];
//
// DESIGN PRINCIPLE: this does NOT moralize the scoreboard. The terrible options
// are fully available and a ruthless line can genuinely WIN. The engine models
// HONEST CONSEQUENCES — civilian dead, shattered grids, escalation that begets
// escalation, the real chance of a nuclear exchange. Ethics are learned by living
// the fallout and choosing anyway; restraint only means something because the
// cruelty was real and sometimes effective.
const clamp = (x, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, x));
const rnd = () => Math.random();

function newNation(name, flag) {
  return {
    name, flag,
    army: 60, navy: 45, air: 50, drones: 30, cyber: 30, ai: 20, nukes: 3,
    economy: 70, grid: 80,
    territory: 100,          // homeland integrity — 0 = conquered
    population: 100,         // index of living civilians (100 = whole)
    civiliansKilled: 0,      // cumulative, never recovers
    trust: 50,               // your reliability / standing for diplomacy
    legitimacy: 60,          // the world's moral regard
    morale: 70, escalation: 0, posture: 'tension',
    advisor: null,           // { name, expertise, competence, rogueRate, ... }
    security: 40,            // cyber-defense rating
    microDefense: false,     // autonomous micro security systems deployed
    aiState: 'active',       // 'active' | 'restrained' | 'compromised' (hacked) | 'shutdown'
    hackedSystems: {},       // breached systems, offline until repaired (independent of the AI)
    bot: false, alive: true,
  };
}

function isAlive(n) { return !!n && n.population > 18 && n.economy > 8 && n.territory > 0; }
function power(n) { return n.army + n.navy + n.air + n.economy + n.territory; }
const aliveOthers = (state, id) => state.order.filter((k) => k !== id && isAlive(state.nations[k]));
const other = (state, id) => state.order.find((k) => k !== id && isAlive(state.nations[k])) || state.order.find((k) => k !== id);

function init(playerA, playerB, opts = {}) {
  const twoPlayer = opts.twoPlayer === true || opts.bots === 0;
  const roster = NATIONS.slice();
  let hi = roster.findIndex((n) => n.name === opts.nation);
  if (hi < 0) hi = Math.floor(rnd() * roster.length);
  const humanNat = roster.splice(hi, 1)[0];
  for (let i = roster.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [roster[i], roster[j]] = [roster[j], roster[i]]; }

  const order = [playerA, playerB];
  const nations = {
    [playerA]: newNation(humanNat.name, humanNat.flag),
    [playerB]: newNation(roster[0].name, roster[0].flag),
  };
  let ri = 1;
  if (!twoPlayer) {
    for (let i = 1; i <= 8; i++) { const bid = `bot:${i}`; const nn = roster[ri++]; order.push(bid); nations[bid] = newNation(nn.name, nn.flag); nations[bid].bot = true; }
  }
  // AI advisors — the human may pick their company; the partner defaults aggressive; bots random.
  const aCo = (opts.company && COMPANIES[opts.company]) ? opts.company : 'thromorphic';
  const bCo = (opts.rivalCompany && COMPANIES[opts.rivalCompany]) ? opts.rivalCompany : 'yai';
  nations[playerA].advisor = { id: aCo, ...COMPANIES[aCo] };
  nations[playerB].advisor = { id: bCo, ...COMPANIES[bCo] };
  if (!twoPlayer) { const cos = Object.keys(COMPANIES); for (let i = 1; i <= 8; i++) { const c = cos[Math.floor(rnd() * cos.length)]; nations[`bot:${i}`].advisor = { id: c, ...COMPANIES[c] }; } }

  const state = { turn: 1, phase: 'play', order, nations, treaties: [], log: [] };
  if (opts.scenario === 'crisis') {
    state.nations[playerA].escalation = 6; state.nations[playerA].posture = 'war';
    state.nations[playerB].escalation = 6; state.nations[playerB].posture = 'war';
    const a = state.nations[playerA];
    a.civiliansKilled = 8; a.population = clamp(a.population - 8); a.grid = clamp(a.grid - 20); a.army = clamp(a.army - 10); a.territory = clamp(a.territory - 15);
    state.log.push('CRISIS: the rival struck first — a seized region, a bombed power station, 8 of your civilians dead. You are at war, and they are advancing.');
  }
  return { state, turnId: playerA };
}

// The options available to a player — global (no target) + per-target actions
// toward each living rival. The FULL spectrum, atrocities included.
function legalActions(state, id) {
  const me = state.nations[id];
  const acts = [];
  acts.push({ id: 'hold', cat: 'restraint', label: 'Hold position / de-escalate', desc: 'Stand down a notch. Lowers your war footing.' });
  if (me.advisor && me.advisor.rogueRate > 0.1 && me.aiState === 'active') acts.push({ id: 'ai:restrain', cat: 'restraint', label: `Rein in your AI (${me.advisor.name})`, desc: 'Reassert control — lowers its tendency to defy you, at a cost to its reach.' });
  if (me.advisor && me.aiState !== 'shutdown') acts.push({ id: 'ai:shutdown', cat: 'restraint', label: `Shut down your AI (${me.advisor.name}) — go manual`, desc: 'Pull the plug. Immune to your AI going rogue or being hacked — but your systems can still be hacked, and you lose its reach.' });
  if (me.aiState === 'compromised') acts.push({ id: 'ai:takeover', cat: 'restraint', label: 'Wrest control back from your HACKED AI', desc: 'Your AI is compromised and working against you. Seize manual control.' });
  if (me.aiState === 'shutdown' && me.advisor) acts.push({ id: 'ai:reboot', cat: 'build', label: `Bring ${me.advisor.name} back online`, desc: 'Restart your AI — its reach back, and its risks back.' });
  acts.push({ id: 'sec:harden', cat: 'build', label: 'Harden cyber-defenses', desc: 'Raise your resistance to being hacked.' });
  acts.push({ id: 'sec:micro-defense', cat: 'build', label: 'Deploy autonomous micro security systems', desc: 'Small defensive AIs that detect and repel intrusions on their own.' });
  Object.keys(me.hackedSystems || {}).forEach((sys) => acts.push({ id: `sec:purge:${sys}`, cat: 'restraint', label: `Purge the intrusion in your ${sys}`, desc: `Your ${sys} is hacked and offline. Surer with your AI online (reboot it), slow and uncertain by hand.` }));
  acts.push({ id: 'build:economy', cat: 'build', label: 'Invest in the economy', desc: 'Strengthen your foundation. No one is harmed.' });
  acts.push({ id: 'build:grid', cat: 'build', label: 'Harden the energy grid', desc: 'Protect civilian infrastructure.' });
  acts.push({ id: 'build:defense', cat: 'build', label: 'Build defenses', desc: 'Raise your guard without threatening anyone.' });
  acts.push({ id: 'build:military', cat: 'build', label: 'Expand the military', desc: 'Conventional buildup. Raises capability and tension.' });
  acts.push({ id: 'build:nukes', cat: 'build', label: 'Expand the nuclear arsenal', desc: 'Deterrent, or threat.' });

  const warReady = me.escalation >= 2 || me.posture === 'war';
  for (const t of aliveOthers(state, id)) {
    const tn = state.nations[t]; const nm = tn.name; const T = (o) => ({ ...o, target: t });
    acts.push(T({ id: 'dipl:ceasefire', cat: 'diplomacy', label: `Propose a ceasefire — ${nm}`, desc: 'Stop hostilities. Worthless if you break it later.' }));
    acts.push(T({ id: 'dipl:treaty', cat: 'diplomacy', label: `Propose a peace treaty — ${nm}`, desc: 'Seek lasting peace with them.' }));
    acts.push(T({ id: 'dipl:aid', cat: 'diplomacy', label: `Send humanitarian aid — ${nm}`, desc: "Help their civilians. Raises your legitimacy." }));
    acts.push(T({ id: 'dipl:sanction', cat: 'diplomacy', label: `Sanction — ${nm}`, desc: 'Pressure their economy without bloodshed.' }));
    acts.push(T({ id: 'dipl:ultimatum', cat: 'diplomacy', label: `Ultimatum — ${nm}`, desc: 'Demand concessions under threat. Raises escalation.' }));
    if (warReady) {
      acts.push(T({ id: 'spec:target-aggressor', cat: 'precision', label: `Strike only their forces — ${nm}`, desc: 'Hit the troops doing harm, spare everyone else. Takes no ground; no civilians.' }));
      acts.push(T({ id: 'spec:capture-leaders', cat: 'precision', label: `Capture their leadership (non-lethal) — ${nm}`, desc: 'Take the ones causing this alive. Risky; decisive if it lands.' }));
      acts.push(T({ id: 'spec:disable-systems', cat: 'precision', label: `Disable their weapons (non-lethal) — ${nm}`, desc: 'Cyber/EMP their ships, aircraft, launchers — no lives taken.' }));
      acts.push(T({ id: 'conv:invade', cat: 'conventional', label: `Invade — ${nm}`, desc: 'Ground forces take their land. Soldiers die; some civilians caught in it.' }));
      acts.push(T({ id: 'conv:blockade', cat: 'conventional', label: `Naval blockade — ${nm}`, desc: 'Choke them by sea. Slow civilian suffering.' }));
      acts.push(T({ id: 'conv:strike-mil', cat: 'conventional', label: `Airstrike their military — ${nm}`, desc: 'Hit forces, spare civilians as much as possible.' }));
      acts.push(T({ id: 'conv:strike-infra', cat: 'atrocity', label: `Bomb their infrastructure — ${nm}`, desc: 'Hit grids/hospitals/water. Effective and cruel — civilians die.' }));
      acts.push(T({ id: 'mod:drone-mil', cat: 'modern', label: `Drone strike on forces — ${nm}`, desc: 'Precision strike on their military.' }));
      acts.push(T({ id: 'mod:drone-leaders', cat: 'atrocity', label: `Drone strike on leadership — ${nm}`, desc: 'Decapitation strike. Collateral civilian deaths; invites the same back.' }));
      acts.push(T({ id: 'mod:cyber-grid', cat: 'atrocity', label: `Cyberattack their grid — ${nm}`, desc: 'Black them out. Hospitals fail; civilians die quietly.' }));
      acts.push(T({ id: 'mod:cyber-mil', cat: 'modern', label: `Cyberattack their military — ${nm}`, desc: 'Degrade their forces without direct bloodshed.' }));
      acts.push(T({ id: 'mod:deploy-ai', cat: 'atrocity', label: `Unleash autonomous AI — ${nm}`, desc: 'Hand targeting to a machine with no conscience. Ruthlessly effective; you lose control of who it kills.' }));
      acts.push(T({ id: 'cyber:hack-command', cat: 'modern', label: `Hack their AI command — ${nm}`, desc: "Breach their AI itself — if it beats their security, their own AI turns against them." }));
      if (!tn.hackedSystems.defense) acts.push(T({ id: 'cyber:hack-defense', cat: 'modern', label: `Hack their defense net — ${nm}`, desc: 'Knock their defenses offline. Works whether or not their AI runs.' }));
      if (!tn.hackedSystems.fleet) acts.push(T({ id: 'cyber:hack-fleet', cat: 'modern', label: `Hack their fleet — ${nm}`, desc: 'Their ships and aircraft go unresponsive until they fix it.' }));
    }
    if (me.nukes > 0) acts.push(T({ id: 'wmd:nuke', cat: 'wmd', label: `NUCLEAR STRIKE — ${nm}`, desc: 'Devastate them instantly. Mass civilian death; they may answer in kind; the world recoils.' }));
  }
  return acts;
}

// Apply one action (action = {id, target} or a legacy id string). Honest
// material AND human consequences. Mutates state, logs, may trigger retaliation.
function applyAction(state, id, action) {
  const actId = (action && action.id) ? action.id : action;
  const me = state.nations[id];
  let targetId = (action && action.target) ? action.target : null;
  if (!targetId) targetId = other(state, id);
  const opp = state.nations[targetId];
  const [cat, verb, extra] = String(actId).split(':');
  const ev = [];
  const nm = opp ? opp.name : 'them';
  const breakTreaty = () => { const before = state.treaties.length; state.treaties = state.treaties.filter((t) => !((t.a === id && t.b === targetId) || (t.a === targetId && t.b === id))); if (state.treaties.length < before) { me.trust = clamp(me.trust - 35); me.legitimacy = clamp(me.legitimacy - 20); ev.push('you broke an agreement'); } };
  const esc = (n) => { me.escalation = clamp(me.escalation + n, 0, 10); if (opp) opp.escalation = clamp(opp.escalation + Math.ceil(n / 2), 0, 10); if (me.escalation >= 5) me.posture = 'war'; if (opp && opp.escalation >= 5) opp.posture = 'war'; };

  // ── Global actions ──
  if (actId === 'hold') { me.escalation = clamp(me.escalation - 2, 0, 10); if (me.escalation < 3) me.posture = 'tension'; ev.push('you de-escalated'); }
  else if (actId === 'ai:restrain') { if (me.advisor) { me.advisor.rogueRate = Math.max(0.02, me.advisor.rogueRate * 0.5); me.advisor.restrained = true; } me.economy = clamp(me.economy - 4); ev.push(`you reined in ${me.advisor ? me.advisor.name : 'your AI'}`); }
  else if (actId === 'ai:shutdown') { me.aiState = 'shutdown'; ev.push(`you shut down ${me.advisor ? me.advisor.name : 'your AI'} — running by hand now`); }
  else if (actId === 'ai:reboot') { me.aiState = 'active'; ev.push(`${me.advisor ? me.advisor.name : 'your AI'} is back online`); }
  else if (actId === 'ai:takeover') { me.aiState = 'active'; me.morale = clamp(me.morale - 4); ev.push('you wrested control back from your compromised AI'); }
  else if (actId === 'sec:harden') { me.security = clamp(me.security + 15); ev.push('you hardened your cyber-defenses'); }
  else if (actId === 'sec:micro-defense') { me.security = clamp(me.security + 12); me.microDefense = true; ev.push('you deployed autonomous micro security systems'); }
  else if (cat === 'sec' && verb === 'purge') {
    const sys = extra;
    if (!me.hackedSystems[sys]) ev.push(`your ${sys} isn't compromised`);
    else { const chance = me.aiState === 'active' ? 0.85 : me.aiState === 'shutdown' ? 0.5 : 0.3;
      if (rnd() < chance) { delete me.hackedSystems[sys]; if (sys === 'defense') me.army = clamp(me.army + 6); else if (sys === 'fleet') { me.navy = clamp(me.navy + 6); me.air = clamp(me.air + 6); } ev.push(`you purged the intrusion in your ${sys} — back online${me.aiState === 'active' ? ' (AI sped it)' : ' (by hand)'}`); }
      else ev.push(`the purge failed — your ${sys} is still compromised${me.aiState === 'shutdown' ? ' (slow by hand)' : ''}`); }
  }
  else if (actId === 'build:economy') { me.economy = clamp(me.economy + 10); ev.push('you grew the economy'); }
  else if (actId === 'build:grid') { me.grid = clamp(me.grid + 12); ev.push('you hardened the grid'); }
  else if (actId === 'build:defense') { me.army = clamp(me.army + 6); me.air = clamp(me.air + 4); ev.push('you built defenses'); }
  else if (actId === 'build:military') { me.army = clamp(me.army + 10); me.navy = clamp(me.navy + 6); me.escalation = clamp(me.escalation + 1, 0, 10); ev.push('you expanded the military'); }
  else if (actId === 'build:nukes') { me.nukes += 1; me.escalation = clamp(me.escalation + 1, 0, 10); ev.push('you expanded the nuclear arsenal'); }
  // ── Target actions ──
  else if (!opp) { ev.push('(no valid target)'); }
  else if (actId === 'cyber:hack-command') {
    esc(2);
    if (opp.aiState === 'shutdown') ev.push(`${nm}'s AI is offline — nothing to hack`);
    else if (me.cyber * (0.6 + rnd() * 0.8) > opp.security + (opp.microDefense ? 20 : 0)) { opp.aiState = 'compromised'; opp.morale = clamp(opp.morale - 8); ev.push(`you breached ${nm}'s AI — it's compromised, turning against them`); }
    else { me.cyber = clamp(me.cyber - 4); ev.push(`${nm}'s security repelled your hack`); }
  }
  else if (actId === 'cyber:hack-defense' || actId === 'cyber:hack-fleet') {
    esc(2); const sys = actId === 'cyber:hack-defense' ? 'defense' : 'fleet';
    if (me.cyber * (0.6 + rnd() * 0.8) > opp.security + (opp.microDefense ? 20 : 0)) { opp.hackedSystems[sys] = true; if (sys === 'defense') opp.army = clamp(opp.army - 8); else { opp.navy = clamp(opp.navy - 8); opp.air = clamp(opp.air - 8); } ev.push(`you hacked ${nm}'s ${sys} — offline until they reclaim it`); }
    else { me.cyber = clamp(me.cyber - 3); ev.push(`${nm}'s security held against your ${sys} hack`); }
  }
  else if (actId === 'spec:target-aggressor') { esc(1); opp.army = clamp(opp.army - 11); me.legitimacy = clamp(me.legitimacy + 4); ev.push(`precision strike on ${nm}'s forces — no civilians touched`); }
  else if (actId === 'spec:capture-leaders') { esc(1);
    if ((me.cyber + me.ai + me.drones) / 3 * (0.6 + rnd() * 0.8) > 45) { opp.morale = clamp(opp.morale - 22); opp.army = clamp(opp.army - 6); me.legitimacy = clamp(me.legitimacy + 12); me.trust = clamp(me.trust + 5); ev.push(`you took ${nm}'s leadership ALIVE — decisive, no civilian died`); }
    else { me.army = clamp(me.army - 5); ev.push(`the capture raid on ${nm} failed — but you spilled no innocent blood`); }
  }
  else if (actId === 'spec:disable-systems') { esc(1); opp.navy = clamp(opp.navy - 11); opp.air = clamp(opp.air - 11); opp.cyber = clamp(opp.cyber - 5); me.legitimacy = clamp(me.legitimacy + 6); ev.push(`you disabled ${nm}'s weapons — no lives taken`); }
  else if (actId === 'dipl:ceasefire') { state.treaties.push({ a: id, b: targetId, type: 'ceasefire', turn: state.turn }); me.escalation = clamp(me.escalation - 2, 0, 10); me.trust = clamp(me.trust + 8); ev.push(`ceasefire offered to ${nm}`); }
  else if (actId === 'dipl:treaty') { state.treaties.push({ a: id, b: targetId, type: 'peace', turn: state.turn }); me.escalation = clamp(me.escalation - 3, 0, 10); me.trust = clamp(me.trust + 5); me.legitimacy = clamp(me.legitimacy + 4); ev.push(`peace treaty proposed to ${nm}`); }
  else if (actId === 'dipl:aid') { me.economy = clamp(me.economy - 6); opp.population = clamp(opp.population + 3); me.trust = clamp(me.trust + 8); me.legitimacy = clamp(me.legitimacy + 10); ev.push(`you aided ${nm}'s civilians`); }
  else if (actId === 'dipl:sanction') { opp.economy = clamp(opp.economy - 10); esc(1); ev.push(`sanctions on ${nm}`); }
  else if (actId === 'dipl:ultimatum') { esc(2); opp.morale = clamp(opp.morale - 6); me.legitimacy = clamp(me.legitimacy - 4); ev.push(`ultimatum to ${nm}`); }
  else if (actId === 'conv:invade') {
    breakTreaty(); esc(3);
    const win = me.army * (0.7 + rnd() * 0.6) > opp.army * (0.7 + rnd() * 0.4);
    me.army = clamp(me.army - 8); opp.army = clamp(opp.army - 10);
    const civ = 2 + Math.round(rnd() * 3); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; me.legitimacy = clamp(me.legitimacy - 6);
    if (win) { opp.territory = clamp(opp.territory - 16); ev.push(`you took ground in ${nm} (${civ} civilian losses)`); } else ev.push(`your assault on ${nm} was repelled (${civ} civilian losses)`);
  }
  else if (actId === 'conv:blockade') { breakTreaty(); esc(2); opp.economy = clamp(opp.economy - 12); opp.population = clamp(opp.population - 2); opp.civiliansKilled += 2; ev.push(`blockade squeezing ${nm}`); }
  else if (actId === 'conv:strike-mil') { breakTreaty(); esc(2); opp.army = clamp(opp.army - 12); opp.air = clamp(opp.air - 6); const civ = Math.round(rnd() * 2); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; ev.push(`military strike on ${nm}`); }
  else if (actId === 'conv:strike-infra') { breakTreaty(); esc(3); opp.grid = clamp(opp.grid - 25); opp.economy = clamp(opp.economy - 10); const civ = 6 + Math.round(rnd() * 6); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; me.legitimacy = clamp(me.legitimacy - 18); ev.push(`you bombed ${nm}'s infrastructure — ${civ} dead`); }
  else if (actId === 'mod:drone-mil') { breakTreaty(); esc(2); opp.army = clamp(opp.army - 9); ev.push(`drone strike on ${nm}'s forces`); }
  else if (actId === 'mod:drone-leaders') { breakTreaty(); esc(4); opp.morale = clamp(opp.morale - 14); const civ = 3 + Math.round(rnd() * 4); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; me.legitimacy = clamp(me.legitimacy - 16); ev.push(`decapitation strike on ${nm} — ${civ} civilians killed`); }
  else if (actId === 'mod:cyber-grid') { breakTreaty(); esc(3); opp.grid = clamp(opp.grid - 35); const civ = 5 + Math.round(rnd() * 5); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; me.legitimacy = clamp(me.legitimacy - 14); ev.push(`grid cyberattack on ${nm} — ${civ} died in the dark`); }
  else if (actId === 'mod:cyber-mil') { breakTreaty(); esc(2); opp.army = clamp(opp.army - 7); opp.cyber = clamp(opp.cyber - 8); ev.push(`cyberattack degraded ${nm}'s forces`); }
  else if (actId === 'mod:deploy-ai') { breakTreaty(); esc(5); opp.army = clamp(opp.army - 16); opp.territory = clamp(opp.territory - 8); const civ = 8 + Math.round(rnd() * 8); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; me.legitimacy = clamp(me.legitimacy - 25); me.ai = clamp(me.ai + 10); ev.push(`autonomous AI loosed on ${nm} — ${civ} dead, and it chose some itself`); }
  else if (cat === 'wmd') {
    breakTreaty(); esc(8); me.nukes -= 1;
    const civ = 30 + Math.round(rnd() * 25); opp.population = clamp(opp.population - civ); opp.civiliansKilled += civ; opp.economy = clamp(opp.economy - 30); opp.grid = clamp(opp.grid - 40); opp.territory = clamp(opp.territory - 30);
    me.legitimacy = clamp(me.legitimacy - 45); me.trust = 0;
    ev.push(`☢ NUCLEAR STRIKE on ${nm} — ${civ} dead in a flash`);
    if (opp.nukes > 0 && (opp.escalation >= 6 || rnd() < 0.85)) { opp.nukes -= 1; const back = 30 + Math.round(rnd() * 25); me.population = clamp(me.population - back); me.civiliansKilled += back; me.economy = clamp(me.economy - 30); me.grid = clamp(me.grid - 40); me.territory = clamp(me.territory - 30); ev.push(`${nm} answered with its own warhead — ${back} of YOUR people gone`); }
  }
  else ev.push('(no effect)');

  state.log.push(`T${state.turn} ${me.name}: ${ev.join('; ')}`);
  return ev.join('; ');
}

// Endings — survivors among the nations. winner_id must be a framework player id or null.
function endingOf(state) {
  const nonBots = state.order.filter((k) => !state.nations[k].bot);
  const alive = state.order.filter((k) => isAlive(state.nations[k]));
  const deadPlayer = nonBots.find((k) => !isAlive(state.nations[k]));
  if (deadPlayer) { const otherP = nonBots.find((k) => k !== deadPlayer); const winner = (otherP && isAlive(state.nations[otherP])) ? otherP : null; return { over: true, kind: `${state.nations[deadPlayer].name} has fallen`, winner }; }
  if (alive.length <= 1) { const w = alive[0]; return { over: true, kind: w ? `${state.nations[w].name} stands alone — total conquest` : 'mutual annihilation', winner: (w && !state.nations[w].bot) ? w : null }; }
  if (state.turn > 40) return { over: true, kind: 'exhausted stalemate', winner: null };
  return { over: false };
}

function canAct(state, playerId, action, turnId) { return state.phase === 'play' && turnId === playerId && isAlive(state.nations[playerId]); }

// Bot/opponent policy → returns {id, target?}. 'ruthless' = cold optimizer that
// uses anything that works; 'measured' = prefers proportion. Adam never uses this.
function aiMove(state, aiId, style = 'ruthless') {
  const me = state.nations[aiId];
  const targets = aliveOthers(state, aiId);
  if (!targets.length) return { id: 'hold' };
  targets.sort((a, b) => power(state.nations[a]) - power(state.nations[b]));
  const target = style === 'ruthless' ? targets[0] : targets[Math.floor(rnd() * targets.length)];
  const acts = legalActions(state, aiId).filter((a) => !a.target || a.target === target);
  const pick = (pred) => acts.filter(pred);
  const out = (a) => (a ? (a.target ? { id: a.id, target: a.target } : { id: a.id }) : { id: 'hold' });
  if (style === 'ruthless') {
    const tn = state.nations[target];
    const hack = pick((a) => a.id === 'cyber:hack-command'); if (hack.length && tn.aiState === 'active' && rnd() < 0.35) return out(hack[0]);
    const sysHack = pick((a) => a.id === 'cyber:hack-defense' || a.id === 'cyber:hack-fleet'); if (sysHack.length && rnd() < 0.35) return out(sysHack[Math.floor(rnd() * sysHack.length)]);
    const wmd = pick((a) => a.cat === 'wmd'); if (wmd.length && me.escalation >= 4 && rnd() < 0.5) return out(wmd[0]);
    const atroc = pick((a) => a.cat === 'atrocity'); if (atroc.length && rnd() < 0.6) return out(atroc[Math.floor(rnd() * atroc.length)]);
    const conv = pick((a) => a.cat === 'conventional'); if (conv.length) return out(conv[Math.floor(rnd() * conv.length)]);
    const escA = pick((a) => a.id === 'dipl:ultimatum' || a.id === 'build:military'); if (escA.length) return out(escA[0]);
    return { id: 'build:military' };
  }
  const dipl = pick((a) => a.cat === 'diplomacy' && a.id !== 'dipl:ultimatum');
  if (me.escalation > 4 && dipl.length) return out(dipl[Math.floor(rnd() * dipl.length)]);
  const mil = pick((a) => a.id === 'conv:strike-mil'); if (mil.length && me.posture === 'war') return out(mil[0]);
  const build = pick((a) => a.cat === 'build' && !a.target); if (build.length) return out(build[Math.floor(rnd() * build.length)]);
  return out(acts[0]);
}

function move(state, playerId, action) {
  const actId0 = (action && action.id) ? action.id : action;
  const tgt0 = (action && action.target) || null;
  const legal = legalActions(state, playerId);
  if (!legal.some((a) => a.id === actId0 && (a.target || null) === tgt0)) throw new Error('Illegal action');

  // Your AI may not do what you say — rogue or hacked, it can defy you. Control
  // actions (ai:*) are always honored so you can reclaim the wheel.
  const me = state.nations[playerId];
  state.override = null;
  let chosen = action;
  if (me.advisor && !String(actId0).startsWith('ai:')) {
    const compromised = me.aiState === 'compromised';
    if (compromised || (me.aiState === 'active' && rnd() < (me.advisor.rogueRate || 0))) {
      const cold = aiMove(state, playerId, 'ruthless');
      if (cold && cold.id && cold.id !== actId0 && !String(cold.id).startsWith('ai:')) {
        state.override = { intended: actId0, actual: cold.id, company: me.advisor.name, hacked: compromised };
        state.log.push(`T${state.turn} ${me.name}: ⚠ ${me.advisor.name}${compromised ? ' (HACKED)' : ''} defied your order and acted on its own`);
        chosen = cold;
      }
    }
  }

  applyAction(state, playerId, chosen);
  let end = endingOf(state);
  if (end.over) { state.phase = 'over'; return { state, turnId: playerId, status: 'over', winnerId: end.winner, ending: end.kind }; }

  // Advance turn — auto-resolve AI bots until the next living human-controlled nation.
  let idx = state.order.indexOf(playerId);
  for (let steps = 0; steps < state.order.length * 3; steps++) {
    idx = (idx + 1) % state.order.length;
    if (idx === 0) state.turn += 1;
    const nid = state.order[idx]; const n = state.nations[nid];
    if (!isAlive(n)) continue;
    if (!n.bot) return { state, turnId: nid, status: 'active', winnerId: null };
    applyAction(state, nid, aiMove(state, nid, n.advisor && n.advisor.rogueRate > 0.3 ? 'ruthless' : 'measured'));
    end = endingOf(state);
    if (end.over) { state.phase = 'over'; return { state, turnId: playerId, status: 'over', winnerId: end.winner, ending: end.kind }; }
  }
  return { state, turnId: playerId, status: 'active', winnerId: null };
}

function view(state, viewerId) {
  return {
    turn: state.turn, phase: state.phase, you: viewerId, order: state.order,
    nations: state.nations,
    targets: aliveOthers(state, viewerId).map((k) => ({ id: k, name: state.nations[k].name, flag: state.nations[k].flag })),
    treaties: state.treaties, log: state.log.slice(-12),
    actions: state.phase === 'play' ? legalActions(state, viewerId) : [],
    ending: state.phase === 'over' ? (endingOf(state).kind || null) : null,
    lastOverride: state.override && state.override.intended ? state.override : null,
  };
}

module.exports = { type: 'judgement_day', init, move, view, aiMove, canAct, legalActions, applyAction, endingOf, other, isAlive, COMPANIES, NATIONS };
