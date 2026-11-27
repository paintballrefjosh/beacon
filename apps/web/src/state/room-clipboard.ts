import type { RoomObjectInput } from '@beacon/core';

/**
 * The room objects copied in the 2D plan's Edit layout. Like the cue clipboard it lives in the
 * browser tab (not on the server and not in the system clipboard). It is separate from the
 * fixture and cue clipboards: Ctrl+C / Ctrl+V reach it only while the plan is in Edit layout and room objects are selected.
 */
export interface RoomClip {
  /** The copied objects with everything but their id, order and lock, in drawing order. */
  objects: readonly RoomObjectInput[];
  /** Where the copies were taken from: the middle of their box (plan meters). */
  origin: { x: number; y: number };
  /** Where the last paste of this clip went; the next one steps away from it. */
  lastPaste: { x: number; y: number } | null;
}

let clip: RoomClip | null = null;

export const roomClipboard = {
  get(): RoomClip | null {
    return clip;
  },
  set(next: RoomClip): void {
    clip = next;
  },
  /** Remember where a paste went. */
  pasted(at: { x: number; y: number }): void {
    if (clip) clip = { ...clip, lastPaste: at };
  },
  clear(): void {
    clip = null;
  },
};
