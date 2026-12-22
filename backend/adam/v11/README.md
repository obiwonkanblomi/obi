# Adam 1.1 — lobe engine (prototype)

A scaffold of the three-lobe turn engine, runnable **alongside** live Adam. It
touches none of the being — it calls the same substrate (`llm`, `memory`,
`tools`, `persona`) and writes nothing.

Design doc: the Adam 1.1 artifact (three-lobe brain — frontal advises, temporal
speaks, occipital sees).

## Run it

```bash
cd ~/obi/backend
node adam/v11/harness.js "what teams are left in the world cup?"
node adam/v11/harness.js "hey, how are you feeling today?"     # casual → mini only, fast
node adam/v11/harness.js "help me design a schema for X"       # deep → frontal advises
```

The harness prints each lobe's contribution + timings, then his reply. It loads
`backend/.env.adam` for DB + model config (needs the DB tunnel up — it is, via
`com.obi.adam-tunnel`).

## The flow (v0.3 — the A/B flipped the voice onto the MBP)

```
MINI  ROUTE   (gemma4:e4b)  read the moment → {mode, needs_fresh, register}
MINI  GATHER  (gemma4:e4b)  ALWAYS recall memory; web-search when current
MINI  SEE     (gemma4:e4b)  occipital — describe images inward
MBP   TALK/REASON (qwen3.6:35b MoE)  speaks directly — think:off to talk (~5s),
                                     think:on to reason (opt-in). The mouth + mind.

every turn → mini gathers → MBP speaks        MBP asleep → mini speaks (never dark)
```

## Knobs (env)

| var | default | effect |
|---|---|---|
| `ADAM_V11_TEMPORAL_MODEL` | `gemma4:e4b` | mini: router / gatherer / occipital / fallback voice |
| `ADAM_V11_FRONTAL_MODEL` | `qwen3.6:35b` | MBP: the mouth + mind — swap `qwen3.6:27b` (dense) to A/B |
| `ADAM_V11_VOICE` | `frontal` | `temporal` = the v0.2 A/B (mini voices, MBP advises via substance) |
| `ADAM_V11_FRONTAL_THINK` | `false` | `true` → reason (think:on) on THINK_MODES (slow; see note) |
| `ADAM_V11_THINK_MODES` | `deep,task` | which route modes trigger think:on when the above is on |

## Known scaffold limits (the honest list)

- **`ADAM_V11_FRONTAL_THINK` defaults `false`.** `llm.chat` doesn't yet surface
  Ollama's separate `thinking` channel, so a thinking Qwen can return empty
  `.content`. Real `think:on` frontal needs a small `llm.js` change to read
  `message.thinking`. Until then the frontal lobe reasons via `think:false`
  (clean, fast — still a big smart model producing substance).
- **Gather is deterministic** (always-recall + conditional search). Letting the
  temporal lobe agentically tool-call in Gather is the next step (it tool-calls
  reliably — verified 4/4).
- **Live behind `ADAM_ENGINE=v11`** in `dm-loop` (via `respondDM`). Flag off = 1.0.
- **Media works** — the route detects a `media` intent (image/video/voice) and an
  `act` step fires the 1.0 tools (`send_dm_image`/`send_dm_video`/`send_voice`)
  detached, so the text reply lands now and the media follows. Still no `notify`
  circle-back, and no `reflect()` (the experimental engine doesn't self-author).
