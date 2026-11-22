import { useSyncExternalStore } from 'react';
import type { Clipboard } from '../lib/cue-clipboard.js';

/**
 * The cues a user copied or cut. It lives in the browser tab of the signed-in user (not on the
 * server and not in the system clipboard), so it carries from one cuelist to another and
 * disappears when someone else signs in or the page is closed.
 */
interface State {
  userId: string | null;
  clip: Clipboard | null;
}

let state: State = { userId: null, clip: null };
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
  set(userId: string, clip: Clipboard): void {
    set({ userId, clip });
  },
  clear(): void {
    set({ userId: null, clip: null });
  },
};

/** The signed-in user's clipboard, re-rendering when it changes. */
export function useCueClipboard(userId: string): Clipboard | null {
  return useSyncExternalStore(subscribe, () => cueClipboard.get(userId));
}
