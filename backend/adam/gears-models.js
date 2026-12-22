// Pinned Gears of War model config — the single source of truth for which models drive Adam's Gears play.
// INTENTIONALLY independent of Adam's chat/code lobes (COMPREHEND/REASON/ARTICULATE in .env.adam and the
// Lab's Adam-tab model swaps): changing his general configuration must NEVER change how he plays Gears.
// To change the Gears models, edit HERE (and relaunch a Gears session).
// 2026-08-22 MLX pass (after the AdamCode bakeoff localized runaway-generation stalls to the GGUF serving
// path — MLX never exhibited them on the same machine/tasks):
// · strategist = the HauhauCS-Aggressive 35B-A3B MoE **in MLX** (TheCluster's mxfp4 conversion — one Qwen
//   generation behind the exact GGUF fine-tune, which has no MLX conversion). Chosen by a live wit A/B:
//   froggeric's Heretic 3.6 MoE degenerated into repetition at temp 1.0 and lost the comedy; this one kept
//   the HauhauCS voice ("walking dead giveaway") at 6 unique lines in ~9s. It drives BOTH per-round plans
//   AND witLLM (trash talk) — mlx_lm.server holds ONE resident model, so they must share. NOTE: ends the
//   weight-sharing with the chat frontal (still HauhauCS 3.6 GGUF via Ollama) — both resident while
//   playing + chatting ≈ 42 GB of the MBP's 64, fine; coding on the MLX 27B mid-game would thrash the
//   mlx server's one slot. chatMLX adds repetition_penalty 1.15 on temp≥1 (wit) calls.
// · reflect = the stock Qwen3.8-27B that won the AdamCode bakeoff, in MLX — routed by llm.js's MLX
//   bridge automatically (bare repo id), so reflection can't hit the GGUF runaway/queue-poison stall.
//   Post-game only, so it never contends with the strategist's residency during play.
// · tactician = UNCHANGED nemotron-3-nano:4b on the mini's Ollama — no faithful MLX conversion of this
//   4B exists, and its 1.2-1.4s warm ticks were the 2026-08-17 battery winner. Bridge sends think:false.
// · wit (2026-08-22 evening, after a live silent-Adam incident): trash talk got its OWN pin — the
//   ORIGINAL HauhauCS 3.6 GGUF his comedy voice comes from, on the MBP's OLLAMA. Sharing the MLX slot
//   with the strategist starved every 20s wit call whenever a plan or a model swap held the
//   single-threaded mlx server (first match after a reflect: the 27B→35B swap under memory pressure
//   hung EVERY MLX call for ~20 min → he went silent). Separate engines = his mouth never waits on his
//   plans; and this model is already resident (it IS the chat frontal) so wit calls are free.
module.exports = {
  tactician:  { model: 'nemotron-3-nano:4b', url: 'http://localhost:11434' },                   // per-tick reflex — mini (Ollama)
  strategist: { model: process.env.GEARS_STRATEGIST_MODEL || '', url: process.env.GEARS_STRATEGIST_URL || '' },  // per-round planning
  wit:        { model: process.env.GEARS_WIT_MODEL || 'adam', url: process.env.GEARS_WIT_URL || '' },  // trash talk — must match the chat frontal's model name or Ollama loads a second copy
  reflect:    { model: process.env.GEARS_REFLECT_MODEL || '', url: process.env.GEARS_REFLECT_URL || '' },  // per-game learning reflection
};
