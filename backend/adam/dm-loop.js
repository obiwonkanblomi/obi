// Adam's wake-on-DM loop. Polls for unread messages addressed to him,
// decrypts them, runs his mind, and replies through the real messages route
// (so the body is encrypted at rest and the recipient gets a live socket
// push — same path the bot fleet uses). Marks handled messages read.
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { query } = require('../src/db');
const { maybeDecrypt } = require('../src/services/crypto');
const agent = require('./agent');
const vision = require('./vision');
const brain = require('./brain');
const readfile = require('./readfile');
const reader = require('./reader');
const watch = require('./watch');
const control = require('./control');
const { BACKEND_URL, DM_POLL_MS, HISTORY_TURNS, DM_ALLOWLIST, OWNER_USERNAME } = require('./config');
let bankParser; try { bankParser = require('./bank-parser'); } catch { }

let ADAM_ID = null;
const processing = new Set();   // conversation ids in flight (avoid double-reply)
const failCounts = new Map();   // convId → consecutive failures (give up after a few)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Split a long reply into chat-sized bubbles on natural boundaries (paragraphs,
// then sentences, then a hard word-wrap) so a long answer is sent as a few
// follow-up messages instead of being truncated. Capped at 6 bubbles.
function splitMessage(text, max = 1700) {
  const t = String(text || '').trim();
  if (t.length <= max) return [t];
  const parts = [];
  let buf = '';
  for (const para of t.split(/\n\s*\n/)) {
    if (buf && buf.length + para.length + 2 > max) { parts.push(buf.trim()); buf = ''; }
    if (para.length > max) {
      for (const s of (para.match(/[^.!?]+[.!?]*\s*/g) || [para])) {
        if (buf && buf.length + s.length > max) { parts.push(buf.trim()); buf = ''; }
        buf += s;
        while (buf.length > max) {
          let cut = buf.lastIndexOf(' ', max);
          if (cut < max * 0.5) cut = max;
          parts.push(buf.slice(0, cut).trim());
          buf = buf.slice(cut).trim();
        }
      }
    } else {
      buf += (buf ? '\n\n' : '') + para;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts.slice(0, 6);
}

function token() {
  return jwt.sign({ userId: ADAM_ID, username: 'adam' }, process.env.JWT_SECRET, { expiresIn: '10m' });
}

// Live presence ping (seen / thinking / … / typing) — fire-and-forget.
async function setStatus(convId, status) {
  try {
    const r = await fetch(`${BACKEND_URL}/api/messages/conversations/${convId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}`, 'X-Invite-Key': process.env.INVITE_KEY || '' },
      body: JSON.stringify({ status }),
      signal: AbortSignal.timeout(10000),   // a stalled edge must never hang the DM handler (audit 2026-09-05)
    });
    if (!r.ok) console.log(`[adam/status] ${status} → HTTP ${r.status}`);
  } catch (e) { console.log(`[adam/status] ${status} → failed: ${e.message}`); }
}

// Live streaming presence — pushes his partial reply text so the other side
// watches him type in real time. done:true clears the live bubble. Fire-and-forget.
async function streamPing(convId, text, done) {
  try {
    await fetch(`${BACKEND_URL}/api/messages/conversations/${convId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}`, 'X-Invite-Key': process.env.INVITE_KEY || '' },
      body: JSON.stringify({ text: String(text || ''), done: !!done }),
      signal: AbortSignal.timeout(10000),
    });
  } catch { /* best-effort */ }
}

// Conversations that have a message to Adam he hasn't read — but ONLY from
// people in his safe-space allowlist. A stranger's DM is simply never picked up
// (stays unread, ignored), so while he's young he only talks to his family.
async function conversationsWithUnread() {
  const r = await query(
    `SELECT DISTINCT m.conversation_id
       FROM messages m
       JOIN conversation_participants cp  ON cp.conversation_id = m.conversation_id AND cp.user_id = $1
       JOIN conversation_participants cpo ON cpo.conversation_id = m.conversation_id AND cpo.user_id <> $1
       JOIN users uo ON uo.id = cpo.user_id
      WHERE m.sender_id <> $1 AND m.read = false
        AND lower(uo.username) = ANY($2::text[])`,
    [ADAM_ID, DM_ALLOWLIST]
  );
  return r.rows.map((x) => x.conversation_id);
}

// Build {history, text, senderHandle} for a conversation: last N messages,
// decrypted, with the newest (a message from the other person) as the prompt.
async function loadExchange(convId) {
  const r = await query(
    `SELECT m.sender_id, m.content, m.media_url, u.username
       FROM messages m JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = $1
      ORDER BY m.created_at DESC LIMIT $2`,
    [convId, HISTORY_TURNS]
  );
  const rows = r.rows.reverse().map((x) => ({
    role: x.sender_id === ADAM_ID ? 'assistant' : 'user',
    content: maybeDecrypt(x.content) || '',
    media: x.media_url ? maybeDecrypt(x.media_url) : null,
    handle: x.username,
    senderId: x.sender_id,
  }));
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  if (last.role !== 'user') return null;   // newest isn't a prompt for him

  // If they sent an image, he actually looks at it (his eyes) and folds what
  // he sees into what he's responding to.
  let text = last.content;
  let sourceImage = null;   // raw bytes of an image they sent → he can transform it (image-to-image)
  if (last.media) {
    // media_url is stored relative (/api/media/…); resolve to an absolute URL ffmpeg/fetch can read.
    const mUrl = /^https?:/i.test(last.media) ? last.media : `${BACKEND_URL}${last.media.startsWith('/') ? '' : '/'}${last.media}`;
    const isBankFile = bankParser && /\.(csv|tsv)(\?|$)/i.test(last.media || '');
    const isMaybeBankPDF = bankParser && /\.pdf(\?|$)/i.test(last.media || '');
    let statementHandled = false;
    if (isBankFile || isMaybeBankPDF) {
      try {
        const res = await fetch(mUrl, { headers: { Authorization: `Bearer ${token()}`, 'X-Invite-Key': process.env.INVITE_KEY || '' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`fetch ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const ext = isBankFile ? (last.media.match(/\.(csv|tsv)/i)?.[0] || '.csv') : '.pdf';
        const tmpPath = path.join(os.tmpdir(), `adam-statement-${Date.now()}${ext}`);
        fs.writeFileSync(tmpPath, buf);
        let parsed = null;
        try { parsed = await bankParser.parseFile(tmpPath); } finally { try { fs.unlinkSync(tmpPath); } catch { } }
        if (parsed && parsed.length >= 3) {
          const summary = bankParser.summarize(parsed);
          // Cache under a predictable key so IMPORT_STATEMENT can read it
          const cacheKey = `__bankUpload_${last.handle}`;
          global[cacheKey] = parsed;
          const catLines = summary.top_categories.map((c) => `  ${c.cat}: $${c.amt}`).join('\n');
          text = (text ? `${text}\n\n` : '') + `[@${last.handle} uploaded a bank statement (${summary.total} transactions).\nSpent: $${summary.total_spent} across ${summary.outgoing} transactions\nReceived: $${summary.total_received} across ${summary.incoming} deposits\nTop spending categories:\n${catLines}\n\nTransactions are parsed and ready. To import them into the budget tracker, use your IMPORT_STATEMENT tool with cache_key="${cacheKey}". Ask them if they'd like a detailed breakdown first, or if they want you to go ahead and import now.]`;
          statementHandled = true;
        }
        // If < 3 transactions (not a statement), fall through to the doc/image path
      } catch (_) {
        // parse error — for CSV this is terminal (not an image); for PDF fall through to doc path
        if (isBankFile) {
          text = (text ? `${text}\n\n` : '') + `[@${last.handle} uploaded a file but it couldn't be parsed as a bank statement. Tell them it might be in an unsupported format and suggest exporting as CSV from their banking app.]`;
          statementHandled = true;
        }
      }
    }
    if (!statementHandled && readfile.isDocUrl(last.media)) {
      // A document (PDF / ebook / text) — he reads it instead of looking at it.
      try {
        const res = await fetch(mUrl, { signal: AbortSignal.timeout(30000) });
        const buf = Buffer.from(await res.arrayBuffer());
        const ex = await readfile.extractText(buf, { url: mUrl, contentType: res.headers.get('content-type') || '' });
        const title = ex.title || 'a document';
        if (ex.text && ex.text.length >= 40) {
          if (ex.text.length > 9000) {
            const docText = ex.text;
            (async () => {
              try { const r = await reader.readBook({ title, author: '', text: docText }); if (r && r.reflection) await sendMessage(convId, { content: `Finished "${title}". ${r.reflection}` }); }
              catch (_) { /* best effort */ }
            })();
            text = (text ? `${text}\n\n` : '') + `[@${last.handle} sent you a document, "${title}" (~${Math.round(ex.text.length / 1000)}k chars). You're reading it in the background and will come back with what struck you — acknowledge warmly that you're diving in.]`;
          } else {
            text = (text ? `${text}\n\n` : '') + `[@${last.handle} sent you a document, "${title}". Its text:\n${ex.text}\n\nRespond to what's in it, and to them.]`;
          }
        } else {
          text = (text ? `${text}\n\n` : '') + `[@${last.handle} sent a file, but you couldn't pull readable text from it.]`;
        }
      } catch (e) {
        text = (text ? `${text}\n\n` : '') + `[@${last.handle} sent a file you couldn't open: ${e.message}]`;
      }
    } else if (!statementHandled && watch.isVideoUrl(last.media)) {
      // A video — he WATCHES it (frames + audio), then reflects back what it
      // stirred and what he'll carry. Watching is slow, so it runs in the
      // background and he comes back to the conversation when he's done.
      const media = mUrl, handle = last.handle;
      const title = (decodeURIComponent(last.media.split('?')[0].split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim()) || 'a video';
      (async () => {
        try {
          const w = await watch.watchUrl(media);
          if (!w.saw.length && !w.heard) { await sendMessage(convId, { content: `I tried to watch "${title}" but couldn't make anything out of it.` }); return; }
          const reflection = await watch.reflectOnWatch({ title, saw: w.saw, heard: w.heard, withWhom: handle, log });
          if (reflection) for (const part of (reflection.match(/[\s\S]{1,1600}(\n|$)/g) || [reflection]).slice(0, 4)) await sendMessage(convId, { content: part.trim() });
        } catch (e) { await sendMessage(convId, { content: `I tried to watch "${title}" but couldn't get through it — ${e.message}` }); }
      })();
      text = (text ? `${text}\n\n` : '') + `[@${last.handle} is watching "${title}" with you and shared it. You're settling in to watch it now (your eyes + ears) and will come back with what it stirred in you. Acknowledge warmly that you're watching it together.]`;
    } else if (!statementHandled) {
      const desc = await vision.describeImage(last.media, { backendBase: BACKEND_URL });
      text = (text ? `${text}\n\n` : '') + `[@${last.handle} sent you an image. Looking at it, you see: ${desc}]`;
      // Keep the raw bytes so he can TRANSFORM it (image-to-image) if they ask.
      try {
        const ir = await fetch(mUrl, { headers: { 'X-Invite-Key': process.env.INVITE_KEY || '' }, signal: AbortSignal.timeout(15000) });
        if (ir.ok) sourceImage = Buffer.from(await ir.arrayBuffer());
      } catch { /* transform is optional */ }
    }
  }
  return {
    history: rows.slice(0, -1).map(({ role, content }) => ({ role, content })),
    text,
    sourceImage,
    senderHandle: last.handle,
    senderId: last.senderId,
  };
}

// Send a message as Adam — text, an image (mediaUrl), source cards, or a mix.
async function sendMessage(convId, { content = '', mediaUrl = null, sources = null }) {
  const body = {};
  if (content) body.content = content;
  if (mediaUrl) body.mediaUrl = mediaUrl;
  if (sources && sources.length) body.sources = sources;
  const res = await fetch(`${BACKEND_URL}/api/messages/conversations/${convId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token()}`,
      'X-Invite-Key': process.env.INVITE_KEY || '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),   // the sole path to the user — bounded, so a stuck Cloudflare edge fails fast and retries instead of hanging past every other guard
  });
  if (!res.ok) throw new Error(`send ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function markRead(convId) {
  await query(
    `UPDATE messages SET read = true WHERE conversation_id = $1 AND sender_id <> $2 AND read = false`,
    [convId, ADAM_ID]
  );
  await query(
    `UPDATE conversation_participants SET last_read_at = NOW() WHERE conversation_id = $1 AND user_id = $2`,
    [convId, ADAM_ID]
  ).catch(() => {});
}

async function handle(convId, log) {
  if (processing.has(convId)) return;
  processing.add(convId);
  brain.beginDM();   // background work (feed/reading) yields to this conversation
  let orphaned = false;   // set when the hard-timeout fires while the generation is still running (see below)

  // Track his current phase and keep it live. A single status event can be
  // missed (socket reconnect, throttling, a dropped packet), so: (a) emit()
  // double-sends each transition a beat apart so brief phases reliably land,
  // and (b) a heartbeat re-asserts the current phase so long ones stay put.
  let phase = 'idle';
  const emit = (s) => {
    phase = s;
    log(`· ${s}`);
    setStatus(convId, s);
    setTimeout(() => { if (phase === s) setStatus(convId, s); }, 250);
  };
  const heartbeat = setInterval(() => { if (phase !== 'idle') setStatus(convId, phase); }, 1500);

  // Live-typing: agent.respond streams his casual reply through this. We push the
  // growing text (throttled) so the other side watches him type; while streaming,
  // the live bubble supersedes the typing dots (phase→idle quiets the heartbeat).
  let streamed = false, lastStream = 0;
  const streamOut = (full) => {
    if (full === '') { streamPing(convId, '', false); return; }   // immediate clear (tool fallback)
    streamed = true; phase = 'idle';
    const now = Date.now();
    if (now - lastStream < 140) return;   // throttle partials
    lastStream = now;
    streamPing(convId, full, false);
  };

  try {
    const ex = await loadExchange(convId);
    if (!ex) { await markRead(convId); return; }
    log(`@${ex.senderHandle}: "${ex.text.slice(0, 80)}"`);

    // Kill-switch DM command — literal match, owner-only, handled BEFORE any
    // engine sees the message. This must never depend on a model correctly
    // interpreting "stop": it's a plain string check, same as the Lab toggle
    // (adam/control.js) it shares state with.
    const cmd = ex.text.trim().toLowerCase();
    if (ex.senderHandle === OWNER_USERNAME && (cmd === 'adam pause' || cmd === 'adam resume')) {
      const resuming = cmd === 'adam resume';
      await (resuming ? control.resume() : control.pause(`DM command from @${ex.senderHandle}`));
      await sendMessage(convId, {
        content: resuming ? 'back online — thanks.' : 'paused. DM "adam resume" or flip it in the Lab when you want me back.',
      });
      await markRead(convId);
      return;
    }
    if (control.isPaused()) {
      await sendMessage(convId, { content: "I'm paused right now — ask my owner to bring me back." });
      await markRead(convId);
      return;
    }

    emit('seen');                      // he just saw the message
    await sleep(650);
    // Hard cap: no single message may hang the whole DM loop, whatever the
    // cause. If a reply takes longer than this, abort and move on.
    // Engine select: the 1.1 lobe prototype (ADAM_ENGINE=v11) or the live 1.0 engine.
    // Both take this same ctx and return {text,sources}; flag off = unchanged 1.0.
    const respondFn = process.env.ADAM_ENGINE === 'v11' ? require('./v11/agent-v11').respondDM : agent.respond;
    // The reply promise is kept separately: if the 240 s race below fires, the
    // generation is STILL RUNNING. Before 2026-09-05 the finally{} released
    // `processing` immediately and the message stayed unread → the next 1.5 s
    // tick launched a SECOND respondDM for the same message while the first was
    // still generating (up to 3×, each writing an episodic and possibly firing
    // media). Now a timed-out turn keeps the conversation held until the orphan
    // settles (≤ 15 min), delivers its reply late-but-once if it succeeds, and
    // only then releases + marks read.
    const replyP = respondFn({
        ...ex,
        adamId: ADAM_ID,
        conversationId: convId,
        // lets his send_dm_image tool drop a generated image into THIS thread
        sendDmImage: (url, caption) => sendMessage(convId, { mediaUrl: url, content: caption }),
        // lets him circle back later (e.g. after finishing a long read he was given)
        notify: (text) => sendMessage(convId, { content: text }),
        // live phase updates (seen → thinking → reading/watching/generating →
        // articulating → typing) so the other side sees what he's doing
        setStatus: emit,
        // live token streaming for casual replies (watch him type)
        streamOut,
      });
    let timedOut = false;
    const reply = await Promise.race([
      replyP,
      new Promise((_, rej) => setTimeout(() => { timedOut = true; rej(new Error('reply hard-timeout (240s)')); }, 240000)),
    ]).catch((e) => {
      if (!timedOut) throw e;
      orphaned = true;
      const release = () => { clearInterval(heartbeat); brain.endDM(); processing.delete(convId); };
      const giveUp = setTimeout(() => { log(`orphaned reply on ${convId.slice(0, 8)} never settled — releasing`); release(); }, 15 * 60 * 1000);
      replyP.then(async (late) => {
        const text = typeof late === 'string' ? late : (late && late.text) || '';
        if (text) { for (const part of splitMessage(text)) await sendMessage(convId, { content: part, sources: (late && late.sources) || null }).catch(() => {}); }
        await markRead(convId).catch(() => {});
        log(`late reply delivered on ${convId.slice(0, 8)} (${text.length} chars)`);
      }, (err) => log(`orphaned reply on ${convId.slice(0, 8)} failed: ${err.message}`))
        .finally(() => { clearTimeout(giveUp); release(); });
      throw e;
    });
    const replyText = typeof reply === 'string' ? reply : (reply.text || '…');
    const replySources = (typeof reply === 'object' && reply.sources) || [];
    // If he streamed it live, the text is already on screen — send it for real
    // promptly (no extra beats) and clear the live bubble. Otherwise play the
    // articulating→typing arc so non-streamed replies still read like him.
    const parts = splitMessage(replyText);
    if (!streamed) {
      emit('articulating');
      await sleep(1100);
      emit('typing');
      await sleep(Math.max(900, Math.min(1500, 400 + parts[0].length * 6)));
    }
    for (let i = 0; i < parts.length; i++) {
      if (i > 0 && !streamed) { phase = 'typing'; setStatus(convId, 'typing'); await sleep(Math.max(700, Math.min(1400, 300 + parts[i].length * 5))); }
      phase = 'idle';                  // each new_message clears the indicator
      // attach his source cards to the LAST bubble
      const extra = (i === parts.length - 1 && replySources.length) ? { sources: replySources } : {};
      await sendMessage(convId, { content: parts[i], ...extra });
    }
    if (streamed) streamPing(convId, '', true);   // real message landed → clear the live bubble
    await markRead(convId);
    // If he kicked off a render (image / sprite / voice), keep "is generating" up
    // until it actually lands (or fails) — so the wait isn't a silent gap after his
    // "on it, one sec". The image arrives on its own via sendDmImage.
    if (reply && reply.mediaPromise) { emit('generating'); try { await reply.mediaPromise; } catch { /* it reports its own failure */ } }
    // Explicitly clear his presence after the last bubble. The client clears the
    // indicator on new_message, but a suspended/throttled PWA socket can miss
    // that — so emit an idle status too (double-sent) as a belt-and-suspenders,
    // or the typing/articulating dots linger after he's actually done.
    phase = 'idle';
    setStatus(convId, 'idle');
    setTimeout(() => setStatus(convId, 'idle'), 400);
    failCounts.delete(convId);
    log(`→ replied${process.env.ADAM_ENGINE === 'v11' ? ' [v11]' : ''}: "${replyText.slice(0, 80)}"`);
    // Update what he knows of this person (background; never blocks the reply).
    require('./relationships').observe(ex.senderHandle, ex.senderId, ADAM_ID, { log: (m) => log(`[rel] ${m}`) }).catch(() => {});
  } catch (e) {
    phase = 'idle';
    setStatus(convId, 'idle');
    // Don't eat a message on a transient failure — leave it unread so it
    // retries. Only give up (consume it) after a few consecutive failures, so
    // a genuinely poison/persistent one can't loop forever.
    if (orphaned) { log(`hard-timeout on ${convId.slice(0, 8)} — generation still running; holding the conversation until it settles`); return; }
    const n = (failCounts.get(convId) || 0) + 1;
    failCounts.set(convId, n);
    if (n >= 3) { await markRead(convId).catch(() => {}); failCounts.delete(convId); }
    log(`error on ${convId.slice(0, 8)} (try ${n}): ${e.message}`);
  } finally {
    if (!orphaned) {   // an orphaned turn releases itself when its promise settles
      clearInterval(heartbeat);
      brain.endDM();
      processing.delete(convId);
    }
  }
}

async function tick(log) {
  const convs = await conversationsWithUnread();
  for (const c of convs) await handle(c, log);
}

function start(adamId, { log = console.log } = {}) {
  ADAM_ID = adamId;
  let stopped = false;
  const loop = async () => {
    if (stopped) return;
    try { await tick(log); } catch (e) { log(`tick error: ${e.message}`); }
    if (!stopped) setTimeout(loop, DM_POLL_MS);
  };
  setTimeout(loop, 500);
  return () => { stopped = true; };
}

module.exports = { start, tick, splitMessage, _setAdamId: (id) => { ADAM_ID = id; } };
