import { useCallback, useSyncExternalStore } from 'react';
import { useStatus } from '../api/queries.js';

/**
 * Cuelists whose tab is closed (SPEC §10.2). Closing only hides the tab on this computer: the
 * cuelist, its cues and its playback are untouched, and File > Open cuelist… brings it back.
 * Kept in local storage per show, so another show keeps its own tabs.
 */
const PREFIX = 'beacon.closedCuelists.';
const EMPTY: readonly string[] = [];

const listeners = new Set<() => void>();
const cache = new Map<string, readonly string[]>();

function read(showId: string): readonly string[] {
  const cached = cache.get(showId);
  if (cached) return cached;
  let value: readonly string[] = EMPTY;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(PREFIX + showId) ?? '[]');
    if (Array.isArray(parsed)) value = parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    // Storage blocked or damaged: every tab is open.
  }
  cache.set(showId, value);
  return value;
}

function write(showId: string, ids: readonly string[]): void {
  cache.set(showId, ids);
  try {
    if (ids.length === 0) window.localStorage.removeItem(PREFIX + showId);
    else window.localStorage.setItem(PREFIX + showId, JSON.stringify(ids));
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

export const closedCuelists = {
  get: (showId: string | null | undefined): readonly string[] => (showId ? read(showId) : EMPTY),
  close(showId: string, cuelistId: string): void {
    const current = read(showId);
    if (!current.includes(cuelistId)) write(showId, [...current, cuelistId]);
  },
  reopen(showId: string, cuelistId: string): void {
    const current = read(showId);
    if (current.includes(cuelistId))
      write(
        showId,
        current.filter((id) => id !== cuelistId),
      );
  },
  /** For tests. */
  reset(): void {
    cache.clear();
  },
};

/** The closed cuelists of the open show, with Close and Reopen bound to it. */
export function useClosedCuelists() {
  const showId = useStatus().data?.currentShowId ?? null;
  const closed = useSyncExternalStore(
    subscribe,
    () => closedCuelists.get(showId),
    () => EMPTY,
  );
  const close = useCallback(
    (cuelistId: string) => {
      if (showId) closedCuelists.close(showId, cuelistId);
    },
    [showId],
  );
  const reopen = useCallback(
    (cuelistId: string) => {
      if (showId) closedCuelists.reopen(showId, cuelistId);
    },
    [showId],
  );
  return { closed, close, reopen };
}

/**
 * A request to show a cuelist's tab (File > Open cuelist…, File > New cuelist…): the Cuelists
 * panel brings that tab to the front. A counter, so the same cuelist can be asked for twice.
 */
let tabRequest: { cuelistId: string; seq: number } | null = null;
const tabListeners = new Set<() => void>();

export function requestCuelistTab(cuelistId: string): void {
  tabRequest = { cuelistId, seq: (tabRequest?.seq ?? 0) + 1 };
  for (const listener of tabListeners) listener();
}

export function useCuelistTabRequest() {
  return useSyncExternalStore(
    (listener) => {
      tabListeners.add(listener);
      return () => tabListeners.delete(listener);
    },
    () => tabRequest,
    () => null,
  );
}
