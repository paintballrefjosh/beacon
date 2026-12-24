import { useCallback, useSyncExternalStore } from 'react';
import { useMe } from '../api/session.js';

/**
 * A user's favorite presets on this phone (the remote's Presets tab, SPEC §12.2), in the order
 * they were added. Kept in local storage per user. Preset ids are unique, so one list serves every
 * show: a venue preset stays a favorite in all of them, and ids another show does not have are
 * skipped where the list is shown.
 */
const PREFIX = 'beacon.favoritePresets.';
const EMPTY: readonly string[] = [];
/** Presets of shows long gone stay in the list; the oldest make room. */
const MAX = 500;

const listeners = new Set<() => void>();
const cache = new Map<string, readonly string[]>();

function read(userId: string): readonly string[] {
  const cached = cache.get(userId);
  if (cached) return cached;
  let value = EMPTY;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(PREFIX + userId) ?? '[]');
    if (Array.isArray(parsed)) value = parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    // Storage blocked or damaged: no favorites.
  }
  cache.set(userId, value);
  return value;
}

function write(userId: string, ids: readonly string[]): void {
  cache.set(userId, ids);
  try {
    window.localStorage.setItem(PREFIX + userId, JSON.stringify(ids));
  } catch {
    // Storage is not available: the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) {
      cache.clear();
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export const favoritePresets = {
  get: read,
  toggle(userId: string, presetId: string): void {
    const current = read(userId);
    write(
      userId,
      current.includes(presetId)
        ? current.filter((id) => id !== presetId)
        : [...current, presetId].slice(-MAX),
    );
  },
  /** For tests. */
  reset(): void {
    cache.clear();
  },
};

/** The signed-in user's favorite presets, and a way to add or remove one. */
export function useFavoritePresets() {
  const me = useMe();
  const userId: string = me.user?.id ?? me.actor.id;
  const favorites = useSyncExternalStore(
    subscribe,
    () => read(userId),
    () => EMPTY,
  );
  const toggle = useCallback(
    (presetId: string) => favoritePresets.toggle(userId, presetId),
    [userId],
  );
  return { favorites, toggle };
}
