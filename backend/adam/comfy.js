// Adam's image + video generator. Two backends:
//   • Gen cortex — the MBP's always-on ComfyUI, running the SWAPPABLE models in
//     gen-registry.js (FLUX.2 klein / Z-Image / FLUX.1 for images; AnimateDiff
//     for video). Which one is live is an operator override (image_model /
//     video_model, honored via ops.js) — set from Mission Control. Preferred for
//     images when up; the ONLY backend for video.
//   • The mini's on-demand ComfyUI (SDXL Turbo) — the image FALLBACK when the
//     MBP is asleep. Launched on-demand and quit when idle.
const crypto = require('crypto');
const { spawn, exec } = require('child_process');
const {
  COMFY_URL, COMFY_MINI_URL, RELAY_BASE, COMFY_PYTHON, COMFY_DIR, COMFY_CKPT, COMFY_STEPS, COMFY_SIZE,
  COMFY_CORTEX_URL, COMFY_RIG_URL, COMFY_VIDEO_MM, COMFY_VIDEO_FRAMES, COMFY_VIDEO_FPS, COMFY_VIDEO_SIZE,
} = require('./config');
const reg = require('./gen-registry');
const ops = require('./ops');
const resources = require('./resources');
const rigStatus = require('./rig-status');
const rigGate = require('./rig-gate');
const rigConn = require('./rig-conn');

// Decide where a RIG-hosted render should actually run, handling a severed link
// and the owner's permission in one place. Instead of hard-failing when the rig
// is unavailable, Adam pivots: he asks to reconnect a merely-severed link, and
// falls back to a local render when the rig is off, busy, or he's told no.
//
// Returns { rig: true } → render on the rig (permission + reachability handled);
//         { rig: false } → the caller should use its local fallback.
// Always populates `meta` with { via, reason?, reconnected?, narrate? } so the
// tool layer can have Adam honestly say what he ended up doing.
async function resolveRigRender(reason, meta) {
  const d = await rigConn.diagnose();

  if (d.state === 'up') {
    // Endpoint is live — still gated by the owner's standing per-use Yes/No.
    const g = await rigGate.requestAccess(reason);
    if (!g.approved) {
      meta.via = 'fallback'; meta.reason = g.timedOut ? 'gate-timeout' : 'gate-denied';
      meta.narrate = g.timedOut
        ? "I didn't hear back about using the 5070 Ti, so I used my local fallback instead."
        : "you'd rather I not use the 5070 Ti, so I used my local fallback instead.";
      return { rig: false };
    }
    try { await assertRigFree(COMFY_RIG_URL); }
    catch (e) {
      meta.via = 'fallback'; meta.reason = 'rig-busy';
      meta.narrate = `the 5070 Ti is busy right now (${e.message}), so I used my local fallback instead.`;
      return { rig: false };
    }
    meta.via = 'rig';
    return { rig: true };
  }

  if (d.state === 'offline') {
    // The rig machine itself is unreachable (powered off / away) — no point asking.
    meta.via = 'fallback'; meta.reason = 'rig-offline';
    meta.narrate = "the 5070 Ti is powered off / unreachable right now, so I couldn't use it — I rendered on my local fallback instead.";
    return { rig: false };
  }

  // 'severed': the endpoint is down but the rig machine answers → ask to reconnect.
  // This one Yes/No both grants rig use AND authorizes the reconnect.
  const r = await rigGate.requestAccess(
    `The 5070 Ti render connection is DOWN. Reconnect to the rig and render there? `
    + `(No / no answer = I'll use my local fallback instead.) — ${String(reason).slice(0, 120)}`,
  );
  if (!r.approved) {
    meta.via = 'fallback'; meta.reason = r.timedOut ? 'reconnect-timeout' : 'reconnect-denied';
    meta.narrate = r.timedOut
      ? "the 5070 Ti connection was down and I didn't hear back about reconnecting it, so I used my local fallback."
      : "the 5070 Ti connection was down and you chose not to reconnect it, so I used my local fallback.";
    return { rig: false };
  }
  meta.reconnecting = true;
  const ok = await rigConn.reestablish({ log: (m) => console.log('[adam/rig-conn]', m) });
  if (!ok) {
    meta.via = 'fallback'; meta.reason = 'reconnect-failed';
    meta.narrate = "I tried to reconnect the 5070 Ti but it didn't come back up in time, so I used my local fallback.";
    return { rig: false };
  }
  try { await assertRigFree(COMFY_RIG_URL); } catch { /* just relaunched — treat as free */ }
  meta.via = 'rig'; meta.reconnected = true;
  meta.narrate = "the 5070 Ti connection was down — you okayed it, so I reconnected it and rendered on the rig.";
  return { rig: true };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IDLE_QUIT_MS = 10 * 60 * 1000;
const MAIN_PY = `${COMFY_DIR}/main.py`;
let idleTimer = null;
let launching = null;

async function up(url, ms = 2500) {
  try { const r = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(ms) }); return r.ok; }
  catch { return false; }
}
const cortexUp = () => (COMFY_CORTEX_URL ? up(COMFY_CORTEX_URL) : Promise.resolve(false));

// The ComfyUI endpoint that hosts a given model, by its machine (gen-registry):
// 'rig'-hosted models (Kontext, Wan) → the 5070 Ti; everything else → the
// MacBook's ComfyUI. This is what makes a Mission Control model swap move the
// render to the machine that actually has that model.
const urlForModel = (key) => (reg.hostFor(key) === 'rig' ? COMFY_RIG_URL : COMFY_CORTEX_URL);
const hostName = (key) => (reg.hostFor(key) === 'rig' ? 'rig' : 'MacBook');

// Gate before dispatching to the rig specifically — the rig has no memory
// eviction like the MBP does (it's dedicated hardware), so "reachable" was
// treated as "free" until now. This adds the actual busy check (GPU load /
// your manual reservation) so a render doesn't quietly contend with a game.
// A no-op for MBP/mini dispatches — only ever called when hostFor === 'rig'.
async function assertRigFree(url) {
  const rig = await rigStatus.isAvailable({ comfyUrl: url });
  if (!rig.available) throw new Error(`the rig's spoken for right now (${rig.reason}) — try again shortly, or I can use the MacBook instead if that model's available there`);
}

// Ask ComfyUI to unload its models + free memory (it otherwise keeps the last
// model resident for fast repeats — wasteful on the memory-tight MBP).
async function freeComfy(url) {
  try { await fetch(`${url}/free`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(15000) }); }
  catch { /* best-effort */ }
}

// --- mini on-demand server (the image fallback) ---
async function ensureMiniUp() {
  if (await up(COMFY_URL)) return;
  if (!launching) {
    launching = (async () => {
      const child = spawn(COMFY_PYTHON, [MAIN_PY, '--port', '8000'], { cwd: COMFY_DIR, detached: true, stdio: 'ignore' });
      child.unref();
      for (let i = 0; i < 60; i++) { await sleep(1000); if (await up(COMFY_URL)) return; }
      throw new Error("my image tools wouldn't start just now — try again in a moment");
    })().finally(() => { launching = null; });
  }
  await launching;
}
function armIdleQuit() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { exec(`pkill -f "${MAIN_PY}"`, () => {}); idleTimer = null; }, IDLE_QUIT_MS);
  if (idleTimer.unref) idleTimer.unref();
}

// ── Workflow graphs (ComfyUI API format), validated in the bake-off ──
function sdxlTurboWorkflow(prompt, negative, seed) {   // mini fallback
  return {
    4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: COMFY_CKPT } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: COMFY_SIZE, height: COMFY_SIZE, batch_size: 1 } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip: ['4', 1] } },
    3: { class_type: 'KSampler', inputs: { seed, steps: COMFY_STEPS, cfg: 1.0, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1.0, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam', images: ['8', 0] } },
  };
}
function flux2Workflow(prompt, _negative, seed) {   // FLUX.2 klein distilled (bf16)
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux-2-klein-4b.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b.safetensors', type: 'flux2' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    5: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    6: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['4', 0], negative: ['5', 0], cfg: 1 } },
    7: { class_type: 'Flux2Scheduler', inputs: { steps: 4, width: 1024, height: 1024 } },
    8: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    9: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    10: { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    11: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['9', 0], guider: ['6', 0], sampler: ['8', 0], sigmas: ['7', 0], latent_image: ['10', 0] } },
    12: { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['3', 0] } },
    13: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam', images: ['12', 0] } },
  };
}
function zimageWorkflow(prompt, _negative, seed) {   // Z-Image Turbo
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3.0 } },
    3: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b.safetensors', type: 'qwen_image' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['3', 0] } },
    5: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    6: { class_type: 'VAELoader', inputs: { vae_name: 'z_image_ae.safetensors' } },
    7: { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    8: { class_type: 'KSampler', inputs: { seed, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1, model: ['2', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['7', 0] } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['6', 0] } },
    10: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam', images: ['9', 0] } },
  };
}
function flux1Workflow(prompt, _negative, seed) {   // FLUX.1 schnell (all-in-one fp8)
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux1-schnell-fp8.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    3: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
    4: { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: { seed, steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam', images: ['6', 0] } },
  };
}
function animateDiffWorkflow(prompt, negative, seed) {   // cortex video → animated WEBP
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' } },
    2: { class_type: 'ADE_AnimateDiffLoaderGen1', inputs: { model: ['1', 0], model_name: COMFY_VIDEO_MM, beta_schedule: 'sqrt_linear (AnimateDiff)' } },
    3: { class_type: 'EmptyLatentImage', inputs: { width: COMFY_VIDEO_SIZE, height: COMFY_VIDEO_SIZE, batch_size: COMFY_VIDEO_FRAMES } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip: ['1', 1] } },
    6: { class_type: 'KSampler', inputs: { seed, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1.0, model: ['2', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['3', 0] } },
    7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    8: { class_type: 'SaveAnimatedWEBP', inputs: { images: ['7', 0], filename_prefix: 'adamvid', fps: COMFY_VIDEO_FPS, lossless: false, quality: 85, method: 'default' } },
  };
}

function ltxWorkflow(prompt, negative, seed) {   // cortex video → LTX-Video 0.9.5 (cinematic)
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ltx-video-2b-v0.9.5.safetensors' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 't5xxl_fp16.safetensors', type: 'ltxv' } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: negative || 'worst quality, blurry, jittery, distorted', clip: ['2', 0] } },
    5: { class_type: 'LTXVConditioning', inputs: { positive: ['3', 0], negative: ['4', 0], frame_rate: 25 } },
    6: { class_type: 'ModelSamplingLTXV', inputs: { model: ['1', 0], max_shift: 2.05, base_shift: 0.95 } },
    7: { class_type: 'EmptyLTXVLatentVideo', inputs: { width: 768, height: 512, length: 97, batch_size: 1 } },
    8: { class_type: 'LTXVScheduler', inputs: { steps: 20, max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1 } },
    9: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    10: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    11: { class_type: 'CFGGuider', inputs: { model: ['6', 0], positive: ['5', 0], negative: ['5', 1], cfg: 3.0 } },
    12: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['10', 0], guider: ['11', 0], sampler: ['9', 0], sigmas: ['8', 0], latent_image: ['7', 0] } },
    13: { class_type: 'VAEDecode', inputs: { samples: ['12', 0], vae: ['1', 2] } },
    14: { class_type: 'SaveAnimatedWEBP', inputs: { images: ['13', 0], filename_prefix: 'adamvid', fps: 24, lossless: false, quality: 85, method: 'default' } },
  };
}

// Wan 2.2 TI2V-5B on the CUDA rig — text-to-video (704x704, 49 frames ≈ 2s @ 24fps).
// UNET + umt5 CLIP + Wan VAE, ModelSamplingSD3 shift 8, uni_pc. Output = animated WEBP
// (renders inline like the other clips). ~1-3 min on the 5070 Ti (video is heavy).
function wanWorkflow(prompt, negative, seed) {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'wan2.2_ti2v_5B_fp16.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'wan2.2_vae.safetensors' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative || 'static, blurry, low quality, distorted, jittery', clip: ['2', 0] } },
    6: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8.0 } },
    7: { class_type: 'Wan22ImageToVideoLatent', inputs: { vae: ['3', 0], width: 704, height: 704, length: 49, batch_size: 1 } },
    8: { class_type: 'KSampler', inputs: { seed, steps: 20, cfg: 5, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1, model: ['6', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['7', 0] } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: { class_type: 'SaveAnimatedWEBP', inputs: { images: ['9', 0], filename_prefix: 'adamvid', fps: 24, lossless: false, quality: 85, method: 'default' } },
  };
}

// Image-to-image: take a source image the user sent, VAE-encode it, and denoise
// LESS than fully (denoise<1) so the composition survives while the prompt restyles
// it. SD1.5 (v1-5-pruned-emaonly, already on the cortex) is the classic controllable
// img2img model — denoise 0.4 = light restyle, 0.75 = strong reinterpretation.
function img2imgWorkflow(imageRef, prompt, negative, seed, denoise) {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' } },
    2: { class_type: 'LoadImage', inputs: { image: imageRef } },
    3: { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['1', 2] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip: ['1', 1] } },
    6: { class_type: 'KSampler', inputs: { seed, steps: 22, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['3', 0] } },
    7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    8: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam_i2i', images: ['7', 0] } },
  };
}

// Last-resort edit fallback on the MINI (SDXL-Turbo denoise img2img) — used only
// when the rig (Kontext) is unavailable AND the MacBook's SD1.5 is asleep too.
// Turbo is a few-step model, so cfg stays ~1; this reinterprets the whole frame
// toward the prompt (not a surgical Kontext edit) — the tool flags that honestly.
function sdxlTurboImg2ImgWorkflow(imageRef, prompt, negative, seed, denoise) {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: COMFY_CKPT } },
    2: { class_type: 'LoadImage', inputs: { image: imageRef } },
    3: { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['1', 2] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip: ['1', 1] } },
    6: { class_type: 'KSampler', inputs: { seed, steps: 8, cfg: 1.5, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['3', 0] } },
    7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    8: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam_i2i', images: ['7', 0] } },
  };
}

// FLUX.1 Kontext [dev] on the CUDA rig — text-to-image (empty latent). Split-file
// setup: UNET + dual CLIP (clip_l + t5xxl) + flux VAE. ~16s/1024px on the 5070 Ti.
// (Kontext also does instruction editing with a reference image — see kontextEdit.)
function kontextWorkflow(prompt, _negative, seed) {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev-kontext_fp8_scaled.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'DualCLIPLoader', inputs: { clip_name1: 'clip_l.safetensors', clip_name2: 't5xxl_fp8_e4m3fn.safetensors', type: 'flux' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    5: { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: 2.5 } },
    6: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    7: { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    8: { class_type: 'KSampler', inputs: { seed, steps: 20, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0] } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam', images: ['9', 0] } },
  };
}

// FLUX.1 Kontext INSTRUCTION EDITING — takes a source image (imageRef, already
// uploaded) + a plain-language instruction ("make his eyes glow red", "turn it into
// a watercolor", "add a wizard hat") and changes ONLY that, preserving everything
// else (unlike denoise img2img, which restyles the whole frame). FluxKontextImageScale
// → VAEEncode = the reference latent; ReferenceLatent injects it into the conditioning.
function kontextEditWorkflow(imageRef, instruction, seed) {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev-kontext_fp8_scaled.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'DualCLIPLoader', inputs: { clip_name1: 'clip_l.safetensors', clip_name2: 't5xxl_fp8_e4m3fn.safetensors', type: 'flux' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    4: { class_type: 'LoadImage', inputs: { image: imageRef } },
    5: { class_type: 'FluxKontextImageScale', inputs: { image: ['4', 0] } },
    6: { class_type: 'VAEEncode', inputs: { pixels: ['5', 0], vae: ['3', 0] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: instruction, clip: ['2', 0] } },
    8: { class_type: 'ReferenceLatent', inputs: { conditioning: ['7', 0], latent: ['6', 0] } },
    9: { class_type: 'FluxGuidance', inputs: { conditioning: ['8', 0], guidance: 2.5 } },
    10: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['7', 0] } },
    11: { class_type: 'KSampler', inputs: { seed, steps: 20, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['9', 0], negative: ['10', 0], latent_image: ['6', 0] } },
    12: { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['3', 0] } },
    13: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam_edit', images: ['12', 0] } },
  };
}

// Qwen-Image-Edit 2511 on the MacBook — PRECISE instruction editing, all-local.
// This is what makes the Macs (not the rig) Adam's primary edit engine (owner
// call 2026-08-23: the rig won't be on most of the time — Macs are the default,
// rig is the opt-in big guns). Split files: 20B fp8mixed UNET + Qwen2.5-VL 7B
// fp8 text encoder + qwen VAE, with the 8-step Lightning LoRA (2509-family —
// the standard pairing for 2511) so an M1 Max edit lands in minutes rather than
// tens of minutes. TextEncodeQwenImageEditPlus encodes instruction + reference
// image together; the empty-prompt encode of the same image is the negative.
// The UNET is a GGUF quant (Q4_K_M, ~13GB) via the ComfyUI-GGUF custom node,
// NOT the Comfy-Org fp8 file: MPS has no fp8 dtype at all ("Trying to convert
// Float8_e4m3fn to the MPS backend" — verified live 2026-08-23), while GGUF
// dequantizes per-layer to fp16 at compute, which is the proven Apple Silicon
// route AND cuts render memory by ~2/3. (The fp8 TEXT ENCODER is fine — its
// scaled-fp8 path dequants on load; only the UNET's runtime fp8 compute path
// is MPS-incompatible.)
function qwenEditWorkflow(imageRef, instruction, seed) {
  return {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'qwen-image-edit-2511-Q4_K_M.gguf' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_2.5_vl_7b_fp8_scaled.safetensors', type: 'qwen_image' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    4: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'Qwen-Image-Edit-2509-Lightning-8steps-V1.0-bf16.safetensors', strength_model: 1.0, model: ['1', 0] } },
    5: { class_type: 'LoadImage', inputs: { image: imageRef } },
    6: { class_type: 'ImageScaleToTotalPixels', inputs: { image: ['5', 0], upscale_method: 'lanczos', megapixels: 1.0, resolution_steps: 8 } },
    7: { class_type: 'TextEncodeQwenImageEditPlus', inputs: { clip: ['2', 0], prompt: instruction, vae: ['3', 0], image1: ['6', 0] } },
    8: { class_type: 'TextEncodeQwenImageEditPlus', inputs: { clip: ['2', 0], prompt: '', vae: ['3', 0], image1: ['6', 0] } },
    9: { class_type: 'VAEEncode', inputs: { pixels: ['6', 0], vae: ['3', 0] } },
    10: { class_type: 'KSampler', inputs: { seed, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['4', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['9', 0] } },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
    12: { class_type: 'SaveImage', inputs: { filename_prefix: 'adam_qwen_edit', images: ['11', 0] } },
  };
}
// First run pays ~30GB of weight loading off the SSD before the 8 steps.
const QWEN_EDIT_TIMEOUT = 600000;

const IMAGE_WF = { kontext: kontextWorkflow, flux2: flux2Workflow, zimage: zimageWorkflow, flux1: flux1Workflow };
const VIDEO_WF = { wan: wanWorkflow, ltx: ltxWorkflow, animatediff: animateDiffWorkflow };
// MacBook timeouts allow a COLD load (model off-disk + first MPS compile) —
// cold starts are now routine, not rare: the editor and video paths free
// models after rendering, so the next render often reloads from disk
// (verified live 2026-08-23: a flux2 render succeeded at ~170s after a
// ComfyUI restart, but the old 150s timeout had already abandoned it).
const IMAGE_TIMEOUT = { kontext: 180000, flux2: 300000, zimage: 300000, flux1: 300000 };
const VIDEO_TIMEOUT = { wan: 600000, ltx: 480000, animatediff: 360000 };

// Post a workflow, poll until done, return the first output file's bytes.
async function runWorkflow(url, wf, { timeoutMs = 180000 } = {}) {
  const r = await fetch(`${url}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: crypto.randomUUID() }) });
  if (!r.ok) throw new Error(`comfy /prompt ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const { prompt_id } = await r.json();
  if (!prompt_id) throw new Error('comfy returned no prompt_id');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    // Per-poll timeout: under memory pressure the host can hang a single HTTP
    // response for minutes (live 2026-08-23) — without this, one stuck poll
    // blocks the loop past the deadline and a SUCCESSFUL render reads as
    // "comfy timed out". A failed poll just tries again next second.
    const hist = await fetch(`${url}/history/${prompt_id}`, { signal: AbortSignal.timeout(10000) }).then((x) => x.json()).catch(() => ({}));
    const entry = hist[prompt_id];
    if (!entry) continue;
    if (entry.status?.status_str === 'error') throw new Error('comfy generation error');
    if (entry.outputs) {
      for (const nodeId of Object.keys(entry.outputs)) {
        const files = entry.outputs[nodeId].images;
        if (files && files.length) {
          const f = files[0];
          const v = await fetch(`${url}/view?filename=${encodeURIComponent(f.filename)}&subfolder=${encodeURIComponent(f.subfolder || '')}&type=${f.type || 'output'}`);
          if (!v.ok) throw new Error(`comfy /view ${v.status}`);
          return Buffer.from(await v.arrayBuffer());
        }
      }
      throw new Error('comfy finished but produced no output');
    }
  }
  throw new Error('comfy timed out');
}

// Upload a source image to a ComfyUI instance, then run a workflow built from its
// returned image ref. Shared by every img2img/edit path (rig Kontext + fallbacks).
async function uploadAndRun(url, inputBuffer, wfFor, timeoutMs) {
  let png; try { png = await require('sharp')(inputBuffer).png().toBuffer(); } catch { png = inputBuffer; }
  const fd = new FormData();
  fd.append('image', new Blob([png], { type: 'image/png' }), `adam_src_${crypto.randomUUID()}.png`);
  fd.append('overwrite', 'true');
  const u = await fetch(`${url}/upload/image`, { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
  if (!u.ok) throw new Error(`comfy upload ${u.status}`);
  const uj = await u.json();
  const ref = uj.subfolder ? `${uj.subfolder}/${uj.name}` : uj.name;
  return runWorkflow(url, wfFor(ref), { timeoutMs });
}

// Ensure the mini's on-demand ComfyUI is running. On the mini, launch it directly;
// on the VPS, ask the mini's relay to launch it (only the mini can).
async function ensureMiniComfy() {
  if (RELAY_BASE) { try { await fetch(`${RELAY_BASE}/comfy-mini-up`, { signal: AbortSignal.timeout(75000) }); } catch { /* fall through — the render will error if it truly didn't start */ } }
  else await ensureMiniUp();
}

// The always-on deep fallback: SDXL-Turbo on the mini's ComfyUI (COMFY_MINI_URL —
// localhost on the mini, the reverse-tunnel port on the VPS).
async function miniGenerate(prompt, negative, seed, meta) {
  await ensureMiniComfy();
  meta.host = 'mini';
  if (!meta.narrate) meta.narrate = 'I rendered this on my always-on fallback (the mini).';
  try { return await runWorkflow(COMFY_MINI_URL, sdxlTurboWorkflow(prompt, negative, seed), { timeoutMs: 120000 }); }
  finally { if (!RELAY_BASE) armIdleQuit(); }
}

// Fresh-image fallback ladder when the rig is unavailable: the cortex/MacBook first
// (better models, usually up + reachable via tunnel), then the always-on mini.
async function fallbackGenerate(prompt, negative, seed, meta) {
  if (COMFY_CORTEX_URL && await up(COMFY_CORTEX_URL)) {
    meta.host = 'mbp'; meta.via = meta.via || 'fallback';
    if (!meta.narrate) meta.narrate = 'I rendered it on the MacBook instead.';
    const ck = reg.hostFor(reg.DEFAULT_IMAGE) === 'mbp' ? reg.DEFAULT_IMAGE : 'flux1';   // a cortex image model
    return runWorkflow(COMFY_CORTEX_URL, (IMAGE_WF[ck] || IMAGE_WF.flux1)(prompt, negative, seed), { timeoutMs: IMAGE_TIMEOUT[ck] || 180000 });
  }
  return miniGenerate(prompt, negative, seed, meta);   // deep fallback (works when the MacBook's asleep too)
}

const DEFAULT_IMG_NEG = 'text, watermark, signature, low quality, blurry, deformed';

// Image → PNG Buffer. Rig-hosted models run the diagnose→reconnect→fallback ladder
// (resolveRigRender); MacBook models render on the cortex and fall back to the mini
// if it's asleep. `opts.meta` is populated with how it actually resolved so the tool
// layer can have Adam honestly narrate any pivot.
async function generate(prompt, opts = {}) {
  const meta = opts.meta || (opts.meta = {});
  const { negative = DEFAULT_IMG_NEG, seed, model } = opts;
  const s = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1e15);
  await ops.refreshOverrides();                                    // honor a live model swap
  const key = model || ops.modelFor('image_model', reg.DEFAULT_IMAGE);
  const wf = IMAGE_WF[key] || IMAGE_WF[reg.DEFAULT_IMAGE];

  if (reg.hostFor(key) === 'rig') {
    const rr = await resolveRigRender(`Generate an image (${key}): ${String(prompt).slice(0, 120)}`, meta);
    if (rr.rig) return runWorkflow(COMFY_RIG_URL, wf(prompt, negative, s), { timeoutMs: IMAGE_TIMEOUT[key] || 180000 });
    return fallbackGenerate(prompt, negative, s, meta);   // pivot: rig off / busy / declined → cortex, then mini
  }

  // MacBook-hosted model → the cortex; fall back to the mini if it's asleep.
  if (COMFY_CORTEX_URL && await up(COMFY_CORTEX_URL)) {
    meta.via = 'cortex'; meta.host = 'mbp';
    return runWorkflow(COMFY_CORTEX_URL, wf(prompt, negative, s), { timeoutMs: IMAGE_TIMEOUT[key] || 180000 });
  }
  meta.via = 'fallback'; meta.reason = 'cortex-asleep';
  meta.narrate = "the MacBook (where that model runs) is asleep, so I rendered on my local fallback (the mini) instead.";
  return miniGenerate(prompt, negative, s, meta);
}

// Instruction editing → PNG Buffer. PRIMARY path = Qwen-Image-Edit on the
// MacBook (owner call 2026-08-23: the Macs are always-on, the rig mostly isn't
// — so the everyday edit must not ping the owner's phone or wait out a 5-minute
// gate). The rig's Kontext stays as the big guns: it gets first crack only when
// the operator has PINNED a rig-hosted image model in Mission Control, and it's
// still asked for (gate and all) if the MacBook happens to be asleep. Only when
// both are out does the mini's rough denoise img2img run — flagged honestly as
// a whole-image reinterpretation, not a precise edit.
async function generateImg2Img(inputBuffer, prompt, opts = {}) {
  const meta = opts.meta || (opts.meta = {});
  const { negative, seed } = opts;
  const s = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1e15);
  const denoise = Number.isFinite(opts.denoise) ? opts.denoise : 0.6;
  await ops.refreshOverrides();

  const rigAsk = () => resolveRigRender(`Edit an image (instruction): ${String(prompt).slice(0, 120)}`, meta);
  const rigEdit = () => {
    meta.editor = 'kontext'; meta.host = 'rig';
    return uploadAndRun(COMFY_RIG_URL, inputBuffer, (ref) => kontextEditWorkflow(ref, prompt, s), 220000);
  };

  // Big guns by explicit pin only: a rig-hosted image_model override (Kontext)
  // keeps the rig first — with its approval gate — falling through on a no.
  const pinnedRig = reg.hostFor(ops.modelFor('image_model', reg.DEFAULT_IMAGE)) === 'rig';
  if (pinnedRig) {
    const rr = await rigAsk();
    if (rr.rig) return rigEdit();
  }

  // PRIMARY: Qwen-Image-Edit 2511 on the MacBook — a real instruction edit
  // ("change X, keep the rest"), so edit.js's vision-verify loop runs on it
  // (meta.via is deliberately NOT 'fallback'). Memory-considerate like video:
  // free the big talker for the render, unload the 30GB of editor weights after.
  if (COMFY_CORTEX_URL && await up(COMFY_CORTEX_URL)) {
    meta.editor = 'qwen-edit-2511'; meta.host = 'mbp'; meta.via = 'cortex-edit';
    if (pinnedRig) meta.narrate = (meta.narrate || '') + ' I did the edit on the MacBook instead — still a precise instruction edit (Qwen-Image-Edit), just not the rig.';
    const runIt = async () => {
      const buf = await uploadAndRun(COMFY_CORTEX_URL, inputBuffer, (ref) => qwenEditWorkflow(ref, prompt, s), QWEN_EDIT_TIMEOUT);
      await freeComfy(COMFY_CORTEX_URL);
      return buf;
    };
    return resources.withRenderRoom(runIt, { free: true, log: (m) => console.log(`[adam/render] ${m}`) });
  }

  // MacBook asleep → NOW the rig is worth asking for (skip if already declined above).
  if (!pinnedRig) {
    const rr = await rigAsk();
    if (rr.rig) return rigEdit();
  }

  meta.editor = 'sdxl-img2img'; meta.host = 'mini'; meta.via = 'fallback';
  meta.narrate = (meta.narrate || '') + " Note: the MacBook and the rig are both unavailable, so this is a rougher denoise img2img on the mini — it reinterprets the whole image toward the prompt rather than surgically changing just that part.";
  await ensureMiniComfy();
  try { return await uploadAndRun(COMFY_MINI_URL, inputBuffer, (ref) => sdxlTurboImg2ImgWorkflow(ref, prompt, negative, s, denoise), 150000); }
  finally { if (!RELAY_BASE) armIdleQuit(); }
}

// Video → animated WEBP Buffer. The rig (Wan) runs the diagnose→reconnect→fallback
// ladder; if the rig's unavailable Adam degrades to a MacBook video model when it's
// awake, and otherwise says honestly he can't (the mini can't do video). Cortex
// renders are memory-considerate: free the big talker for the render, unload after.
async function generateVideo(prompt, opts = {}) {
  const meta = opts.meta || (opts.meta = {});
  const { negative = 'text, watermark, low quality, static, still, blurry', seed, model } = opts;
  await ops.refreshOverrides();
  const key = model || ops.modelFor('video_model', reg.DEFAULT_VIDEO);
  const s = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1e15);

  let target = null;
  if (reg.hostFor(key) === 'rig') {
    const rr = await resolveRigRender(`Generate a video (${key}): ${String(prompt).slice(0, 120)}`, meta);
    if (rr.rig) {
      target = { url: COMFY_RIG_URL, wf: VIDEO_WF[key], timeoutMs: VIDEO_TIMEOUT[key] || 360000, onCortex: false };
    } else if (COMFY_CORTEX_URL && await up(COMFY_CORTEX_URL)) {
      const ck = 'ltx';   // MacBook video model to degrade to
      meta.via = 'cortex-video';
      meta.narrate = (meta.narrate || '') + ' I rendered the video on the MacBook instead.';
      target = { url: COMFY_CORTEX_URL, wf: VIDEO_WF[ck], timeoutMs: VIDEO_TIMEOUT[ck] || 480000, onCortex: true };
    } else {
      throw new Error((meta.narrate || 'the rig is unavailable') + " — and the MacBook's asleep too, so I can't render video anywhere right now (the mini can't do video). Try again when the rig or MacBook is up.");
    }
  } else {
    if (!COMFY_CORTEX_URL || !(await up(COMFY_CORTEX_URL))) throw new Error("the MacBook — where video renders — is asleep right now; try again when it's awake (the mini can't do video).");
    meta.via = 'cortex-video';
    target = { url: COMFY_CORTEX_URL, wf: VIDEO_WF[key] || VIDEO_WF[reg.DEFAULT_VIDEO], timeoutMs: VIDEO_TIMEOUT[key] || 360000, onCortex: true };
  }

  const runIt = async () => {
    const buf = await runWorkflow(target.url, target.wf(prompt, negative, s), { timeoutMs: target.timeoutMs });
    await freeComfy(target.url);   // unload the video model → reclaim its memory
    return buf;
  };
  // Only evict the talker on the memory-tight MacBook; the rig has its own GPU.
  return target.onCortex
    ? resources.withRenderRoom(runIt, { free: true, log: (m) => console.log(`[adam/render] ${m}`) })
    : runIt();
}

module.exports = { generate, generateImg2Img, generateVideo, cortexUp, ensureMiniUp };
