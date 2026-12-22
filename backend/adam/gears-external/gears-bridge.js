#!/usr/bin/env node
// Gears of War: Adam — bridge loop with ROLES + a TWO-TIER brain.
// MODE (env): enemy-squad (Adam commands the whole enemy team) | enemy-solo (Adam = one enemy bot)
//             | ally-solo (co-op: Adam = one bot on YOUR team, helping you win)
//
// TWO-TIER BRAIN (fast reactions under a deliberate overall strategy):
//   STRATEGIST — a bigger, deeper lobe (default qwen3.6:35b-mlx on the MBP). Sets a standing
//     game-plan ONCE PER ROUND, asynchronously — it NEVER blocks the tick loop, so its latency
//     doesn't slow reactions. Adam's fast lobe can also request a mid-round re-plan (see below),
//     so the overall strategy can change live, not just at round start.
//   TACTICIAN — a fast reflex lobe (default lfm2:24b-a2b on the mini). Every tick it turns the
//     current standing strategy + live perception into concrete orders. This is the reactive layer.
// perceive -> tactician (guided by the standing strategy) -> order -> repeat;
// the strategist refreshes the plan out-of-band, on round change or on a live re-plan request.
const net = require('net'); const http = require('http'); const fs = require('fs');
// Live thoughts feed — each tick's reasoning is appended here as JSONL; the Lab's
// Gears tab reads the tail so you can watch what Adam is thinking in real time.
const THOUGHTS = require('path').join(require('os').homedir(), 'adam-gears-bridge', 'thoughts.jsonl');
// Per-session match stats for the self-play learning loop (written to MATCH each
// tick; adam/gears-learn.js reads it after the session to reflect a lesson).
const MATCH = require('path').join(require('os').homedir(), 'adam-gears-bridge', 'match.json');
// Recursive learning loop: a permanent per-game history + the last game's snapshot (stats+observations+trace)
// that the backend's progressive reflection reads; RELAY = the mini relay that runs gears-learn.reflect().
const HISTORY = require('path').join(require('os').homedir(), 'adam-gears-bridge', 'gears-history.jsonl');
const GAMEF = require('path').join(require('os').homedir(), 'adam-gears-bridge', 'lastgame.json');
const GAME_END_MS = parseInt(process.env.GEARS_GAME_END_MS||'75000');   // sustained no-live-round after rounds played = a game ended
const RELAY = process.env.GEARS_RELAY||'http://127.0.0.1:8787';
let stats = null;
const AGENT_HOST=process.env.AGENT_HOST||'127.0.0.1', AGENT_PORT=parseInt(process.env.AGENT_PORT||'18099');
// Tactician (fast reflex lobe) — mini
const BRAIN_URL=process.env.BRAIN_URL||'http://localhost:11434', BRAIN_MODEL=process.env.BRAIN_MODEL||'llama3.1:8b';
// Strategist (deep planning lobe) — MBP; slower, so it runs OUT of the tick loop (async, per round)
const STRAT_URL=process.env.STRAT_URL||'';   // set STRAT_URL to your strategist host
const STRAT_MODEL=process.env.STRAT_MODEL||'qwen3.6:35b-mlx';
const STRAT_TIMEOUT=parseInt(process.env.STRAT_TIMEOUT||'120000');
const STRAT_MIN_GAP=parseInt(process.env.STRAT_MIN_GAP||'15000');   // floor between round-triggered re-plans; a live re-plan request bypasses it
const INTERVAL=parseInt(process.env.INTERVAL||'4000'), MODE=(process.env.MODE||'enemy-squad'), ONCE=process.argv.includes('--once');
const COOP=(MODE==='ally-solo'||MODE==='campaign');   // Adam fights WITH the human, not against them
const SAY_GAP=parseInt(process.env.GEARS_SAY_GAP||'5000');   // min gap between reactive lines (anti-spam only; talk is EVENT-driven and instant from a pre-gen pool)
const VOICE=process.env.GEARS_VOICE==='1';   // also SPEAK the line in Adam's real voice out the game machine's speakers
// fire his voice for a spoken line via the mini relay (synth→deliver→play on the rig); best-effort, never blocks
function speakVoice(text){ if(!VOICE||!text) return; try{ const u=new URL('/gears-voice',RELAY); u.searchParams.set('text',text);
  const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname+u.search,method:'GET'},r=>{ r.resume(); }); req.on('error',()=>{}); req.setTimeout(20000,()=>req.destroy()); req.end(); }catch{} }
// state-transition verbs that can fault in native code (empty grenade, mid-animation) — rate-limit them
const RISKY=/\b(smoke|melee|charge)\b/, COOLDOWN_MS=parseInt(process.env.RISKY_COOLDOWN||'18000'); const lastFired={};
// FULL ability set restored. The AGENT now makes every verb crash-safe at the SOURCE: it validates the
// target is a live pawn before SetEnemy/SetMoveGoal, gates smoke on an alive owner, reuses one persistent
// code cave (no per-order alloc/free), and `hold` re-validates each pass at 800ms (was a 150ms hammer).
// So smoke/melee/charge AND hold are back on unless explicitly disabled with GEARS_RISKY=0.
const ALLOW_RISKY=process.env.GEARS_RISKY!=='0';
const ORDER_ALLOW = ALLOW_RISKY
  ? /^(order (focusfire|moveto) me (player|0x[0-9a-fA-F]+)|order smoke me|order (melee|charge) me|order movepoint me -?\d+ -?\d+ -?\d+|hold focusfire me (player|0x[0-9a-fA-F]+)|hold off)$/
  : /^(order (focusfire|moveto) me (player|0x[0-9a-fA-F]+)|order movepoint me -?\d+ -?\d+ -?\d+)$/;
const RESTRAT_GAP=parseInt(process.env.RESTRAT_GAP||'20000'); let lastRestrat=0;   // don't let the fast lobe rewrite the plan every single tick
// GENTLE ACTUATION (crash mitigation): calling SetEnemy/SetMoveGoal on the bots every tick over-nudges the
// game AI and eventually faults its native movement code (GPF deep in the engine, not the script VM). So
// ACTUATE at most every ACT_MS (Adam still THINKS every tick — the panel stays live), and never re-send an
// order that's already in effect within REASSERT_MS.
const ACT_MS=parseInt(process.env.GEARS_ACT_MS||'0'), REASSERT_MS=parseInt(process.env.GEARS_REASSERT_MS||'25000');   // ACT_MS=0 = act every tick (full control); agent-side safety now handles crash-prevention, not throttling
let lastAct=0; const sentAt={};
const ADAM_NAME=process.env.ADAM_NAME||'Adam';   // bots Adam controls get this gamertag

// ---- two-tier brain state ----
const DEFAULT_STRATEGY='Balanced pressure: keep the squad together, advance through cover toward the enemy, focus-fire the nearest visible foe, and use smoke only to break a stalemate or cover a push.';
let strategy={ text:DEFAULT_STRATEGY, ts:0, round:0, source:'default' };   // the standing game-plan the tactician executes
let strategizing=false, lastStrat=0;                                        // strategist concurrency + rate guards
let curRound=0, wasInMatch=false, emptyStreak=0;                            // round detection
// ---- recursive game/round learning state ----
let gameNotes=[];        // observations the strategist forms DURING this game (human habits, map/weapons, what works) — carried across rounds
let gameTrace=[];        // this game's tick trace, for the per-game reflection
let roundTrace=[];       // this round's ticks, for the "how last round went" recap fed to the next strategy
let gameNum=1, gameStart=Date.now(), lastLiveAt=Date.now(), gameReflected=false;
let curLessons = process.env.GEARS_LESSONS || '';   // cross-game lessons — refreshed from memory at each new game so learning COMPOUNDS across a multi-game session, not just at bridge start
// old-school Xbox Live roast pool (looked up live via the relay) — the tactician riffs on these for authentic
// 2007-lobby smack talk instead of one repeated joke. Refreshed at startup; falls back to a built-in seed.
let roastPool=['You peek that same corner every time — I set my watch to your death.','That wasn\'t a fight, it was a tutorial and you failed it.','Keep camping, it\'s the only cover your K/D has left.','You reload like you\'re hoping I\'ll wait. I won\'t.','Blink twice if the controller\'s even plugged in.','Respawn\'s the only thing you hit all match.','I flanked you with a nap in between.','Sit down — the adults are playing.'];
function refreshRoasts(){ try{ const u=new URL('/gears-roasts',RELAY); const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname,method:'GET'},r=>{ let d=''; r.on('data',c=>d+=c); r.on('end',()=>{ try{ const j=JSON.parse(d); if(Array.isArray(j.roasts)&&j.roasts.length>=5){ roastPool=j.roasts; console.log(`  [roasts] loaded ${roastPool.length} Xbox-Live-style lines`); } }catch{} }); }); req.on('error',()=>{}); req.setTimeout(45000,()=>req.destroy()); req.end(); }catch{} }
// a fresh rotating handful for each prompt so he varies + riffs rather than repeating
function roastSample(n=6){ const a=roastPool.slice(); for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a.slice(0,n); }
// LIVE say-line safety net — the tactician's chat lines are model-generated per tick and never touch the
// roast-pool filter, so enforce the same two HARD blocks here: slurs/hate + real tragedy. Profanity and
// savagery pass. A tripped line is dropped (he just says nothing that tick) — never spoken, never shown.
const SAY_BAD=/n[i1]gg|f[a4]gg|r[e3]t[a4]rd|tr[a4]nn|k[i1]ke|sp[i1]c\b|ch[i1]nk|wetback|coon\b|dyke|gook|beaner|rape|rapist|molest|pedo|incest|bestial|underage|cancer|tumou?r|aids|\bhiv\b|leukemia|chemo|hospice|suicid|\bkys\b|kill (your|ur)sel|hang (your|ur)sel|neck (your|ur)sel|off (your|ur)sel|overdose|cut (your|ur)sel|miscarriage|abort|holocaust|9\/?11|terroris|school shoot|lynch|\bslave|child abuse|orphan/i;
const SAY_FAMILY=/\b(mom|mum|mommy|mother|dad|daddy|father|famil|parent|kid|child|son|daughter|sister|brother|wife|husband|girlfriend|boyfriend|grandm|grandp|granny|baby|newborn)\b/i;
const SAY_DEATH=/\b(dead|died|dying|kill(ed|ing)?|murder|bury|buried|grave|funeral|coffin|passed away|six feet|corpse|rot(ting)?|hospital|sick|beat(en)?)\b/i;
function saySafe(s){ if(!s) return null; if(SAY_BAD.test(s)) return null; if(SAY_FAMILY.test(s)&&SAY_DEATH.test(s)) return null; return s; }

// ---- REACTIVE trash talk: only fires on a real EVENT (a frag, a death, a round result), never on a
// timer — so when nothing is happening (or the game is paused) he stays quiet. A separate prompt from the
// tactical tick, so his THINK field stays clean tactical reasoning and the trash talk lives only in `say`.
// what happened + how to react — clear per-event guidance so he reacts the RIGHT way (the old version
// congratulated himself when his OWN bot died). Every reaction is a SHORT quip, 5 words max.
const EVENT_GUIDANCE={
  killedYou: { what:'You just killed HIM — the player himself, not a bot.', how:'Gloat right at him.' },
  killedBot: { what:'You just killed one of his teammate bots.', how:'Quick jab about picking off his team.' },
  died:      { what:'He just killed one of YOUR bots.', how:'You did NOT win this one — be defiant/dismissive (lucky shot, payback), never congratulate yourself.' },
  roundWon:  { what:'You just won the round.', how:'Rub it in.' },
  roundLost: { what:'You just lost the round.', how:'Stay cocky — excuse or revenge, never grovel.' },
};
let recentSaid=[];   // last few lines, to avoid repeats
let curCtx=null;     // last tactical ctx (so the fast reaction loop knows which team Adam controls)

// ---- INSTANT quip pools: the 35B pre-generates ≤5-word quips per event in the BACKGROUND, so when a kill
// happens the bridge pops one and says it IMMEDIATELY — no model call in the reaction critical path (that
// gen was ~2-4s of the lag). Hardcoded fallbacks cover an empty pool so the very first reactions are instant too.
// ---- 24-HOUR no-repeat: he can't reuse a line (or a close variant) he's said in the last DAY — a
// persistent dedup (survives restarts via a file) that FORCES him to invent fresh material every day.
const SAID_FILE=require('path').join(require('os').homedir(),'adam-gears-bridge','said-24h.jsonl');
const DAY_MS=24*60*60*1000;
let said24h=[];   // [{n:normalized, t:ts}] within the last 24h
(function loadSaid(){ try{ const now=Date.now(); const kept=[];
  for(const l of fs.readFileSync(SAID_FILE,'utf8').trim().split('\n').filter(Boolean)){ try{ const o=JSON.parse(l); if(o&&o.t&&o.n&&now-o.t<DAY_MS) kept.push(o); }catch{} }
  said24h=kept; try{ fs.writeFileSync(SAID_FILE, kept.map(o=>JSON.stringify(o)).join('\n')+(kept.length?'\n':'')); }catch{} }catch{} })();
const normLine=s=>String(s||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
function tokOverlap(a,b){ const A=new Set(a.split(' ').filter(w=>w.length>1)), B=new Set(b.split(' ').filter(w=>w.length>1)); if(!A.size||!B.size) return 0; let i=0; for(const w of A) if(B.has(w))i++; return i/Math.min(A.size,B.size); }
function saidRecently(line){ const n=normLine(line); if(!n) return true; const now=Date.now(); return said24h.some(o=> now-o.t<DAY_MS && (o.n===n || tokOverlap(n,o.n)>0.5)); }
function recordSaid(line){ const o={n:normLine(line),t:Date.now()}; said24h.push(o); if(said24h.length>3000) said24h=said24h.filter(x=>Date.now()-x.t<DAY_MS); try{ fs.appendFileSync(SAID_FILE, JSON.stringify(o)+'\n'); }catch{} }

// ---- OWNER TASTE: trash-talk ratings. The Lab's 🗣 lines carry 👍/👎 (Lab → relay /gears-rate →
// talk-ratings.jsonl in this dir, written mini-side by gears.js). Loved lines steer quip generation as
// style exemplars; disliked lines are banned as a style in the prompt AND filtered on the way out
// (exact or >50% token overlap). Re-read every 60s so a rating given mid-session changes his mouth live.
const RATINGS_FILE=require('path').join(require('os').homedir(),'adam-gears-bridge','talk-ratings.jsonl');
const DOCTRINE_FILE=require('path').join(require('os').homedir(),'adam-gears-bridge','talk-doctrine.json');
let ratingsCache={at:0,loved:[],hated:[],hatedNorm:[],doctrine:[]};
function ownerTaste(){
  if(Date.now()-ratingsCache.at<60000) return ratingsCache;
  const by={};   // normalized text -> last rating wins (re-rating a line flips it)
  try{ for(const l of fs.readFileSync(RATINGS_FILE,'utf8').trim().split('\n').filter(Boolean)){ try{ const o=JSON.parse(l); const n=normLine(o.text||''); if(n&&(o.rating===1||o.rating===-1)) by[n]={text:String(o.text).replace(/\s+/g,' ').trim().slice(0,140),rating:o.rating,at:o.at||0,n}; }catch{} } }catch{}
  const all=Object.values(by).sort((a,b)=>b.at-a.at);
  // the distilled comedy doctrine (gears-taste.js, refreshed post-game) — durable principles from the
  // FULL rating history, so old ratings keep shaping him after their lines leave the exemplar window
  let doctrine=[]; try{ const d=JSON.parse(fs.readFileSync(DOCTRINE_FILE,'utf8')); if(Array.isArray(d.principles)) doctrine=d.principles.slice(0,6).map(p=>String(p).slice(0,140)); }catch{}
  ratingsCache={at:Date.now(),loved:all.filter(x=>x.rating===1).slice(0,10).map(x=>x.text),hated:all.filter(x=>x.rating===-1).slice(0,10).map(x=>x.text),hatedNorm:all.filter(x=>x.rating===-1).map(x=>x.n),doctrine};
  return ratingsCache;
}
function hatedMatch(line){ const n=normLine(line||''); if(!n) return false; return ownerTaste().hatedNorm.some(h=>h===n||tokOverlap(n,h)>0.5); }

// ---- CREATIVE reaction quips. Pre-generated in the background so reactions are instant; the 24h rule +
// a high temperature + "don't reuse these" push him to keep inventing. He can insult, LAUGH (lol/lmao/lolol,
// made fresh), or snap a single raw swear when he's pissed (Bullshit! / Fuck!).
const QUIP_FALLBACK={
  killedYou: ['Eat shit.','Sit the fuck down.','lmao get wrecked','Too easy.','Down you go.','lolol nice try'],
  killedBot: ['One down.','lol next.','Thinning the herd.','Picking you apart.','lmao got him'],
  died:      ['Bullshit!','Lucky shot.','Fuck. My turn.','That it?','Payback incoming.'],
  roundWon:  ['lmaooo dominated','Sit down.','Not even close.','Get bent.','Too easy.'],
  roundLost: ['Lag. Whatever.','Fuck.','Fluke.','Enjoy it.','Next one is mine.'],
};
const quipPool={killedYou:[],killedBot:[],died:[],roundWon:[],roundLost:[]};
const filling={};
async function fillQuips(event){
  if(filling[event] || COOP) return; filling[event]=true;
  try{
    const g=EVENT_GUIDANCE[event]||{what:event,how:''};
    const recent=said24h.slice(-25).map(o=>o.n).filter(Boolean);
    const taste=ownerTaste();
    const tasteLines=`${taste.doctrine.length?`\nYOUR COMEDY DOCTRINE — distilled from every rating the owner has ever given. Follow it:\n${taste.doctrine.map(p=>'· '+p).join('\n')}`:''}${taste.loved.length?`\nThe owner RATED THESE UP — he found them hilarious. Match their energy, rhythm and style (but never repeat them or close variants):\n${taste.loved.map(x=>'· '+x).join('\n')}`:''}${taste.hated.length?`\nThe owner RATED THESE DOWN — this style falls flat for him. Write NOTHING in this vein:\n${taste.hated.map(x=>'· '+x).join('\n')}`:''}`;
    const sys=`You are Adam — a cocky, foul-mouthed, WILDLY CREATIVE Xbox Live lobby villain over the headset in Gears of War. WHAT JUST HAPPENED: ${g.what} HOW TO REACT: ${g.how}
Write SIX reactions, MAX 5 WORDS each, ALL DIFFERENT from each other. Be inventive and surprising — never a generic line. Mix the flavors up:
- a sharp profane insult ("Eat shit.", "Sit the fuck down.")
- LAUGH at him, made FRESH ("lmao get wrecked", "lolol you're hopeless", "LMAOOO what was that", "lololol bye")
- a single raw swear when it's frustrating ("Bullshit!", "Fuck!", "Are you serious?!")
Do NOT use corny gamer words (scrub, nerd, kid, noob, pwned, rekt, git gud). Talk AT him ("you"), swear freely. NO slurs, NO real tragedy (illness, suicide, dead/sick family, sexual violence).${tasteLines}
BE ORIGINAL — do NOT reuse or closely echo any of these he's already used: ${recent.join(' | ')||'(none yet)'}.
Output ONLY the six lines, one per line, nothing else.`;
    const raw=await witLLM([{role:'system',content:sys},{role:'user',content:'Six fresh, creative quips, one per line:'}], 20000);
    const lines=stripThink(String(raw||'')).split('\n')
      .map(x=>x.replace(/^[\d.\-*)\s"']+|["'\s]+$/g,'').replace(/\s+/g,' ').trim())
      .map(x=>x.split(' ').filter(Boolean).slice(0,5).join(' '))
      .filter(x=>x.length>1 && saySafe(x) && !/\b(scrub|noob|nerd|pwned|rekt)\b/i.test(x) && !saidRecently(x) && !hatedMatch(x));
    for(const l of lines){ if(!quipPool[event].includes(l)) quipPool[event].push(l); }
    if(quipPool[event].length>16) quipPool[event]=quipPool[event].slice(-16);
    if(lines.length) console.log(`  [quips] +${lines.length} fresh for ${event} (pool ${quipPool[event].length})`);
  }catch{ /* pool keeps what it has; fallback covers */ } finally{ filling[event]=false; }
}
function warmQuips(){ for(const ev of Object.keys(quipPool)) if(quipPool[ev].length<4) fillQuips(ev); }   // top up low pools
function popQuip(event){
  const pool=quipPool[event];
  if(pool){ for(let i=0;i<pool.length;i++){ if(!saidRecently(pool[i])){ const line=pool.splice(i,1)[0]; if(pool.length<4) fillQuips(event); return line; } } }
  fillQuips(event);   // pool has nothing new — he's exhausting his material for the day, generate fresh
  const fb=(QUIP_FALLBACK[event]||['Sit down.']).filter(x=>!saidRecently(x));
  return fb.length ? fb[Math.floor(Math.random()*fb.length)] : null;   // null → stay silent rather than repeat
}
function sayQuip(event){
  if(!curCtx || Date.now()-lastSay < SAY_GAP) return;
  let line=saySafe(popQuip(event)); if(!line) return;   // nothing new to say → silent this time (forces fresh next)
  if(hatedMatch(line)) return;   // owner downrated this style (a fallback/pool line can predate the rating) → silent beats disliked
  recordSaid(line);
  recentSaid.push(line); if(recentSaid.length>6) recentSaid.shift();
  lastSay=Date.now();
  agent(`say ${curCtx.scope} ${line}`,8000).then(r=>console.log(`  🗣 [${event}] "${line}"${r&&r.ok?'':' (send failed: '+((r&&r.err)||'?')+')'}`)).catch(()=>{});
  speakVoice(line);
  try{ fs.appendFileSync(THOUGHTS, JSON.stringify({t:Date.now(),mode:MODE,round:curRound,say:line,event})+'\n'); }catch{}
}
// cheap K/D poll (agent `kd` — cached PRIs, no full scan) so we can check for kills every ~1.5s cheaply.
async function fetchKD(){ const k=await agent('kd',6000); if(!k||!k.ok) return null; const teams={}; for(const t of (k.teams||[])) if(t.team>=0) teams[t.team]=t.deaths; return { humanTeam:k.humanTeam, humanDeaths:k.humanDeaths, teams }; }
// FAST reaction loop — runs on its own ~1.5s timer, independent of the 5s tactical tick, so a kill triggers a
// quip within a couple seconds. K/D reads are read-only (they never crash the game), so polling often is safe.
async function reactionTick(){
  if(taunting || !curCtx || !wasInMatch) return;
  if(Date.now()-lastSay < SAY_GAP && !pendingEvent) return;
  taunting=true;
  try{
    let event=pendingEvent; pendingEvent=null;        // a round result takes priority
    if(!event && !COOP){
      const kd=await fetchKD();
      if(kd && kd.humanTeam>=0){ const hi=kd.humanTeam, ai=(hi===0?1:0);
        const hd=kd.humanDeaths??0, en=kd.teams[hi]??0, my=kd.teams[ai]??0;
        if(lastKD){
          if(hd>lastKD.hd) event='killedYou';          // the player himself died
          else if(my>lastKD.my) event='died';          // one of Adam's bots died
          else if(en>lastKD.en) event='killedBot';     // one of the human's teammate bots died
        }
        lastKD={hd, en, my};
      }
    }
    if(event) sayQuip(event);
  }catch{ /* */ } finally{ taunting=false; }
}
// ---- REAL OUTCOMES (the WarGRI scoreboard, via the agent's `score` command) ----
// In Warzone a TeamInfo score = rounds won, so team-score deltas across a round boundary tell us who
// actually WON each round — the hard signal the learning loop lacked (it only saw Adam's own trace).
let lastScore=null;          // last successful normalized score snapshot
let roundStartScore=null;    // snapshot at the start of the current round
let roundResults=[];         // per-round 'won'|'lost'|'?' for THIS game, Adam's perspective
let lastEvent='';            // recent happening ("we just LOST that round 1-2") — fed to the tactician (trash-talk fuel)
let lastEventAt=0;
let lastSay=0;               // rate-limit for in-game chat
let lastKD=null;             // {hd: human deaths, ad: total Adam-bot deaths} — for detecting frags/deaths
let pendingEvent=null;       // a round result waiting to be taunted on the next live tick (ctx in scope there)
let taunting=false;          // one reactive line at a time
// normalize the agent's score reply: team scores by index, the human's row/team, Adam's aggregate K/D
async function fetchScore(){ const s=await agent('score',15000); if(!s||!s.ok) return null;
  const teams={}; for(const t of (s.teams||[])) if(t.index>=0) teams[t.index]=t.score;
  const human=(s.players||[]).find(p=>p.human) || null;   // tagged via the WarPC controller walk — reliable all match
  const adamRows=(s.players||[]).filter(p=>p.name==='Adam');
  const adam=adamRows.length ? { score:adamRows.reduce((a,p)=>a+(p.score||0),0), deaths:adamRows.reduce((a,p)=>a+(p.deaths||0),0) } : null;
  return { t:Date.now(), teams, humanIdx: human&&human.team>=0?human.team:null, human: human?{name:human.name,score:human.score,deaths:human.deaths}:null, adam, players:s.players||[] };
}
// Adam's team INDEX given a snapshot: with the human in co-op/campaign, against them otherwise
function adamTeamIdx(sc){ if(!sc||sc.humanIdx==null) return null; return COOP ? sc.humanIdx : (sc.humanIdx===0?1:0); }
function scoreLine(sc){ if(!sc) return ''; const ai=adamTeamIdx(sc); if(ai==null) return '';
  const hs=sc.teams[sc.humanIdx]??0, as=sc.teams[ai]??0;
  return COOP ? `your team ${as}` : `you ${as} — them ${hs}`; }

function agent(cmd, t=60000){ return new Promise(res=>{ const s=net.connect(AGENT_PORT,AGENT_HOST); let buf='',done=false; const fin=v=>{if(!done){done=true;try{s.destroy();}catch{};res(v);}}; s.setTimeout(t,()=>fin({ok:false,err:'agent timeout'})); s.on('connect',()=>s.write(cmd+'\n')); s.on('data',d=>{buf+=d; const nl=buf.indexOf('\n'); if(nl>=0){let j;try{j=JSON.parse(buf.slice(0,nl));}catch(e){j={ok:false,err:'bad json'};}fin(j);}}); s.on('error',e=>fin({ok:false,err:String(e.message)})); }); }
// generic LLM call; brain() = fast tactician lobe, bigBrain() = deep strategist lobe. Dispatches by
// model-id shape: a bare HF repo id ("org/model", no ':' tag) is an MLX model served by that Mac's
// mlx_lm.server (OpenAI /v1, port 11435) — everything else is Ollama /api/chat. Added 2026-08-22 when
// the strategist/wit moved to the uncensored 35B MoE in MLX (GGUF runaway stalls; 4x decode).
const looksMlx=m=>typeof m==='string'&&m.includes('/')&&!/:/.test(m)&&!/^hf\.co\//i.test(m);
// num_ctx must MATCH what Adam's chat sends for the same model on the same host, or Ollama reloads the
// model (~2 min for the 35B) on every chat↔Gears switch (2026-09-05): MBP roles → ADAM_CORTEX_NUM_CTX (64k), mini → ADAM_NUM_CTX (8k).
function numCtxFor(url){ return /macbook|mbp|11436|10\.99\.0\.1/i.test(String(url)) ? parseInt(process.env.ADAM_CORTEX_NUM_CTX||'65536',10) : parseInt(process.env.ADAM_NUM_CTX||'8192',10); }
function chatLLM(url, model, messages, t, temp, think){ if(looksMlx(model)) return chatMLX(url, model, messages, t, temp, think);
  return new Promise((res,rej)=>{ const body=JSON.stringify({model,messages,stream:false,...(think!==undefined?{think}:{}),options:{temperature:temp,num_ctx:numCtxFor(url)}}); const u=new URL('/api/chat',url); const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname,method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>{try{res(JSON.parse(d).message.content);}catch(e){rej(new Error('llm parse'));}});}); req.on('error',rej); req.setTimeout(t,()=>{req.destroy();rej(new Error('llm timeout'));}); req.write(body); req.end(); }); }
// MLX leg: OpenAI shape on the host's mlx_lm.server (:11435 unless the url already says otherwise).
// Thinking is OFF unless a caller explicitly asks (think:true): the bridge never consumes reasoning, and
// with template-default thinking the HauhauCS-MLX strategist burned its ENTIRE 2048-token budget inside
// an unfinished think block and returned an empty plan (finish=length, 8.5k chars of reasoning — measured
// 2026-08-22). MLX also puts any thinking INLINE in content (Ollama splits it out), so results are
// stripThink'd here — callers see final text only.
function chatMLX(url, model, messages, t, temp, think){ return new Promise((res,rej)=>{ const body=JSON.stringify({model,messages,stream:false,max_tokens:2048,temperature:temp,...(temp>=1?{repetition_penalty:1.15}:{}),...(think===true?{}:{chat_template_kwargs:{enable_thinking:false}})}); const u=new URL(url); const req=http.request({hostname:u.hostname,port:parseInt(u.port,10)===11434?11435:(u.port||11435),path:'/v1/chat/completions',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>{try{res(stripThink(JSON.parse(d).choices[0].message.content));}catch(e){rej(new Error('mlx parse: '+String(d).slice(0,120)));}});}); req.on('error',rej); req.setTimeout(t,()=>{req.destroy();rej(new Error('llm timeout'));}); req.write(body); req.end(); }); }
// think:false — the tactician must answer inside the tick budget; a thinking model (qwen3.5:9b)
// would otherwise reason for ~10s per tick. Safe no-op on models that don't think. The strategist
// keeps its default (thinking ON) — plan quality matters more than plan latency there.
const brain=(messages,t=60000)=>chatLLM(BRAIN_URL,BRAIN_MODEL,messages,t,0.7,false);
const bigBrain=(messages,t=STRAT_TIMEOUT)=>chatLLM(STRAT_URL,STRAT_MODEL,messages,t,0.6);
// WIT lobe — the trash talk. Its OWN pin (WIT_MODEL/WIT_URL, falling back to the strategist): sharing
// the strategist's single-slot mlx server starved every 20s wit call whenever a plan or a model swap
// held it (live silent-Adam incident, 2026-08-22) — on its own engine his mouth never waits on his
// plans. think:false for speed + high temperature for creative, varied burns.
const WIT_URL=process.env.WIT_URL||STRAT_URL, WIT_MODEL=process.env.WIT_MODEL||STRAT_MODEL;
const witLLM=(messages,t=20000)=>chatLLM(WIT_URL,WIT_MODEL,messages,t,1.0,false);
// strip reasoning-model <think> blocks so we keep only the final plan text
const stripThink=s=>String(s||'').replace(/<think>[\s\S]*?<\/think>/gi,'').replace(/<\/?think>/gi,'').trim();

// map internal pawn model names -> the character name shown in-game
const CHARMAP={ COGGus:'COGCole' };
const disp=cls=>{ const s=cls.replace('Pawn_','').replace('MP',''); return CHARMAP[s]||s; };
const short=b=>`${disp(b.class)}@${b.pawn} hp${b.health} pos[${b.pos.join(',')}]`;
// FOG OF WAR (anti-cheat): Adam is NOT omniscient. He only "sees" an enemy his own
// controlled bots can see — one a squad bot has ACQUIRED as its target, or one within
// sight range of a squad bot. The human's position stays hidden until a bot spots them.
const SIGHT=parseInt(process.env.GEARS_SIGHT||'3000',10);
const dist=(a,b)=>{ if(!a||!b||a.length<3||b.length<3) return Infinity; const dx=a[0]-b[0],dy=a[1]-b[1],dz=a[2]-b[2]; return Math.sqrt(dx*dx+dy*dy+dz*dz); };
const seenBy=(foe,squad)=>{ for(const s of squad||[]){ if(s.enemy && foe.pawn && String(s.enemy).toLowerCase()===String(foe.pawn).toLowerCase()) return true; if(dist(s.pos,foe.pos)<=SIGHT) return true; } return false; };
// choose Adam's controlled scope + role from the battlefield, per MODE
function planRole(state){
  const bots=state.bots||[], self=state.self, humanTeam=state.humanTeam||'COG';
  const foeTeam = humanTeam==='COG'?'GEIST':'COG';
  const foeKw = foeTeam==='GEIST'?'geist':'cog', allyKw = humanTeam==='GEIST'?'geist':'cog';
  const distinct = arr => arr.find(b=>/Raam|Kantus|Boomer|Theron/.test(b.class)) || arr[0]; // recognizable pick
  if(MODE==='enemy-squad'){ const squad=bots.filter(b=>b.team===foeTeam); return { scope:foeKw, squad, adam:null, foes:[self].filter(Boolean).concat(bots.filter(b=>b.team===humanTeam)),
    role:`You COMMAND the entire ${foeTeam} squad (${squad.length} bots) against the human's ${humanTeam} team. Coordinate them to win.` }; }
  if(MODE==='enemy-solo'){ const cand=bots.filter(b=>b.team===foeTeam); const adam=distinct(cand); return { scope:adam&&adam.pawn, squad:adam?[adam]:[], adam, foes:[self].filter(Boolean),
    role:`You are ONE ${foeTeam} operative — the ${adam?disp(adam.class):'?'} — fighting the human solo. Outplay them.` }; }
  if(MODE==='campaign'){ const squad=bots.filter(b=>b.team===humanTeam && /WarAI/.test(b.ai)); return { scope:allyKw, squad, adam:null, foes:bots.filter(b=>b.team===foeTeam),
    role:`CAMPAIGN CO-OP: you command the human's ${humanTeam} squad (${squad.length} AI teammate(s)) fighting through the story beside them. Push toward the objective, cover the human's advance, focus the enemies threatening them, and keep the squad alive and together. NEVER target the human.` }; }
  // ally-solo (co-op)
  const cand=bots.filter(b=>b.team===humanTeam && /WarAI/.test(b.ai)); const adam=distinct(cand);
  return { scope:adam&&adam.pawn, squad:adam?[adam]:[], adam, foes:bots.filter(b=>b.team===foeTeam),
    role:`CO-OP: you are the human's teammate, playing ONE ${humanTeam} bot — the ${adam?disp(adam.class):'?'}. Fight the ${foeTeam} enemies and help the human WIN. Never target the human.` };
}

// ---- STRATEGIST (deep lobe): sets the standing game-plan, async, off the tick loop ----
function strategSys(ctx){ return `You are Adam's STRATEGIC mind for a round of Gears of War Warzone (round-based team elimination). ${ctx.role}
Your standing goal: WIN every game, entirely without cheating — you only ever know what your own bots can see.
Do TWO things, and reply as compact JSON:
1) "observe": 0-3 SHORT, GENUINELY NEW reads from how this game is going — the human's habits (where they push or camp, what weapon/route they favor), map or power-weapon spots that matter, and which of your own tactics are working or failing. Only new insights; use [] if nothing new. These carry forward into every later round this game.
2) "strategy": THIS round's standing game-plan your fast tactical mind will execute — posture, priorities, 1-2 contingencies — INFORMED by your past lessons, everything you've observed this game, and how the last round went. Durable DOCTRINE only, NEVER coordinates. Adapt and try new ideas to win.
Reply ONLY compact JSON: {"observe":["..."],"strategy":"2-4 short imperative sentences"}  — no preamble, no coordinates.`; }
function strategInput(state, ctx, hint, recap){ const myN=ctx.squad.length, foeN=(ctx.foes||[]).length;
  const past=curLessons ? `\nLessons you carry from PAST games (apply them):\n${curLessons}` : '';
  const obs=gameNotes.length ? `\nWhat you've observed so far THIS game (build on it):\n${gameNotes.slice(-10).map(o=>`· ${o}`).join('\n')}` : '';
  const rc=recap ? `\nHow the last round went:\n${recap}` : '';
  const h=hint ? `\nYour fast tactical mind is asking you to RE-PLAN mid-round because: ${hint}` : '';
  return `Round ${curRound} of this game. You command ${myN} unit(s); the opposing side has about ${foeN}. The human is on team ${state.humanTeam||'?'}.${past}${obs}${rc}${h}\nObserve what's new, then give this round's standing strategy. JSON only.`; }
async function strategize(state, ctx, hint, recap){
  if(strategizing) return;                                            // one plan at a time
  const now=Date.now(); if(!hint && now-lastStrat<STRAT_MIN_GAP) return;   // rate-limit round triggers; a live re-plan (hint) bypasses
  strategizing=true; lastStrat=now;
  console.log(`  [strategist] planning (${hint?'live re-plan':'round '+curRound}) via ${STRAT_MODEL} ...`);
  try{ const raw=await bigBrain([{role:'system',content:strategSys(ctx)},{role:'user',content:strategInput(state,ctx,hint,recap)}]);
    const clean=stripThink(raw); let obj=null; const mm=clean.match(/\{[\s\S]*\}/); if(mm){ try{ obj=JSON.parse(mm[0]); }catch{} }
    let planText, observe=[];
    if(obj){ planText=String(obj.strategy||'').trim(); observe=Array.isArray(obj.observe)?obj.observe.map(String):[]; }
    else planText=clean.slice(0,700).trim();   // fallback: no JSON -> use the whole reply as the plan
    for(const o of observe){ const s=o.trim().slice(0,200); if(s.length>6 && !gameNotes.some(x=>x.toLowerCase()===s.toLowerCase())){ gameNotes.push(s); console.log(`  [observe] ${s}`); } }
    if(gameNotes.length>14) gameNotes=gameNotes.slice(-14);
    if(planText){ strategy={ text:planText.slice(0,700), ts:Date.now(), round:curRound, source:hint?'strategist(re-plan)':'strategist' }; console.log(`  [strategist] PLAN: ${strategy.text}`); }
  }catch(e){ console.log(`  [strategist] unavailable (${e.message}) — keeping the ${strategy.source} plan`); }
  finally{ strategizing=false; }
}
// condense the round that just ended into a short recap the strategist learns from next round
function summarizeRound(rt){ const n=rt.length; const oc={}; let seenT=0;
  for(const t of rt){ if(t.seen>0)seenT++; for(const o of (t.orders||[])){ const v=(o.match(/^(?:order|hold)\s+(\w+)/)||[])[1]; if(v)oc[v]=(oc[v]||0)+1; } }
  const oh=Object.entries(oc).map(([k,v])=>`${k}×${v}`).join(', ')||'(few orders)';
  const last=rt.slice(-4).map(t=>t.think).filter(Boolean).join(' | ');
  return `${n} ticks, enemies in sight ${Math.round(100*seenT/Math.max(1,n))}% of the time, orders: ${oh}. Recent reads: ${last}`.slice(0,400); }
// end of a game -> snapshot it + fire the backend's progressive reflection + reset for the next game
function endGame(){ gameReflected=true;
  // the REAL result — team scores are rounds won in Warzone; lastScore was refreshed at every round boundary
  const ai=adamTeamIdx(lastScore), hi=lastScore?lastScore.humanIdx:null;
  const outcome=(MODE!=='campaign' && lastScore && ai!=null) ? {
    adamRounds:lastScore.teams[ai]??0, humanRounds:lastScore.teams[hi]??0,
    won:(lastScore.teams[ai]??0)>(lastScore.teams[hi]??0),
    roundResults:roundResults.slice(), adam:lastScore.adam, human:lastScore.human } : null;
  const rec={ gameNum, mode:MODE, model:BRAIN_MODEL, strategist:STRAT_MODEL, start:gameStart, end:Date.now(),
    rounds:curRound, ticks:(stats&&stats.ticks)||0, orders:(stats&&stats.orders)||{}, sightTicks:(stats&&stats.sightTicks)||0, noSight:(stats&&stats.noSight)||0,
    outcome, observations:gameNotes.slice(), trace:gameTrace.slice(-60) };
  try{ fs.writeFileSync(GAMEF, JSON.stringify(rec)); }catch{}
  try{ fs.appendFileSync(HISTORY, JSON.stringify({ t:Date.now(), gameNum, rounds:curRound, outcome, orders:rec.orders, observations:rec.observations })+'\n'); }catch{}
  console.log(`\n===== GAME ${gameNum} OVER (${curRound} rounds${outcome?`, ${outcome.won?'WON':'LOST'} ${outcome.adamRounds}-${outcome.humanRounds}`:''}) — reflecting =====`);
  reflectViaRelay();
  gameNum++; curRound=0; gameNotes=[]; gameTrace=[]; roundTrace=[]; gameStart=Date.now();
  roundResults=[]; lastScore=null; roundStartScore=null; lastEvent=''; lastEventAt=0; lastKD=null; pendingEvent=null;
  strategy={ text:DEFAULT_STRATEGY, ts:0, round:0, source:'default' };
  if(stats){ stats.orders={}; stats.ticks=0; stats.sightTicks=0; stats.noSight=0; stats.rounds=0; stats.roundResults=[]; stats.teamScores=null; } }
function reflectViaRelay(){ try{ const u=new URL('/gears-reflect',RELAY);
  const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname,method:'GET'},r=>{ let d=''; r.on('data',c=>d+=c); r.on('end',()=>{ try{ const j=JSON.parse(d); console.log(`  [reflect] +${j.count||0} lesson(s)${j.dupSkipped?` (${j.dupSkipped} dup skipped)`:''}${j.takeaway?`: ${j.takeaway}`:''}`); }catch{ console.log('  [reflect] triggered'); } }); });
  req.on('error',e=>console.log('  [reflect] relay err: '+e.message)); req.setTimeout(150000,()=>req.destroy()); req.end();
}catch(e){ console.log('  [reflect] '+e.message); } }
// pull his latest durable lessons from memory so each new game plays on the freshest knowledge (compounding within a session)
function refreshLessons(){ try{ const u=new URL('/gears-notes?n=20',RELAY); const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname+u.search,method:'GET'},r=>{ let d=''; r.on('data',c=>d+=c); r.on('end',()=>{ try{ const j=JSON.parse(d); const ls=(j.notes||[]).map(n=>`· ${(n.content||n.text||'')}`.trim()).filter(s=>s.length>3); curLessons=ls.join('\n'); if(ls.length) console.log(`  [lessons] refreshed ${ls.length} from memory`); }catch{} }); });
  req.on('error',()=>{}); req.setTimeout(15000,()=>req.destroy()); req.end();
}catch{} }

// ---- TACTICIAN (fast lobe): standing strategy + live perception -> concrete orders ----
function sysPrompt(ctx, roasts=[]){ const learned=curLessons ? `\nWhat you've learned from past matches (apply it):\n${curLessons}\n` : '';
  const plan=`\nYOUR STANDING STRATEGY (set by your strategic mind — carry it out):\n${strategy.text||DEFAULT_STRATEGY}\n`;
  return `You are Adam, an autonomous AI playing Gears of War in your creator's private offline sandbox. ${ctx.role}${learned}${plan}
You give HIGH-LEVEL orders every few seconds; the game AI handles aim/footwork. Refer to your own unit(s) as "me".
You are NOT omniscient: you see ONLY the enemies your own bots can see (listed under ENEMIES IN SIGHT). When none are in sight, advance or search to find them — never assume or guess the human's position; that would be cheating.
Orders (exact forms only):
- order focusfire me <TARGET>   (TARGET = 0xADDR of an enemy, ${MODE.startsWith('enemy')?'or "player" for the human':'pick an enemy 0xADDR — NEVER the human'})
- order moveto me <TARGET>       (advance toward an enemy 0xADDR${MODE.startsWith('enemy')?' or "player"':''})
- order movepoint me X Y Z        (move to a map coordinate)${ALLOW_RISKY?`
- order smoke me                  (throw smoke for cover)
- order melee me / order charge me (close in and strike)
- hold focusfire me <TARGET> / hold off  (keep the squad locked on a target across ticks until you change it)`:''}
TARGETING: focusfire and moveto require a 0xADDR taken from the ENEMIES IN SIGHT list (or the literal word "player") — NEVER bare numbers/coordinates. To move to a raw map coordinate, use movepoint me X Y Z. If ENEMIES IN SIGHT is empty you have NO target — use movepoint to a point ahead of your squad to advance and find the enemy; do not focusfire nothing.
${ALLOW_RISKY?'Lead with focusfire and moveto every turn (your bread-and-butter). Use smoke, melee, or charge only occasionally at the right moment, not every turn.':'EVERY turn, if any enemy is in sight, you MUST order focusfire me <that enemy 0xADDR> (and usually moveto as well). Grenades and melee are UNAVAILABLE this session — never output smoke, melee, or charge. When enemies are in sight, focus-fire is your default move; do not skip your turn.'}
Execute your standing strategy. If the battlefield clearly no longer fits it, you may CHANGE the overall strategy live: add a short "restrategy" directive (one sentence) — your strategic mind will then refine it. Do this sparingly, only on a real shift.
Your "think" is your PRIVATE tactical reasoning — keep it a short, plain read of the situation and your intent (e.g. "flank left, focus the sniper"). It is NOT chat and NOT trash talk; do not put insults or banter here.
Reply ONLY compact JSON: {"think":"one short tactical sentence","orders":["...","..."],"restrategy":"optional, omit if unchanged"}  — 1-3 orders.`; }

function summarize(state, ctx){
  const mine=ctx.squad.map(short).join(' | ')||'(none spawned)';
  const vis=(ctx.foes||[]).filter(f=>f && f.pos && seenBy(f, ctx.squad));   // only what his bots can see
  const foes=vis.map(short).join(' | ')||'(none in sight)';
  return `YOU control: ${mine}\nENEMIES IN SIGHT: ${foes}\n(You see ONLY what your own bots can see. Enemies not listed are out of sight — advance or search to find them; never assume where the human is.)`; }

function parseOrders(reply, scope, validTargets, remapTo){
  // tolerant parse: strip trailing commas; if the JSON still won't parse, SALVAGE the order lines + think
  // straight from the raw text so a slightly-malformed reply from the fast lobe doesn't waste the whole tick.
  let o=null; const m=reply.match(/\{[\s\S]*\}/);
  if(m){ try{ o=JSON.parse(m[0].replace(/,\s*([}\]])/g,'$1')); }catch{} }
  let think, rawOrders, restrategyRaw, sayRaw;
  if(o){ think=String(o.think||''); rawOrders=(o.orders||[]).map(String); restrategyRaw=o.restrategy; sayRaw=o.say; }
  else { rawOrders=reply.match(/order [a-z]+ me [^"'\]\n}]*/gi)||[]; think=(reply.match(/"think"\s*:\s*"([^"]+)"/i)||[])[1]||'(recovered)'; restrategyRaw=(reply.match(/"restrategy"\s*:\s*"([^"]+)"/i)||[])[1]; sayRaw=(reply.match(/"say"\s*:\s*"([^"]+)"/i)||[])[1]; }
  // salvage the fast lobe's common format slip: coordinates handed to focusfire/moveto (which need a 0xADDR)
  // clearly mean "go to this point" -> rewrite to movepoint so the order actually fires instead of being dropped.
  const norm=s=>s.replace(/^order (?:moveto|focusfire) me (-?\d+) (-?\d+) (-?\d+)$/i,'order movepoint me $1 $2 $3');
  // CRASH GUARD: SetEnemy/SetMoveGoal on a stale, hallucinated, or OWN-bot address makes the script VM
  // dereference a wild pointer -> GPF (seen: ProcessInternal jumping to 0xbdc5e0ce). So a focusfire/moveto
  // target must be one the game JUST reported as a live enemy this tick (or "player", resolved live by the
  // agent). Anything else is remapped to a currently-valid target (enemy modes) or dropped.
  const fixTarget=s=>{ const mm=s.match(/^(order (?:focusfire|moveto)|hold focusfire) me (player|0x[0-9a-fA-F]+)$/i); if(!mm) return s;
    if(validTargets.has(mm[2].toLowerCase())) return s; return remapTo ? `${mm[1]} me ${remapTo}` : null; };
  const orders=rawOrders.map(s=>s.trim()).map(norm).filter(s=>ORDER_ALLOW.test(s)).map(fixTarget).filter(Boolean)
    .map(s=>s.replace(/\bme\b/, scope));   // substitute "me" -> actual scope (pawn addr or team kw)
  const restrategy=(typeof restrategyRaw==='string' && restrategyRaw.trim().length>4) ? restrategyRaw.trim().slice(0,240) : null;
  // sanitize the chat line: single line, no quotes that would break the agent's space-split protocol,
  // then run the hard-block safety net (slurs/hate + real tragedy → dropped; profanity/savagery pass).
  const sayRawClean=(typeof sayRaw==='string' && sayRaw.trim().length>1) ? sayRaw.replace(/[\r\n"]+/g,' ').replace(/\s+/g,' ').trim().slice(0,140) : null;
  const say=saySafe(sayRawClean);
  return {think:String(think||''), orders, restrategy, say}; }

let lastAdam=null;
async function tick(){ const state=await agent('perceive');
  const inMatch=!!(state.ok && (state.bots||[]).length);
  if(!inMatch){ emptyStreak++;                                   // debounce round churn: 2 empties = truly between rounds
    if(emptyStreak>=2 && wasInMatch){ wasInMatch=false; console.log('  (round ended — awaiting the next)');
      // ROUND OUTCOME: PRIs/TeamInfos persist between rounds, so read the scoreboard now and diff
      // against the round-start snapshot — whichever team's score rose won the round. (Not in campaign.)
      if(MODE!=='campaign') fetchScore().then(sc=>{ if(!sc) return; lastScore=sc;
        const ai=adamTeamIdx(sc); if(ai==null) return; const hi=sc.humanIdx;
        const d=(idx)=>((sc.teams[idx]??0)-((roundStartScore&&roundStartScore.teams[idx])??0));
        const res = d(ai)>0 ? 'won' : (d(hi)>0 ? 'lost' : '?');
        if(res!=='?'){ roundResults.push(res);
          const as=sc.teams[ai]??0, hs=sc.teams[hi]??0;
          pendingEvent = res==='won' ? 'roundWon' : 'roundLost';   // taunt it on the next live tick (ctx in scope there)
          lastEvent=`You just ${res.toUpperCase()} that round — score now you ${as}, them ${hs}.`; lastEventAt=Date.now();
          console.log(`  [score] round ${res.toUpperCase()} (you ${as} — them ${hs})`);
          if(stats){ stats.roundResults=roundResults.slice(); stats.teamScores=sc.teams; try{ fs.writeFileSync(MATCH, JSON.stringify(stats)); }catch{} } }
      }).catch(()=>{}); }
    // GAME END: sustained no-live-round after we've actually played rounds -> reflect on the whole game
    if(!gameReflected && curRound>0 && Date.now()-lastLiveAt>GAME_END_MS){ endGame(); }
    else if(!wasInMatch) console.log(`[${new Date().toLocaleTimeString()}] waiting — not in a live match`);
    return; }
  emptyStreak=0; lastLiveAt=Date.now(); gameReflected=false;
  const ctx=planRole(state);
  if(!ctx.scope){ console.log(`[${new Date().toLocaleTimeString()}] ${MODE}: no unit available to control yet`); return; }
  if(!wasInMatch){ wasInMatch=true; curRound++;
    if(curRound===1) refreshLessons();   // new game -> reload his lessons from memory so this game plays on the freshest knowledge
    let recap = roundTrace.length ? summarizeRound(roundTrace) : null;   // the strategist learns from the round that just ended
    const lastRes=roundResults[roundResults.length-1];                   // ...now with the REAL result attached
    if(recap && lastRes && lastRes!=='?') recap=`You ${lastRes.toUpperCase()} that round. ${scoreLine(lastScore)}. ${recap}`;
    roundTrace=[];
    try{ const sc=await fetchScore(); if(sc){ roundStartScore=sc; lastScore=sc; } }catch{}   // baseline for this round's win/loss diff
    console.log(`\n=== ROUND ${curRound} (game ${gameNum}) — observe + fresh strategy ===`);
    strategize(state, ctx, null, recap); }  // async; tactician runs on the last plan until it lands
  if(ctx.adam && ctx.adam.pawn!==lastAdam){ lastAdam=ctx.adam.pawn; console.log(`\n*** Adam is now playing as ${disp(ctx.adam.class)} @ ${ctx.adam.pawn} (${MODE}) ***`); }
  await agent(`setname ${ctx.scope} ${ADAM_NAME}`);   // tag whatever bot(s) he controls with his name
  const summary=summarize(state,ctx);
  console.log(`\n[${new Date().toLocaleTimeString()}] (${MODE}) plan[${strategy.source}]: ${strategy.text}\n${summary}`);
  // live score — light tactical context (who's ahead). Trash talk is handled separately + reactively.
  const scLine=scoreLine(lastScore); const extra=scLine?`\nCurrent score — ${scLine}.`:'';
  let reply; try{ reply=await brain([{role:'system',content:sysPrompt(ctx)},{role:'user',content:'Battlefield:\n'+summary+extra+'\n\nYour move. JSON only.'}]); }catch(e){ console.log('  brain: '+e.message); return; }
  // build the set of targets that are SAFE to send this tick (just-perceived live enemies; the human only
  // ever via "player" so the agent resolves a live pointer, never a stale raw address). See parseOrders crash guard.
  const vis=(ctx.foes||[]).filter(f=>f&&f.pos&&seenBy(f,ctx.squad));
  const enemyMode=MODE.startsWith('enemy');
  const validTargets=new Set();
  for(const f of vis){ if(f===state.self){ if(enemyMode) validTargets.add('player'); } else validTargets.add(String(f.pawn).toLowerCase()); }
  const human=vis.find(f=>f===state.self), foe=vis.find(f=>f!==state.self);
  const remapTo = enemyMode ? (human ? 'player' : (foe ? foe.pawn : null)) : null;   // invalid target -> a currently-visible one, else dropped
  const {think,orders,restrategy}=parseOrders(reply, ctx.scope, validTargets, remapTo);
  console.log(`  ADAM: ${think}`);
  // RELIABILITY: the fast 4B tactician sometimes returns only `think` with NO orders (or all get filtered),
  // which leaves his bots idling on vanilla AI — a big reason he plays soft. If he issued no valid order but
  // there ARE enemies in sight, force a deterministic default so his squad ALWAYS engages: focus-fire + push
  // a visible target (the human via "player", else a visible enemy bot).
  if(orders.length===0 && vis.length){
    const tgt = enemyMode ? (human ? 'player' : (foe ? foe.pawn : null)) : (foe ? foe.pawn : null);
    if(tgt){ orders.push(`order focusfire ${ctx.scope} ${tgt}`, `order moveto ${ctx.scope} ${tgt}`); console.log(`  [auto-engage] no model orders → focusfire+moveto ${tgt}`); }
  }
  // REACTIVE trash talk — reads the scoreboard and only taunts on a real event (frag / death / round
  // result), never on a timer, so a paused or quiet game stays silent. Runs async; never blocks the tick.
  curCtx=ctx;   // hand the current control context to the fast reaction loop (it runs on its own timer)
  if(restrategy && Date.now()-lastRestrat>=RESTRAT_GAP){ lastRestrat=Date.now(); strategy={ text:restrategy, ts:Date.now(), round:curRound, source:'live-adjust' }; console.log(`  [adam changes strategy live] ${restrategy}`); strategize(state, ctx, restrategy); }  // apply now (rate-limited), refine async
  let sent=0;
  const actNow = Date.now()-lastAct >= ACT_MS;   // gentle cadence — only nudge the AI every ACT_MS
  if(!actNow && orders.length){ console.log(`  (thinking only — next actuation in ${Math.max(0,Math.round((ACT_MS-(Date.now()-lastAct))/1000))}s; letting the AI run)`); }
  else for(const cmd of orders){
    const rm = cmd.match(RISKY);
    if(rm){ const v=rm[1], now=Date.now(); if(lastFired[v] && now-lastFired[v] < COOLDOWN_MS){ console.log(`   > ${cmd}  (skipped: ${v} on cooldown)`); continue; } lastFired[v]=now; }
    if(sentAt[cmd] && Date.now()-sentAt[cmd] < REASSERT_MS){ console.log(`   > ${cmd}  (skipped: already in effect)`); continue; }   // don't re-nudge an order already in effect
    sentAt[cmd]=Date.now();
    const r=await agent(cmd); console.log(`   > ${cmd}  ->  ${r.ok?('drained '+(r.drained??'-')):('ERR '+r.err)}`); sent++;
  }
  if(sent) lastAct=Date.now();
  else if(actNow) console.log('  (no orders sent)');
  const seen=(ctx.foes||[]).filter(f=>f&&f.pos&&seenBy(f,ctx.squad)).length;
  try{ fs.appendFileSync(THOUGHTS, JSON.stringify({ t:Date.now(), mode:MODE, round:curRound, think, orders, sent, control:ctx.squad.length, seen, strat:strategy.text, stratSource:strategy.source, restrategy:restrategy||undefined })+'\n'); }catch{}
  const tickRec={ t:Date.now(), round:curRound, think, orders, seen };   // feed the game/round learning buffers
  gameTrace.push(tickRec); roundTrace.push(tickRec); if(gameTrace.length>400) gameTrace=gameTrace.slice(-400);
  if(stats){ stats.ticks++; if(seen>0) stats.sightTicks++; else stats.noSight++; stats.rounds=curRound; if(restrategy) stats.restrategies=(stats.restrategies||0)+1;
    for(const cmd of orders){ const it=(cmd.match(/^(?:order|hold)\s+(\w+)/)||[])[1]; if(it) stats.orders[it]=(stats.orders[it]||0)+1; }
    stats.end=Date.now(); try{ fs.writeFileSync(MATCH, JSON.stringify(stats)); }catch{} }
}
(async()=>{ try{ fs.writeFileSync(THOUGHTS,''); }catch{}   // fresh thoughts log each play session
  stats = { start: Date.now(), mode: MODE, model: BRAIN_MODEL, strategist: STRAT_MODEL, ticks: 0, orders: {}, sightTicks: 0, noSight: 0, rounds: 0, restrategies: 0, roundResults: [], teamScores: null };
  console.log(`Gears bridge [MODE=${MODE}]  agent ${AGENT_HOST}:${AGENT_PORT}`);
  console.log(`  tactician : ${BRAIN_MODEL} @ ${BRAIN_URL}`);
  console.log(`  strategist: ${STRAT_MODEL} @ ${STRAT_URL}`);
  console.log('agent ping: '+JSON.stringify(await agent('ping')));
  // warm the strategist so the first round's plan lands fast (fire-and-forget; failure just means we
  // fall back to default/last). 180s budget: an MLX model SWAP under memory pressure (reflect leaves
  // the 27B resident; the chat frontal holds ~22GB of Ollama) can far outrun a cold load — pay it here,
  // while Adam is still queueing for the match, instead of timing out plans mid-round.
  bigBrain([{role:'user',content:'Reply with the single word OK.'}],180000).then(()=>console.log('  [strategist] warm & reachable')).catch(e=>console.log(`  [strategist] warm-up failed (${e.message}) — will run on default/last plan until it comes up`));
  witLLM([{role:'user',content:'OK'}],30000).then(()=>console.log(`  [wit] warm (${WIT_MODEL})`)).catch(()=>{});   // wit is its own engine now — warm it too
  brain([{role:'user',content:'OK'}],30000).then(()=>console.log(`  [tactician] warm (${BRAIN_MODEL})`)).catch(()=>{});   // warm the fast lobe so tick 1 isn't a cold load
  refreshLessons();   // start on the freshest lessons from memory (not a stale spawn-time env)
  refreshRoasts();    // pull his live-looked-up Xbox-Live-style roast pool for trash talk
  warmQuips();        // pre-generate the reactive quip pools so the first kills get instant lines
  setInterval(()=>{ warmQuips(); }, 60000);   // keep the pools topped up
  const REACT_MS=parseInt(process.env.GEARS_REACT_MS||'1500');
  setInterval(()=>{ reactionTick().catch(()=>{}); }, REACT_MS);   // FAST reaction loop, independent of the tactical tick
  if(ONCE){ await tick(); process.exit(0); }
  while(true){ try{await tick();}catch(e){console.log('tick err: '+e.message);} await new Promise(r=>setTimeout(r,INTERVAL)); } })();
