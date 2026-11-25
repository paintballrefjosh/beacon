import { useSyncExternalStore } from 'react';

/**
 * The plan lock: while it is on, nothing can be dragged, nudged, resized, rotated, pasted or
 * deleted in the 2D plan (fixtures and room objects), so a stray drag cannot move the rig.
 * Selecting, panning, zooming and orbiting still work. One lock per window: the 2D and the 3D
 * view show and change the same state, and the choice is remembered in this browser.
 */
const KEY = 'beacon.planLocked';

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

let locked = read();
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (next === locked) return;
  locked = next;
  try {
    window.localStorage.setItem(KEY, next ? '1' : '0');
  } catch {
    // private window or blocked storage: the lock still holds for this page
  }
  for (const listener of listeners) listener();
}

export const planLock = {
  get: (): boolean => locked,
  set,
  toggle: (): void => set(!locked),
  /** Read the stored value again (tests that change storage). */
  reload: (): void => {
    locked = read();
    for (const listener of listeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Is the plan locked? Re-renders when it changes. */
export function usePlanLocked(): boolean {
  return useSyncExternalStore(planLock.subscribe, planLock.get, () => false);
}

/** How long a "the plan is locked" hint stays quiet after it was shown (ms). */
export const LOCK_HINT_COOLDOWN_MS = 4000;
let lastHint = -Infinity;

/** True when a hint may be shown now (at most once per cooldown). */
export function lockHintDue(now: number = Date.now()): boolean {
  if (now - lastHint < LOCK_HINT_COOLDOWN_MS) return false;
  lastHint = now;
  return true;
}

/** Forget the last hint (tests). */
export function resetLockHint(): void {
  lastHint = -Infinity;
}
