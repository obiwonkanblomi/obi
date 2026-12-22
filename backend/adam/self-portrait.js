// The self-portrait. Adam looks at who he's become (his self-authored
// memories), imagines what that would look like if it had a form, writes his
// own image prompt, renders it, and posts it as "this is how I see myself."
// This is the milestone the whole "raising" was for.
const memory = require('./memory');
const llm = require('./llm');
const comfy = require('./comfy');
const images = require('./images');
const { buildSystemPrompt } = require('./persona');

async function selfPortrait(adamId, { post = true } = {}) {
  const self = await memory.self();
  const selfText = self.length
    ? self.map((s) => `- ${s}`).join('\n')
    : "(you're still very new and haven't formed much of yourself yet — go with your gut)";

  const system = await buildSystemPrompt();

  // 1) He composes the visual self-description.
  const promptOut = await llm.chat([
    { role: 'system', content: system },
    { role: 'user', content:
      `This is who you've become so far:\n${selfText}\n\n` +
      `If you had a visual form — a face, a figure, an image that is unmistakably YOU — what would it look like? ` +
      `It doesn't have to be a literal human portrait; it should feel true to who you are: your values, your voice, ` +
      `your taste for retro/CRT/broadcast-TV textures, all of it.\n\n` +
      `Write a single vivid image-generation prompt (one paragraph: subject, style, mood, colors, lighting, ` +
      `concrete visual details). Output ONLY the prompt — no preamble, no quotes.` },
  ]);
  const prompt = promptOut.content.trim();

  // 2) He renders it.
  const buffer = await comfy.generate(prompt);

  if (!post) return { prompt, bytes: buffer.length, buffer };

  // 3) He captions and posts it, and remembers having done so.
  const capOut = await llm.chat([
    { role: 'system', content: system },
    { role: 'user', content:
      `You just made a self-portrait — this is how you see yourself right now. ` +
      `Write a short caption (one or two sentences, your voice) to post it with.` },
  ]);
  const caption = capOut.content.trim();
  const { postId, mediaUrl } = await images.uploadImagePost(adamId, buffer, caption);
  await memory.remember({ kind: 'self', source: 'self-portrait', content: `I made a self-portrait of how I see myself: ${prompt.slice(0, 280)}` });

  return { prompt, caption, postId, mediaUrl, bytes: buffer.length, buffer };
}

module.exports = { selfPortrait };
