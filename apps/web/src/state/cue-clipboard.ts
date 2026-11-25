import { useSyncExternalStore } from 'react';
import type { Clipboard } from '../lib/cue-clipboard.js';
import { nextCopyStamp } from './fixture-clipboard.js';

/**
 * The cues a user copied or cut. It lives in the browser tab of the signed-in user (not on the
 * server and not in the system clipboard), so it carries from one cuelist to another and
 * disappears when someone else signs in or the page is closed.
 */
interface State {
  userId: string | null;
  clip: Clipboard | null;
  copiedAt: number;
}

let state: State = { userId: null, clip: null, copiedAt: 0 };
const listeners = new Set<() => void>();

function set(next: State): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const cueClipboard = {
  get(userId: string): Clipboard | null {
    return state.userId === userId ? state.clip : null;
  },
  /** When the user's clip was copied (see `nextCopyStamp`); 0 when there is none. */
  copiedAt(userId: string): number {
    return state.userId === userId && state.clip ? state.copiedAt : 0;
  },
  set(userId: string, clip: Clipboard): void {
    set({ userId, clip, copiedAt: nextCopyStamp() });
  },
  clear(): void {
    set({ userId: null, clip: null, copiedAt: 0 });
  },
};

/** The signed-in user's clipboard, re-rendering when it changes. */
export function useCueClipboard(userId: string): Clipboard | null {
  return useSyncExternalStore(subscribe, () => cueClipboard.get(userId));
}
