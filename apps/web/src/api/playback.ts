/** The cue a cuelist is currently running. */
export interface ActiveCue {
  cueId: string | null;
  cueNumber: string;
  /** Progress of the running transition, 0..1. */
  progress: number;
}

/**
 * The live (running) cue of a cuelist, for the "active" marker in the Cuelists pool and the
 * Cue Sheet.
 *
 * TODO(playback wave): subscribe to the `playback` topic (`{ cuelistId, activeCue, progress }`)
 * and map the cue number to its id. Until the engine reports playback state this is always
 * `null`, which the panels already render as "nothing running".
 */
export function useActiveCue(_cuelistId: string | null): ActiveCue | null {
  return null;
}
