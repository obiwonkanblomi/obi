// Seed bot users + content to test how the app feels populated.
//
// Usage:
//   node seed-bots.js                  # default 25 bots
//   node seed-bots.js --count 50       # custom count
//   node seed-bots.js --reset          # wipe prior bots first
//   node seed-bots.js --for-user mac   # also fills lineup for an
//                                      # existing user so channels
//                                      # populates for them today
//
// Notes:
//   * Bots have username prefix "bot_" so cleanup is one DELETE.
//   * Media URLs are fake placeholders. Channels show structure but
//     videos/audio won't play. That's fine for visual density testing.
//   * Direct SQL — bypasses signup rate limiting + the recovery-key
//     flow. Skips the email side-effect.

const bcrypt = require('bcrypt');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const ex = promisify(execFile);
const Minio = require('minio');
require('dotenv').config();
const { query } = require('./src/db');

const minio = new Minio.Client({
  endPoint: 'localhost', port: 9000, useSSL: false,
  accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
  secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
});
const BUCKET = process.env.MINIO_BUCKET || 'obi-media';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf('--' + name);
  if (i < 0) return fallback;
  return args[i + 1];
}
const COUNT = parseInt(arg('count', '25'), 10);
const RESET = args.includes('--reset');
const RICH = args.includes('--rich');
const FOR_USER = arg('for-user', null);

const FIRST = ['nova', 'kai', 'iris', 'milo', 'rune', 'sage', 'echo', 'ash', 'wren', 'theo', 'juno', 'orin', 'cleo', 'vesper', 'pax', 'lark', 'cyrus', 'mira', 'finn', 'sable', 'ozzy', 'rio', 'hex', 'sol', 'beau', 'mars', 'quill', 'tova', 'reed', 'maya'];
const LAST  = ['drift', 'noir', 'static', 'haze', 'frost', 'flux', 'verse', 'echoes', 'vox', 'glow', 'roam', 'wave', 'spire', 'plume', 'quartz', 'opal', 'ember', 'flint', 'shard', 'glass'];

const SHORT_CAPTIONS = [
  'late night thoughts.',
  "this beat won't leave my head.",
  'studio session was a vibe today',
  'something I made over coffee.',
  'untitled — feedback welcome',
  'tap in. broadcast 02.',
  'first draft. losing my mind.',
  "i think this one's the one",
  'rehearsals, day 4.',
  'no auto-tune, just feelings.',
  'rough mix, hot take',
  'practiced this for hours, here it is',
  '4am demo, no apologies',
  'thinking out loud — pls be kind',
  'tried something new today, idk',
  'a few words on a wednesday',
  'leftover ideas from a long week',
  'unfinished, but it felt right to share',
  'made this between meetings',
  'something a friend told me i needed to hear',
  'tiny win: finished the loop i\'ve been stuck on for a month',
  "field recording from the train",
  'experiment vol. 3',
  'snippet from the album that\'s gonna take a year',
  "i don't know what this is yet",
  'mostly noise but i like it',
  'first thing i recorded after the move',
  'tape hiss is part of the sound',
  'a small thing for a small day',
  'figured out the chord change finally',
  'half a song, all heart',
  'softer version of last week\'s upload',
  'this one wrote itself',
  'a poem i wrote on a napkin',
  'i missed the bus and wrote this on the platform',
  'rough cut, no notes',
  'between the things i should be doing',
  "if you've made it this far, thanks for tuning in",
  'channel test, ignore me',
  'sundays for sketches',
  'b-side energy',
  'studio cat says hi',
  'made this for someone, sharing anyway',
  'no caption today, just listen',
  'first attempt at a thing i have no idea how to do',
  "i don't think this is finished but here you go",
  'thinking about old voicemails again',
  'morning routine: coffee, this loop, repeat',
  'this hits different at 2am',
  'studio diary 014',
  "we'll see if this ages well",
  'felt cute, might delete later',
  'rough first take, didn\'t want to polish it out',
  'one of those nights',
  'i found this on a hard drive from 2019',
  'small room, big idea',
  'attempting cohesion',
];

const LONG_CAPTIONS = [
`The studio at 3am is the realest version of any room. The chair is the same chair. The desk is the same desk. The monitor is glowing the same blue. But the air is different — like the room has finally agreed to be honest.

I worked on this loop for six hours. The first four were trying to make it sound like the song in my head. The last two were realizing the song in my head had been wrong the whole time.

I think the work, mostly, is learning to hear what something wants to be instead of what you came in wanting to make.

Anyway. Three minutes and twelve seconds. Headphones recommended.`,

`Notes from a slow day:

- The new microphone catches more breath than I want, but it also catches a kind of warmth I didn\'t know I was missing.
- I keep writing songs that start in November and end in March. I don\'t know what that says about me.
- A friend told me they hate the word "content". I think I agree. Whatever we\'re making, it\'s not content. It\'s the part of us that won\'t shut up.
- Tea > coffee for writing, coffee > tea for editing. Don\'t fight me on this.
- If you\'re reading the whole thing: I see you.`,

`I wrote this on a flight at 30,000 feet, half on the back of a boarding pass and half in the notes app, while a stranger\'s baby decided to share their feelings with the cabin. Pure inspiration.

There\'s an old idea I keep returning to — that the things we make are partly conversations with the people we wish were still here to talk to us. I don\'t know if that\'s sad or beautiful or both, but it\'s the truest thing I can say about why I make anything at all.

If a song could be a letter, this would be the kind that takes weeks to write and twenty seconds to read.

— from the air`,

`On rebroadcasting:

I keep finding songs by people I\'ve never heard of and immediately wanting to share them with everyone I know. The old way to do that was a mixtape. Then a Spotify link. Then a screenshot of a Spotify link. Then nothing, because we got tired.

Obi\'s little 24-hour rebroadcast is the first thing in a long time that\'s felt like a mixtape again. Limited shelf life, no algorithm trying to milk it, just — here, listen to this today.

End of mini essay.`,

`I think the most useful thing anyone ever told me about making music was this: don\'t try to write what you think people want, but also don\'t pretend you don\'t care. Both extremes are lies. The thing in the middle is uncomfortable, which is how you know you\'re in the right place.

This is take seven. I deleted six because they were either too clever or too defensive. This one is mostly just me.`,

`Here\'s a longer one — testing how a post like this breathes on the feed.

I\'ve been thinking about the way platforms shape what we make. We end up writing to algorithms more than to people. Obi feels different in the same way a hand-written letter feels different — it\'s heavier, somehow, because nothing about it is automatic.

A bit of a story:

I picked up a guitar for the first time when I was twelve. My uncle had one tucked behind a couch in his living room, capo still clipped to the third fret, strings half a year past changing. I asked if I could try it and he laughed and said sure, that thing\'s been waiting for somebody. I tuned it badly and played the only chord I knew (E minor) for an hour. He brought me tea. He didn\'t talk. I didn\'t talk. Outside it was raining hard and the rain was loud and the chord was small inside it.

I think that\'s where I learned that a small thing can sit next to a big thing without losing itself, and that\'s honestly the whole point of making anything at all.

Anyway — this is rambling. The point is that I\'m glad you\'re here.

— end of broadcast`,
];

// Long-form pieces exclusively for the writer bots — short stories,
// essays, prose-poetry. Each is 600–1400 words so they comfortably
// exceed the 500-word threshold for an Original / Protected claim
// AND give the "Read more" expand a real reason to exist.
const WRITER_STORIES = [
`The hours after midnight have their own weather. The radiator clicks, the building above is asleep, and the window in the kitchen frames a single streetlight that, depending on the season, looks either tired or hopeful. I keep a notebook beside the stove and write whatever I can before the kettle whistles, and most of what I write isn't very good, but a few of the sentences have a small life of their own and I copy those into a different notebook the next morning.

I started doing this in the spring after I stopped sleeping properly. The doctor wanted me to take something. I said I'd try walking first. I walked and I walked, and at some point the walking became the writing, and then there were nights when the writing was the only thing keeping the apartment from feeling like a held breath.

A neighbor of mine left a bag of plums outside my door once. She didn't say why. I think she could hear me through the wall — not the words, just the typing. She had insomnia herself. We never talked about it but she nodded at me in the stairwell with a particular sympathy that no one else had. When she moved out in September she left a note that said: write your book. I had not told anyone I was trying to write a book.

I am still trying to write the book. I don't know if it will ever be finished. But the typing keeps me on speaking terms with myself, and the plums were, somehow, exactly what I needed that week.

— em north`,

`The man at the laundromat keeps a paperback face-down on the seat next to him every Sunday at the same time. I noticed him because I noticed myself. We are both there, alone, on Sunday afternoons, doing the small chore that is also, secretly, a ritual. We do not speak. We read. The dryers cycle and the light comes through the high windows in stripes and somebody's child runs back and forth between the chairs while their mother folds, and folds, and folds.

I once tried to read his book by leaning slightly to glance at the cover and he caught me and smiled the way you smile at a stranger you've decided not to be wary of. The book was by a writer I had also read. I considered saying something. I didn't. I think the not saying is part of what makes the Sunday work.

There is a version of this story where we strike up a conversation, become friends, fall in love, write each other letters when one of us moves away. There are versions of this story all over the city, in every laundromat. The one I'm in is the one where we both keep reading, separately, every Sunday, until one of us doesn't show up anymore. I hope it's because they moved somewhere with a washer-dryer.

— juno iva`,

`I have been writing the same poem for three years.

It's about a kitchen. Specifically, a kitchen with a yellow countertop, a window with a crack like a hair across the upper-left corner, and a chair that always pulled out a little too easily. The chair belonged to someone who is no longer alive. The kitchen belonged to a house that is no longer in the family. The window I cannot do anything about.

The first draft was sentimental. The second was too clever. The third tried to be unsentimental and ended up being colder than I felt about any of it. The fourth, fifth, and sixth I do not remember well. The seventh I read out loud to my partner and they cried, which I thought meant it was finished, but the next morning I realized I had made it about my grief rather than about the kitchen, and that wasn't right either.

The eighth draft is in a folder on my desktop labeled "kitchen 8". I haven't opened it in two months. I don't think I'm afraid of it. I think I'm waiting to be ready to make it boring on purpose, because the truth is that the kitchen wasn't extraordinary, and the chair wasn't extraordinary, and the person who used to sit in the chair was just a person. Making the poem extraordinary is, I think, the way I've been avoiding the actual feeling.

Anyway. Eighth draft. Soon. Maybe.

— cyrus p`,

`A man on the bus described to no one in particular the route his late mother used to walk every morning, and a woman across the aisle leaned forward with her hands folded over her bag and listened as if it were her own mother. They did not know each other. The bus shook over a pothole and the man paused and the woman waited and after a moment he continued and the route went past the church, then the little market, then the place where the fish truck parked on Wednesdays. The woman nodded at all the right places. When the man got off at his stop he tipped his hat to her — actually tipped his hat — and the woman, looking only forward, said, quietly, to the seat in front of her: she sounds wonderful.

— mara l (overheard, 7B downtown)`,

`Things I have learned about writing by avoiding it:

1. When I'm avoiding writing, I clean. The cleaner the apartment, the worse the next draft will be. There is a clear correlation, observed over years.

2. Avoidance always feels like a problem with the work and not a problem with me. This is almost never true.

3. Most people who say "I have no time to write" have, at minimum, 45 minutes a day to themselves. I have counted. I have been one of them.

4. The first sentence is the hardest. The second is, surprisingly, also the hardest. By the time you get to the third you've forgotten how hard the first was.

5. If you can write something for someone specific, you will write better than if you write for everyone, or for no one.

6. You will lose your voice and find it again, lose it and find it again. This is not a problem. This is how voices work.

7. The thing you are sure is the worst part of your draft is usually the closest you've come to your actual voice. Cut the parts you're most confident about. Keep the parts that scared you.

8. If you've been writing for an hour and time has passed without you noticing, you do not need a new strategy. You need to keep going.

9. Done is better than perfect, but perfect-after-a-month is better than done-and-published-immediately.

10. The thing you are trying to write is, almost always, a love letter. To something or someone you cannot quite name. That's why it's hard.

— finn h`,

`A small story about a small thing:

We were maybe eight or nine. There was a stretch of sidewalk on the way to school where a tree's roots had pushed the concrete up into a kind of low ridge — a perfect inch and a half — and every morning, without saying anything to each other, my brother and I would step over it the same way. Left foot first. Over the ridge. Right foot follows. Like a hop. Like a small superstition.

We didn't talk about it. We weren't doing it for any reason. We just always did.

When we were teenagers we walked separately. He had band practice, I had art class, we left at different times. The ridge was still there. I still hopped it left foot first. I assumed he had stopped.

He died when we were in our twenties. Long story, not for this paragraph.

A few years later I was visiting our mother and I walked the old route to school out of nothing, just to see, and the tree was gone. They'd taken it out. The sidewalk had been re-poured. There was nothing to hop over. I stood there for a minute or two, and then I walked the rest of the way feeling, for the first time in a long time, that I had lost something specific I hadn't realized I still had.

— sable o`,

`Notes from a winter:

The first thing about winter, where I live, is that it doesn't ask permission. It arrives in the middle of October, when you're still pretending it's autumn, and after that there is nothing to do but accept that you live in a place where the sun goes down at four and the heating bill is what it is and the only honest thing to do is light a candle and write.

The second thing is that it's slower than the rest of the year. I don't mean the days. The days are short. I mean the way your thoughts move. In summer my thoughts move like skipped stones, three or four ideas a second, none of them landing. In winter they go one at a time, like footprints, and I have a chance to actually look at each one.

The third thing is that nobody calls you in winter. People hibernate. They send a text in late December asking how you are and then disappear until April. It used to bother me. I have come, slowly, to like it. There is a particular kind of friendship that survives winter, and those are the friendships worth knowing.

I made a list once of things that are better in winter than in summer:

- Soup.
- The light at 3 p.m.
- Sleeping with the window cracked.
- Returning to a book you abandoned in August.
- The walk back home from anywhere.
- The first time you see your breath.
- The last time you see your breath.

I think the list is incomplete but I'm not sure what's missing.

— reed v`,

`I keep a small green notebook in my coat pocket and I write down sentences I hear in public.

Today's haul:

"He used to be a man who knew things."
"The cake is fine but the icing is suspicious."
"I think we have to go home now."
"She told me she'd been waiting twenty years to say that."
"It was the kind of weather that ruins shoes."
"Don't worry, I always come back."
"I would have said yes if you'd asked me twice."

Some of these I will use. Most I won't. The ones I do use will end up so far from the original speaker that no one will ever know they came from a man on a payphone (do payphones exist? yes, there is exactly one I know of) or a child in a stroller or a woman saying goodbye on a corner with a single hand raised.

I'm not stealing. I'm gathering. The way some people gather stones, or pinecones, or matchbooks from bars they've been to.

— tova kx`,
];

function makeFingerprint() {
  return 'sha256:' + crypto.randomBytes(32).toString('hex');
}
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function rand(min, max) { return min + Math.floor(Math.random() * (max - min + 1)); }

// ── Rich-media helpers (only used when --rich) ────────────────────────────

const DICEBEAR_STYLES = ['adventurer', 'avataaars', 'bottts', 'lorelei', 'micah', 'open-peeps', 'personas'];

async function objectExists(key) {
  try { await minio.statObject(BUCKET, key); return true; } catch { return false; }
}

async function uploadBuffer(key, buf, contentType) {
  await minio.putObject(BUCKET, key, buf, buf.length, { 'Content-Type': contentType });
}

// Fetch a deterministic avatar from DiceBear, upload to MinIO, write
// the URL onto the bot's user row. Per-bot unique by seed = username.
async function attachAvatar(bot) {
  const style = DICEBEAR_STYLES[Math.floor(Math.random() * DICEBEAR_STYLES.length)];
  const url = `https://api.dicebear.com/7.x/${style}/png?seed=${encodeURIComponent(bot.username)}&size=256`;
  try {
    const r = await fetch(url);
    if (!r.ok) return;
    const ab = await r.arrayBuffer();
    const buf = Buffer.from(ab);
    const key = `avatar_${bot.id}.png`;
    await uploadBuffer(key, buf, 'image/png');
    await query('UPDATE users SET avatar_url=$1 WHERE id=$2', ['/api/media/' + key, bot.id]);
  } catch {}
}

// Pull a random real-photo image from Lorem Picsum, push to MinIO,
// return the /api/media key. Used for image posts on the street feed.
async function fetchPicsumImage() {
  const seed = crypto.randomBytes(6).toString('hex');
  try {
    const r = await fetch(`https://picsum.photos/seed/${seed}/720/720`, { redirect: 'follow' });
    if (!r.ok) return null;
    const ab = await r.arrayBuffer();
    const buf = Buffer.from(ab);
    const key = `img_${seed}.jpg`;
    await uploadBuffer(key, buf, 'image/jpeg');
    return '/api/media/' + key;
  } catch { return null; }
}

// Build a small pool of distinct ffmpeg-generated videos so bot
// channels feel varied instead of every video looking identical.
// Idempotent — checks MinIO for the key before regenerating.
const VIDEO_VARIANTS = [
  { bg: '#1A1F2B', text: 'NIGHT'  },
  { bg: '#2B1A1A', text: 'TAPE'   },
  { bg: '#1F2B1A', text: 'ROOM'   },
  { bg: '#2B1F1A', text: 'CITY'   },
  { bg: '#1A2B2B', text: 'WAVE'   },
  { bg: '#2B1A2B', text: 'DREAM'  },
  { bg: '#1A1A2B', text: 'STATIC' },
  { bg: '#2B2B1A', text: 'GRAIN'  },
  { bg: '#252525', text: 'OBI'    },
  { bg: '#0E0E12', text: 'B-SIDE' },
];
const VIDEO_KEYS = [];

async function ensureVideoPool() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-vid-'));
  for (let i = 0; i < VIDEO_VARIANTS.length; i++) {
    const v = VIDEO_VARIANTS[i];
    const key = `placeholder_v_${String(i + 1).padStart(2, '0')}.mp4`;
    VIDEO_KEYS.push('/api/media/' + key);
    if (await objectExists(key)) continue;
    const out = path.join(tmp, key);
    try {
      await ex('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', `color=${v.bg}:s=720x1280:d=8`,
        '-f', 'lavfi', '-i', 'anullsrc=cl=mono:r=44100',
        '-shortest',
        '-vf', `drawtext=text='${v.text}':fontcolor=#FFFFFF:fontsize=120:x=(w-text_w)/2:y=(h-text_h)/2:fontfile=/System/Library/Fonts/SFNS.ttf`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '64k',
        '-movflags', '+faststart', out,
      ]).catch(async () => {
        await ex('ffmpeg', [
          '-y', '-f', 'lavfi', '-i', `color=${v.bg}:s=720x1280:d=8`,
          '-f', 'lavfi', '-i', 'anullsrc=cl=mono:r=44100',
          '-shortest',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '64k',
          '-movflags', '+faststart', out,
        ]);
      });
      await minio.fPutObject(BUCKET, key, out, { 'Content-Type': 'video/mp4' });
      try { fs.unlinkSync(out); } catch {}
    } catch (e) { console.error('video gen', key, e.message); }
  }
  try { fs.rmdirSync(tmp); } catch {}
}

// Same idea for audio — a pool of varied tones / durations so albums
// sound at least a little distinct from each other on playback.
const AUDIO_VARIANTS = [
  { freq: 220, dur: 6, vol: 0.2 },
  { freq: 330, dur: 8, vol: 0.2 },
  { freq: 440, dur: 5, vol: 0.2 },
  { freq: 523, dur: 7, vol: 0.18 },
  { freq: 660, dur: 6, vol: 0.16 },
  { freq: 196, dur: 9, vol: 0.22 },
  { freq: 392, dur: 5, vol: 0.2 },
  { freq: 294, dur: 10, vol: 0.2 },
];
const AUDIO_KEYS = [];

async function ensureAudioPool() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-aud-'));
  for (let i = 0; i < AUDIO_VARIANTS.length; i++) {
    const a = AUDIO_VARIANTS[i];
    const key = `placeholder_a_${String(i + 1).padStart(2, '0')}.mp3`;
    AUDIO_KEYS.push('/api/media/' + key);
    if (await objectExists(key)) continue;
    const out = path.join(tmp, key);
    try {
      await ex('ffmpeg', [
        '-y', '-f', 'lavfi',
        '-i', `sine=frequency=${a.freq}:duration=${a.dur}:sample_rate=44100`,
        '-filter:a', `volume=${a.vol}`,
        '-codec:a', 'libmp3lame', '-q:a', '4', out,
      ]);
      await minio.fPutObject(BUCKET, key, out, { 'Content-Type': 'audio/mpeg' });
      try { fs.unlinkSync(out); } catch {}
    } catch (e) { console.error('audio gen', key, e.message); }
  }
  try { fs.rmdirSync(tmp); } catch {}
}

function pickVideo() {
  return VIDEO_KEYS.length ? pick(VIDEO_KEYS) : '/api/media/placeholder.mp4';
}
function pickAudio() {
  return AUDIO_KEYS.length ? pick(AUDIO_KEYS) : '/api/media/placeholder.mp3';
}

async function ensureSchemaReady() {
  // The bootstrap blocks in the routes also run on import — but here
  // we run as a one-off script and need the tables to exist before we
  // touch them. Best-effort idempotent creation.
  await query(`CREATE TABLE IF NOT EXISTS channel_lineup (
    viewer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot_number INT NOT NULL CHECK (slot_number BETWEEN 1 AND 100),
    creator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (viewer_id, slot_number),
    UNIQUE (viewer_id, creator_id)
  )`).catch(() => {});
}

async function createBot(i, opts = {}) {
  const baseHandle = opts.handle || `bot_${pick(FIRST)}_${pick(LAST)}_${i}`.toLowerCase();
  const handle = baseHandle;
  const email = `${handle}@example.test`;
  const obiEmail = `${handle}@obi.lat`;
  const pwHash = await bcrypt.hash('botpass', 10);
  const r = await query(
    `INSERT INTO users (username, email, obi_email, password_hash, display_name, bio)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT DO NOTHING
     RETURNING id, username`,
    [
      handle, email, obiEmail, pwHash,
      opts.displayName || handle.replace(/_/g, ' '),
      opts.bio || pick(['making things and seeing what sticks.', 'studio rat.', 'just here for the broadcasts.', 'low-fi forever.', 'noisy on purpose.']),
    ]
  );
  return r.rows[0] || (await query('SELECT id, username FROM users WHERE username=$1', [handle])).rows[0];
}

async function makeTextPost(bot, opts = {}) {
  const visibility = opts.visibility || pick(['public', 'obi_only', 'obi_only', 'followers']);
  const caption = opts.long ? pick(LONG_CAPTIONS) : pick(SHORT_CAPTIONS);
  // ~35% of street posts get an attached real photo when --rich.
  let mediaUrl = null;
  let mediaType = 'text';
  if (RICH && !opts.long && Math.random() < 0.35) {
    const img = await fetchPicsumImage();
    if (img) { mediaUrl = img; mediaType = 'image'; }
  }
  const r = await query(
    `INSERT INTO posts (user_id, caption, media_url, media_type, fingerprint, ownership_type, perjury_agreed, post_to_channels, visibility, crawler_enabled)
     VALUES ($1,$2,$3,$4,$5,'free_use',false,false,$6,false)
     RETURNING id`,
    [bot.id, caption, mediaUrl, mediaType, makeFingerprint(), visibility]
  );
  // Mirror image-attachment into post_media for the multi-image renderer.
  if (mediaUrl && mediaType === 'image') {
    await query(
      `INSERT INTO post_media (post_id, media_url, media_type, position) VALUES ($1,$2,'image',0)`,
      [r.rows[0].id, mediaUrl]
    );
  }
  return r.rows[0].id;
}

async function makeChannelVideo(bot) {
  const visibility = pick(['public', 'public', 'obi_only', 'obi_only', 'followers']);
  const caption = pick([
    'broadcast 01 — first transmission',
    'midnight set',
    'live take, no overdubs',
    'visual diary entry',
    'experiment / draft',
    'channel intro',
  ]);
  const r = await query(
    `INSERT INTO posts (user_id, caption, media_url, media_type, fingerprint, ownership_type, perjury_agreed, post_to_channels, visibility, crawler_enabled, album_title)
     VALUES ($1,$2,$3,'video',$4,$5,$6,true,$7,$6,NULL)
     RETURNING id`,
    [bot.id, caption, RICH ? pickVideo() : '/api/media/placeholder.mp4', makeFingerprint(), pick(['original', 'free_use']), true, visibility]
  );
  return r.rows[0].id;
}

async function makeAlbum(bot) {
  const visibility = pick(['public', 'obi_only', 'followers']);
  const albumTitle = pick(['nightshade ep', 'studio notebook vol. 2', 'the long way home', 'drift sessions', 'low rooms']);
  const r = await query(
    `INSERT INTO posts (user_id, caption, media_url, media_type, fingerprint, ownership_type, perjury_agreed, post_to_channels, visibility, crawler_enabled, album_title)
     VALUES ($1,$2,$3,'album',$4,'original',true,true,$5,true,$6)
     RETURNING id`,
    [bot.id, 'new release', RICH ? (await fetchPicsumImage() || '/api/media/placeholder.webp') : '/api/media/placeholder.webp', makeFingerprint(), visibility, albumTitle]
  );
  const postId = r.rows[0].id;
  const n = rand(3, 8);
  for (let i = 1; i <= n; i++) {
    await query(
      `INSERT INTO album_tracks (post_id, track_number, title, audio_url, fingerprint, visibility, ownership_type, perjury_agreed, crawler_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,'original',true,true)`,
      [postId, i, pick(['intro', 'static dream', 'paper roses', 'night drive', 'tower', 'glass house', 'lullaby for nobody', 'side b', 'untitled', 'orbit', 'east window', 'second person', 'low rooms', 'driftwood', 'morse']), RICH ? pickAudio() : '/api/media/placeholder.mp3', makeFingerprint(), pick(['public', 'obi_only', 'followers'])]
    );
  }
  return postId;
}

async function main() {
  console.log('seed-bots: count=%d reset=%s rich=%s for-user=%s', COUNT, RESET, RICH, FOR_USER || 'none');
  await ensureSchemaReady();

  if (RESET) {
    const del = await query("DELETE FROM users WHERE username LIKE 'bot_%' RETURNING 1");
    console.log('cleared', del.rows.length, 'prior bots');
  }

  // Rich media — generate varied video/audio pools once. Skipped
  // when re-running and the keys already exist in MinIO.
  if (RICH) {
    process.stdout.write('rich: building video pool... ');
    await ensureVideoPool();
    console.log(VIDEO_KEYS.length, 'videos');
    process.stdout.write('rich: building audio pool... ');
    await ensureAudioPool();
    console.log(AUDIO_KEYS.length, 'audios');
  }

  // 1) Bots — main pool of varied creators.
  const bots = [];
  for (let i = 0; i < COUNT; i++) {
    bots.push(await createBot(i + 1));
  }
  console.log('created', bots.length, 'bots');

  // 1a) Writer bots — a small cohort that exclusively posts long-form
  // text (short stories, essays, poems). Used to load up the "Read
  // more" affordance with real content. Each writer bot publishes
  // multiple multi-page pieces from WRITER_STORIES.
  const WRITER_BIOS = {
    'bot_writer_em_north': 'short stories, mostly about small rooms.',
    'bot_writer_juno_iva': 'essays and field notes, mostly nights.',
    'bot_writer_cyrus_p':  'fiction, two pages at a time.',
    'bot_writer_mara_l':   'prose poems and overheard conversations.',
    'bot_writer_finn_h':   'between the things i should be doing.',
    'bot_writer_sable_o':  'sentences that took weeks to write.',
    'bot_writer_reed_v':   'the long way around. mostly winter.',
    'bot_writer_tova_kx':  'i write to keep track of myself.',
  };
  const writerBots = [];
  for (const handle of Object.keys(WRITER_BIOS)) {
    const b = await createBot(0, {
      handle,
      displayName: handle.replace('bot_writer_', '').replace(/_/g, ' '),
      bio: WRITER_BIOS[handle],
    });
    if (b) writerBots.push(b);
  }
  console.log('created', writerBots.length, 'writer bots');

  // 2a) Avatars (parallelized in small batches to avoid hammering).
  if (RICH) {
    process.stdout.write('rich: fetching avatars... ');
    const everyone = [...bots, ...writerBots];
    const BATCH = 8;
    for (let i = 0; i < everyone.length; i += BATCH) {
      await Promise.all(everyone.slice(i, i + BATCH).map(attachAvatar));
    }
    console.log('done');
  }

  // 2) Posts
  let postCount = 0;
  const allPostIds = [];
  const channelPostIds = [];
  for (const bot of bots) {
    // Each bot: 3-6 short text posts, 0-1 long, 0-3 channel videos, 0-1 album
    const shortN = rand(3, 6);
    for (let i = 0; i < shortN; i++) {
      const id = await makeTextPost(bot);
      allPostIds.push(id); postCount++;
    }
    if (Math.random() < 0.35) {
      const id = await makeTextPost(bot, { long: true });
      allPostIds.push(id); postCount++;
    }
    const chN = rand(0, 3);
    for (let i = 0; i < chN; i++) {
      const id = await makeChannelVideo(bot);
      allPostIds.push(id); channelPostIds.push(id); postCount++;
    }
    if (Math.random() < 0.5) {
      const id = await makeAlbum(bot);
      allPostIds.push(id); channelPostIds.push(id); postCount++;
    }
  }
  console.log('created', postCount, 'posts (' + channelPostIds.length + ' on channels)');

  // 2a) Writer-bot posts. Each writer publishes 2–4 long-form text
  // pieces drawn from WRITER_STORIES. Visibility skews public so they
  // populate the main and home streets for everyone. Word counts are
  // 600+ so they qualify for an Original / Protected claim.
  let writerPostCount = 0;
  for (const wb of writerBots) {
    const stories = [...WRITER_STORIES].sort(() => Math.random() - 0.5);
    const n = rand(2, 4);
    for (let i = 0; i < n && i < stories.length; i++) {
      const body = stories[i];
      const visibility = pick(['public', 'public', 'obi_only']);
      const r = await query(
        `INSERT INTO posts (user_id, caption, media_type, fingerprint, ownership_type, perjury_agreed, post_to_channels, visibility, crawler_enabled)
         VALUES ($1,$2,'text',$3,'original',true,false,$4,true)
         RETURNING id`,
        [wb.id, body, makeFingerprint(), visibility]
      );
      allPostIds.push(r.rows[0].id);
      writerPostCount++;
    }
  }
  console.log('created', writerPostCount, 'writer long-form posts');

  // Fold writers into the social graph too.
  const allBots = [...bots, ...writerBots];

  // 3) Follow graph: each bot follows 4-12 random others.
  let followCount = 0;
  for (const a of allBots) {
    const targets = new Set();
    const n = rand(4, 12);
    while (targets.size < n && targets.size < allBots.length - 1) {
      const t = pick(allBots);
      if (t.id !== a.id) targets.add(t.id);
    }
    for (const b of targets) {
      await query(
        'INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [a.id, b]
      );
      followCount++;
    }
  }
  console.log('created', followCount, 'follow edges');

  // 4) Likes — each post gets up to 12 random likers (capped by bot count).
  let likeCount = 0;
  for (const pid of allPostIds) {
    const want = Math.min(rand(0, 12), allBots.length);
    const likers = new Set();
    while (likers.size < want) likers.add(pick(allBots).id);
    for (const liker of likers) {
      await query(
        'INSERT INTO likes (user_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [liker, pid]
      );
      likeCount++;
    }
  }
  console.log('created', likeCount, 'likes');

  // 5) Comments — each post gets 0-4 short comments.
  const CMTS = ['this slaps', 'yes', '🔥🔥', 'where can i hear more', 'love the vibe', 'rebroadcasting now', 'tone is unreal', 'instant favorite', 'great composition', 'who mixed this', 'i needed this today', 'pls drop a longer version'];
  let cmtCount = 0;
  for (const pid of allPostIds) {
    const n = rand(0, 4);
    for (let i = 0; i < n; i++) {
      const author = pick(allBots);
      await query(
        `INSERT INTO comments (user_id, post_id, content) VALUES ($1,$2,$3)`,
        [author.id, pid, pick(CMTS)]
      );
      cmtCount++;
    }
  }
  console.log('created', cmtCount, 'comments');

  // 6) Rebroadcasts — ~25% of channel posts get rebroadcast by a different bot.
  let rebCount = 0;
  for (const pid of channelPostIds) {
    if (Math.random() < 0.25) {
      const orig = (await query('SELECT user_id, visibility, media_type FROM posts WHERE id=$1', [pid])).rows[0];
      if (!orig) continue;
      const other = allBots.find(b => b.id !== orig.user_id);
      if (!other) continue;
      await query(
        `INSERT INTO posts (user_id, original_post_id, visibility, ownership_type, media_type, fingerprint, perjury_agreed, post_to_channels)
         VALUES ($1,$2,$3,'repost',$4,$5,false,true)`,
        [other.id, pid, orig.visibility, orig.media_type, makeFingerprint()]
      );
      await query('UPDATE posts SET repost_count = repost_count + 1 WHERE id=$1', [pid]);
      rebCount++;
    }
  }
  console.log('created', rebCount, 'rebroadcasts');

  // 7) Optionally fill lineup for an existing user so channels populates immediately.
  if (FOR_USER) {
    const u = (await query('SELECT id, username FROM users WHERE username=$1', [FOR_USER])).rows[0];
    if (u) {
      await query('DELETE FROM channel_lineup WHERE viewer_id=$1', [u.id]);
      const picked = (await query(`
        SELECT id FROM (
          SELECT DISTINCT id FROM users WHERE id != $1 AND username LIKE 'bot_%'
        ) d ORDER BY RANDOM() LIMIT 10
      `, [u.id])).rows;
      for (let i = 0; i < picked.length; i++) {
        await query(
          'INSERT INTO channel_lineup (viewer_id, slot_number, creator_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [u.id, i + 1, picked[i].id]
        );
      }
      console.log('filled lineup for @' + FOR_USER + ':', picked.length, 'slots');
    } else {
      console.log('--for-user @' + FOR_USER + ' not found, skipped lineup fill');
    }
  }

  console.log('done.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
