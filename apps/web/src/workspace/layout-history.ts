import type { LayoutSnapshot } from './layout-store.js';

/** How many undo steps are kept (the oldest fall off). */
export const LAYOUT_HISTORY_LIMIT = 50;

/**
 * What makes two layouts "the same arrangement": the dockview JSON without which tab or group is
 * active, so clicking through tabs is not an undo step (moving or closing one still is).
 */
export function layoutKey(snapshot: LayoutSnapshot): string {
  return JSON.stringify(snapshot.dockview, (key, value: unknown) =>
    key === 'activeGroup' || key === 'activeView' ? undefined : value,
  );
}

export interface LayoutHistoryState {
  canUndo: boolean;
  canRedo: boolean;
}

/**
 * Undo/redo of the panel arrangement (SPEC §10.1), kept in memory for this tab. Each entry is a
 * full layout snapshot, newest last; `cursor` is the entry on screen. Recording a new layout
 * drops anything that was undone (the redo branch), like every editor. Separate from the
 * server-side show history (SPEC §9.5), which undoes show data, not the workspace.
 */
export class LayoutHistory {
  readonly #limit: number;
  #entries: { snapshot: LayoutSnapshot; key: string }[] = [];
  #cursor = -1;
  #state: LayoutHistoryState = { canUndo: false, canRedo: false };
  readonly #listeners = new Set<() => void>();

  constructor(limit: number = LAYOUT_HISTORY_LIMIT) {
    this.#limit = Math.max(1, limit);
  }

  /** Start over from `snapshot` (the layout just loaded), or empty with `null`. */
  reset(snapshot: LayoutSnapshot | null): void {
    this.#entries = snapshot ? [{ snapshot, key: layoutKey(snapshot) }] : [];
    this.#cursor = snapshot ? 0 : -1;
    this.#publish();
  }

  /**
   * The layout on screen changed. A layout equal to the current entry (only the active tab or
   * the timestamp differ) replaces it without making a step. Returns whether a step was added.
   */
  record(snapshot: LayoutSnapshot): boolean {
    const key = layoutKey(snapshot);
    const current = this.#entries[this.#cursor];
    if (!current) {
      this.reset(snapshot);
      return false;
    }
    if (current.key === key) {
      current.snapshot = snapshot;
      return false;
    }
    this.#entries = [...this.#entries.slice(0, this.#cursor + 1), { snapshot, key }];
    // N undo steps need N + 1 entries.
    const excess = this.#entries.length - (this.#limit + 1);
    if (excess > 0) this.#entries = this.#entries.slice(excess);
    this.#cursor = this.#entries.length - 1;
    this.#publish();
    return true;
  }

  /** Step back: the layout to put on screen, or `null` when there is nothing to undo. */
  undo(): LayoutSnapshot | null {
    if (this.#cursor <= 0) return null;
    this.#cursor--;
    this.#publish();
    return this.#entries[this.#cursor]?.snapshot ?? null;
  }

  /** Step forward again after an undo. */
  redo(): LayoutSnapshot | null {
    if (this.#cursor < 0 || this.#cursor >= this.#entries.length - 1) return null;
    this.#cursor++;
    this.#publish();
    return this.#entries[this.#cursor]?.snapshot ?? null;
  }

  /** Undo steps available. */
  get undoSteps(): number {
    return Math.max(0, this.#cursor);
  }

  /** Redo steps available. */
  get redoSteps(): number {
    return this.#cursor < 0 ? 0 : this.#entries.length - 1 - this.#cursor;
  }

  /** Stable between changes, so it works with `useSyncExternalStore`. */
  readonly getState = (): LayoutHistoryState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #publish(): void {
    const canUndo = this.undoSteps > 0;
    const canRedo = this.redoSteps > 0;
    if (canUndo === this.#state.canUndo && canRedo === this.#state.canRedo) return;
    this.#state = { canUndo, canRedo };
    for (const listener of this.#listeners) listener();
  }
}
