// All audio output removed per user request — no click sounds, no
// CRT static sound, no audio context warming. The functions below
// are kept as no-op shims so we don't have to touch every caller.
// The visual CRT static overlay on channels still fires; only the
// audio side is silenced.

export async function initClickSound(): Promise<void> { /* no-op */ }

export async function updateClickSettings(_enabled: boolean): Promise<void> {
  /* no-op — settings toggle was removed */
}

export function playClick(): void { /* no-op */ }

export async function prewarmAudio(): Promise<null> { return null; }

export function gestureResume(): void { /* no-op */ }

export function getSharedAudioContext(): null { return null; }

export function playStaticBurst(): number { return 600; }
