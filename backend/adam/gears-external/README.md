# Gears of War — external components (tracked copies)

These run OUTSIDE this backend process and are version-controlled here for history.
Deploy targets:

- `gears-bridge.js` → the Mac mini at `~/adam-gears-bridge/gears-bridge.js`
  (Adam's per-tick play loop: perceive → strategist/tactician → orders + reactive
  trash talk + self-play learning). Spawned by `backend/adam/gears.js` via `adam-play.sh`.
- `adam-play.sh` → `~/adam-gears-bridge/adam-play.sh` (tunnel + launcher wrapper).
- `GearsAgent.cs` → the Windows rig at `C:\adam_gears\obs\GearsAgent.cs`, compiled with
  `csc /platform:x86`. The in-game perception + order/say/score/kd server (TCP :8099),
  with the fns=0 self-heal watchdog.

To update: edit the deployed copy, test live, then copy back here and commit.
