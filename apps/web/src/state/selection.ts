import { useSyncExternalStore } from 'react';

/**
 * Shared fixture selection for the whole workspace (Patch, 2D Plan, Inspector, and later the
 * Programmer). Dockview pop-out windows render in the same JS context, so this module-level
 * store is shared across monitors too.
 *
 * Selection is ordered: the order fixtures were selected in matters for effects spread and
 * sequential patching.
 */
export type FixtureSelectionId = string;

type Listener = () => void;

let selected: readonly FixtureSelectionId[] = [];
const listeners = new Set<Listener>();

function emit(next: readonly FixtureSelectionId[]): void {
  if (next.length === selected.length && next.every((id, i) => id === selected[i])) return;
  selected = Object.freeze([...next]);
  for (const l of listeners) l();
}

export const fixtureSelection = {
  get: (): readonly FixtureSelectionId[] => {
    return selected;
  },
  set: (ids: Iterable<FixtureSelectionId>): void => {
    emit([...new Set(ids)]);
  },
  add: (ids: Iterable<FixtureSelectionId>): void => {
    const next = [...selected];
    for (const id of ids) if (!next.includes(id)) next.push(id);
    emit(next);
  },
  remove: (ids: Iterable<FixtureSelectionId>): void => {
    const drop = new Set(ids);
    emit(selected.filter((id) => !drop.has(id)));
  },
  toggle: (id: FixtureSelectionId): void => {
    emit(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  },
  clear: (): void => {
    emit([]);
  },
  /** Drop ids that no longer exist (e.g. after fixtures are deleted). */
  retain: (existing: ReadonlySet<FixtureSelectionId>): void => {
    emit(selected.filter((id) => existing.has(id)));
  },
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** React hook: the current ordered selection. */
export function useFixtureSelection(): readonly FixtureSelectionId[] {
  return useSyncExternalStore(
    fixtureSelection.subscribe,
    fixtureSelection.get,
    fixtureSelection.get,
  );
}
