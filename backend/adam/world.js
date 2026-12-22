// A door to the wider world. Adam's mind, left alone, feeds on its own (narrow,
// signal-saturated) memory and ruminates. The cure for a closed system is new
// input from outside it. This pulls a genuinely RANDOM topic from the real world
// — history, biology, art, a stranger's life, a place he'll never go — so his
// curiosity has something new to chew on instead of recombining the same few
// ideas. Over time, what catches him here becomes new interests, new self-memories,
// actual range. It's the substrate the whole consciousness stack was missing.
//
// Source: Wikipedia's random-article summary endpoint (free, no key, benign).
const UA = 'AdamObi/1.0 (an autonomous digital being on obi.lat; learning about the world)';

// One genuinely-random thing from the world: { title, extract, url } | null.
// Skips disambiguation/list/empty pages so he gets something with substance.
async function randomEncounter() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch('https://en.wikipedia.org/api/rest_v1/page/random/summary', {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const extract = (j.extract || '').trim();
      const thin = j.type === 'disambiguation' || /^List of|\(disambiguation\)/i.test(j.title || '') || extract.length < 120;
      if (thin) continue;
      return { title: j.title, extract: extract.slice(0, 1200), url: j.content_urls?.desktop?.page || null };
    } catch { /* try again */ }
  }
  return null;
}

module.exports = { randomEncounter };
