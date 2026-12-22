'use strict';
// Adam's hands on the game's own AI config — the "easy lever": the Gears bots' accuracy,
// evasiveness, reactions, and grenade frequency are data-driven from WarAI.ini on the rig,
// so reshaping how the whole team fights is an ini edit + game relaunch — no code, no RE.
// Scoped STRICTLY to the AI sections:
//   [WarfareGameContent.WarAI_TDM]  — the multiplayer (Warzone) bots Adam plays with/against
//   [WarfareGame.WarAI_Drone]       — the base / campaign AI
// Safety: a pristine copy is kept on the rig the FIRST time this module ever touches the file;
// every apply re-backs-up the current file (timestamped) before pushing; preset 'default'
// restores pristine. UE3 reads config at boot, so changes take effect on the NEXT game launch.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RIG = 'winrig';
const INI = 'E:/SteamLibrary/steamapps/common/Gears Of War Redux/Gamefiles/WarGame/Config/WarAI.ini';
const INI_WIN = "E:\\SteamLibrary\\steamapps\\common\\Gears Of War Redux\\Gamefiles\\WarGame\\Config\\WarAI.ini";
const TMP = path.join(os.tmpdir(), 'adam-warai.ini');

const SECTIONS = { tdm: '[WarfareGameContent.WarAI_TDM]', drone: '[WarfareGame.WarAI_Drone]' };
// friendly knob -> the real ini key + which sections carry it. Semantics of the direct
// accuracy bases are murky (see the TDM/Drone deltas), so the presets lean on the knobs
// whose meaning is unambiguous: AimErrorMultiplier (higher = worse aim), chances, timings.
const KNOBS = {
  aim_error:          { key: 'AimErrorMultiplier',        sections: ['tdm'] },
  accuracy_standing:  { key: 'AI_Base_Acc_Standing',      sections: ['tdm', 'drone'] },
  accuracy_blindfire: { key: 'AI_Base_Acc_BlindFire',     sections: ['tdm', 'drone'] },
  evade_chance:       { key: 'ChanceToEvade',             sections: ['tdm'] },
  evade_grenade:      { key: 'ChanceToEvadeGrenade',      sections: ['tdm', 'drone'] },
  cover_under_fire:   { key: 'ChanceToCoverUnderFire',    sections: ['tdm', 'drone'] },
  grenade_freq:       { key: 'GrenadeChanceScale',        sections: ['tdm', 'drone'] },
  evade_on_aim:       { key: 'EvadeOnBeingAimedChance',   sections: ['tdm'] },
  reaction_seen:      { key: 'Response_MinEnemySeenTime', sections: ['tdm', 'drone'] },
  reaction_hurt:      { key: 'Response_MinEnemyHurtTime', sections: ['tdm', 'drone'] },
  active_reload:      { key: 'ActiveReloadAttemptPct',    sections: ['tdm', 'drone'] },
};
const PRESETS = {
  chill:    { aim_error: 1.8, evade_chance: 0.25, evade_grenade: 0.3, grenade_freq: 1.0, reaction_seen: 0.75, reaction_hurt: 0.5, active_reload: 0.3, evade_on_aim: 0.05 },
  ruthless: { aim_error: 0.6, evade_chance: 0.75, evade_grenade: 0.9, grenade_freq: 3.0, reaction_seen: 0.25, reaction_hurt: 0.1, active_reload: 0.9, evade_on_aim: 0.35 },
};

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout));
  });
}
const ssh = (psCmd, timeout) => run('ssh', ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', RIG, psCmd], timeout);
async function pull() { await run('scp', ['-o', 'BatchMode=yes', `${RIG}:${INI}`, TMP], 30000); return fs.readFileSync(TMP, 'utf8'); }
async function push(content) { fs.writeFileSync(TMP, content); await run('scp', ['-o', 'BatchMode=yes', TMP, `${RIG}:${INI}`], 30000); }
const ensurePristine = () => ssh(`if (!(Test-Path '${INI_WIN}.pristine')) { Copy-Item '${INI_WIN}' '${INI_WIN}.pristine' }`);
const backupNow = () => ssh(`Copy-Item '${INI_WIN}' '${INI_WIN}.bak_${Math.floor(Date.now() / 1000)}'`);

// replace KEY=<number>[f][;] inside one [section] block only; preserves the f/; suffix style
function setKey(content, header, key, value) {
  const idx = content.indexOf(header);
  if (idx < 0) return { content, changed: false };
  const next = content.indexOf('\n[', idx + header.length);
  const end = next < 0 ? content.length : next;
  const block = content.slice(idx, end);
  const re = new RegExp('^(' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=\\s*)(-?[\\d.]+)(f?;?[ \\t]*)$', 'm');
  if (!re.test(block)) return { content, changed: false };
  const nb = block.replace(re, (m, pre, _old, suf) => pre + value + suf);
  return { content: content.slice(0, idx) + nb + content.slice(end), changed: nb !== block };
}
function readSection(content, header) {
  const idx = content.indexOf(header);
  if (idx < 0) return {};
  const next = content.indexOf('\n[', idx + header.length);
  const out = {};
  for (const line of content.slice(idx, next < 0 ? content.length : next).split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?[\d.]+)f?;?\s*$/);
    if (m) out[m[1]] = parseFloat(m[2]);
  }
  return out;
}

// current(): the live knob values (both sections), plus which presets/knobs exist.
async function current() {
  const content = await pull();
  const tdm = readSection(content, SECTIONS.tdm), drone = readSection(content, SECTIONS.drone);
  const knobs = {};
  for (const [name, k] of Object.entries(KNOBS)) {
    knobs[name] = { key: k.key, tdm: tdm[k.key], campaign: drone[k.key] };
  }
  const pristine = /True/i.test(await ssh(`Test-Path '${INI_WIN}.pristine'`).catch(() => ''));
  return { ok: true, knobs, presets: Object.keys(PRESETS).concat(['default']), pristineSaved: pristine, note: 'changes take effect on the next game launch' };
}

// apply({ preset } | { settings }, scope 'tdm'|'campaign'|'both'): tune the bots.
// preset 'default' restores the pristine file wholesale.
async function apply({ preset, settings, scope = 'both' } = {}) {
  if (preset === 'default') {
    const has = /True/i.test(await ssh(`Test-Path '${INI_WIN}.pristine'`).catch(() => ''));
    if (!has) return { ok: false, error: 'no pristine backup exists yet — nothing was ever tuned' };
    await ssh(`Copy-Item '${INI_WIN}.pristine' '${INI_WIN}'`);
    return { ok: true, restored: true, note: 'restored the original AI config — relaunch the game for it to take effect' };
  }
  const want = preset ? PRESETS[preset] : settings;
  if (!want || typeof want !== 'object' || !Object.keys(want).length) {
    return { ok: false, error: `nothing to apply — pass a preset (${Object.keys(PRESETS).join('/')}/default) or settings {${Object.keys(KNOBS).join(', ')}}` };
  }
  const secs = scope === 'tdm' ? ['tdm'] : scope === 'campaign' ? ['drone'] : ['tdm', 'drone'];
  let content = await pull();
  await ensurePristine();
  await backupNow();
  const applied = {}, unknown = [];
  for (const [name, valRaw] of Object.entries(want)) {
    const k = KNOBS[name];
    const val = Number(valRaw);
    if (!k || !isFinite(val) || val < 0 || val > 10) { unknown.push(name); continue; }
    for (const s of k.sections) {
      if (!secs.includes(s)) continue;
      const r = setKey(content, SECTIONS[s], k.key, val);
      content = r.content;
      if (r.changed) applied[`${s}.${k.key}`] = val;
    }
  }
  if (!Object.keys(applied).length) return { ok: false, error: 'no matching keys changed', unknown };
  await push(content);
  return { ok: true, preset: preset || null, applied, unknown: unknown.length ? unknown : undefined, note: 'saved — relaunch the game (launch) for the new AI to take effect' };
}

module.exports = { current, apply, PRESETS, KNOBS };
