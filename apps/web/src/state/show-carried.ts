import { useCallback, useSyncExternalStore } from 'react';

const KEY = 'beacon.cueEditor.showCarried';

const listeners = new Set<() => void>();
let current: boolean | null = null;

function read(): boolean {
  try {
    return globalThis.localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

function snapshot(): boolean {
  current ??= read();
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Turn "Show carried values" on or off, for every open Cue Editor and Edit dialog. */
export function setShowCarried(on: boolean): void {
  current = on;
  try {
    globalThis.localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // storage blocked: the choice lasts until the page reloads
  }
  for (const listener of listeners) listener();
}

/**
 * The "Show carried values" choice of this viewer (default on): whether a cue's contents list the
 * values it carries from earlier cues next to the ones it sets. Remembered in this browser.
 */
export function useShowCarried(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, snapshot, () => true);
  const set = useCallback((value: boolean) => setShowCarried(value), []);
  return [on, set];
}

/** Forget the cached choice so the next read goes to storage again (tests). */
export function resetShowCarried(): void {
  current = null;
}
