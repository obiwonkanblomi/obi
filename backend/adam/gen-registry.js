// The image + video generation models Adam can use, WHICH MACHINE hosts each,
// and which is the default. Swappable from Mission Control like his lobes — the
// operator sets an `image_model` / `video_model` override (see ops.js) and
// comfy.js renders with the matching workflow ON THE MODEL'S HOST MACHINE.
//
// host: 'rig' = the RTX 5070 Ti's ComfyUI (CUDA, fast, FLUX Kontext + Wan);
//       'mbp' = the MacBook Pro's ComfyUI (Apple MPS, slower, schnell + SD).
// comfy.js maps host → endpoint (COMFY_RIG_URL vs COMFY_CORTEX_URL), so picking
// a model in Mission Control automatically routes gen to the machine that has
// it. Kept dependency-free so both comfy.js and ops.js can require it.

const IMAGE = [
  { key: 'kontext', label: 'FLUX.1 Kontext', host: 'rig', note: 'rig · big guns: top quality + instruction editing (~16s warm) — needs the rig on + approval' },
  { key: 'flux2',   label: 'FLUX.2 klein',   host: 'mbp', note: 'MacBook · 4-step, sharp — the everyday default' },
  { key: 'zimage',  label: 'Z-Image Turbo',  host: 'mbp', note: 'MacBook · 8-step realism' },
  { key: 'flux1',   label: 'FLUX.1 schnell', host: 'mbp', note: 'MacBook · 4-step, ~1-2 min' },
];
// (Instruction EDITING is per-host machinery, not a pickable model: Qwen-Image-
// Edit 2511 on the MacBook is the primary editor, the rig's Kontext is the
// big-guns option, the mini's rough img2img the last resort — see comfy.js
// generateImg2Img.)
const VIDEO = [
  { key: 'wan',         label: 'Wan 2.2 5B',  host: 'rig', note: 'rig · 720p, good quality' },
  { key: 'ltx',         label: 'LTX-Video',   host: 'mbp', note: 'MacBook · cinematic, slower' },
  { key: 'animatediff', label: 'AnimateDiff', host: 'mbp', note: 'MacBook · SD1.5, modest' },
];

// Which machine hosts a given model's files — the key to endpoint routing.
// Defaults to 'mbp' for an unknown key (the safe local machine).
function hostFor(key) {
  const m = [...IMAGE, ...VIDEO].find((x) => x.key === key);
  return (m && m.host) || 'mbp';
}

module.exports = {
  IMAGE,
  VIDEO,
  hostFor,
  // Mac-first by design (owner call 2026-08-23): the Macs are always-on, the
  // rig mostly isn't. flux2 klein is the best everyday MacBook generator; the
  // rig's Kontext/Wan are the opt-in big guns via a Mission Control pin.
  DEFAULT_IMAGE: process.env.ADAM_DEFAULT_IMAGE || 'flux2',
  DEFAULT_VIDEO: process.env.ADAM_DEFAULT_VIDEO || 'wan',
};
