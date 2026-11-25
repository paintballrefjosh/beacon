import { useSyncExternalStore } from 'react';
import type { FixtureClip } from '../lib/fixture-clipboard.js';

/**
 * The fixture settings a user copied with Ctrl+C. Like the cue clipboard it lives in the browser
 * tab of the signed-in user (not on the server, not in the system clipboard) and goes away when
 * someone else signs in. `copiedAt` orders it against the cue clipboard: whichever was filled
 * last is what Ctrl+V in the cue sheet pastes.
 */
interface State {
  userId: string | null;
  clip: FixtureClip | null;
  copiedAt: number;
}

let state: State = { userId: null, clip: null, copiedAt: 0 };
let tick = 0;
const listeners = new Set<() => void>();

function set(next: State): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A counter shared by both clipboards: a bigger number was copied later. */
export function nextCopyStamp(): number {
  return ++tick;
}

export const fixtureClipboard = {
  get(userId: string): FixtureClip | null {
    return state.userId === userId ? state.clip : null;
  },
  /** When the user's clip was copied (see {@link nextCopyStamp}); 0 when there is none. */
  copiedAt(userId: string): number {
    return state.userId === userId && state.clip ? state.copiedAt : 0;
  },
  set(userId: string, clip: FixtureClip): void {
    set({ userId, clip, copiedAt: nextCopyStamp() });
  },
  clear(): void {
    set({ userId: null, clip: null, copiedAt: 0 });
  },
};

/** The signed-in user's fixture clip, re-rendering when it changes. */
export function useFixtureClip(userId: string): FixtureClip | null {
  return useSyncExternalStore(subscribe, () => fixtureClipboard.get(userId));
}
