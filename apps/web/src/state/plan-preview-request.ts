import { useSyncExternalStore } from 'react';
import { editTarget } from './edit-target.js';

/**
 * "Show this cue in the plan and the 3D view." The AI Review panel and the Cue Editor ask for a
 * look through this tiny module-level store (both visualizers read it, so the 2D plan and the
 * 3D view agree, and a view that is not open yet still gets it). The request holds until the
 * edit target changes (another cue or the Live tab is selected) or someone asks for the stage
 * again with `clear`.
 */
export interface PreviewOverride {
  cuelistId: string;
  cueId: string;
}

let override: PreviewOverride | null = null;
let targetAtRequest: unknown = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const listener of [...listeners]) listener();
};

// Selecting something else (a cue row, the Live tab) ends the request.
editTarget.subscribe(() => {
  if (override !== null && editTarget.get() !== targetAtRequest) {
    override = null;
    emit();
  }
});

export const planPreviewRequest = {
  /** Show this cue's look, as it would play, until the edit target changes. */
  request: (cuelistId: string, cueId: string): void => {
    override = { cuelistId, cueId };
    targetAtRequest = editTarget.get();
    emit();
  },
  /** Back to following the edit target ("Show stage"). */
  clear: (): void => {
    if (override === null) return;
    override = null;
    emit();
  },
  get: (): PreviewOverride | null => override,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** The cue a "Preview this change" asked for, or `null`. */
export function usePlanPreviewOverride(): PreviewOverride | null {
  return useSyncExternalStore(planPreviewRequest.subscribe, planPreviewRequest.get);
}
