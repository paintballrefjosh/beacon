import type { ChangeEntity, JsonValue } from '@beacon/core';
import { deepEqual } from './doc-json.js';

/**
 * Which database file an entity lives in. `system` is the machine-level `system.sqlite`
 * (control surfaces and bindings): its `scopeId` is the constant {@link SYSTEM_SCOPE_ID}.
 */
export type ChangeScope = 'venue' | 'show' | 'system';

/** The `scopeId` of `system` scope changes. */
export const SYSTEM_SCOPE_ID = 'system';

/**
 * One entity changed by a command: the whole document before and after. `before: null` is a
 * creation, `after: null` a deletion. This is the unit of undo/redo *and* the source of the
 * `show.changes` events (see `events.ts`), so handlers record each change once.
 */
export interface EntityChange {
  scope: ChangeScope;
  /** Venue id or show id (the database file). */
  scopeId: string;
  /** Table in that database, e.g. `fixtures`. */
  table: string;
  entity: ChangeEntity;
  id: string;
  /** Parent entity for events, e.g. the cuelist of a cue. */
  parentId?: string | undefined;
  before: JsonValue | null;
  after: JsonValue | null;
}

export const changeKey = (c: Pick<EntityChange, 'scope' | 'scopeId' | 'table' | 'id'>): string =>
  `${c.scope}:${c.scopeId}:${c.table}:${c.id}`;

/**
 * Combine two changes to the same entity: the earliest `before` and the latest `after`.
 * Returns null when the pair cancels out (a create followed by a delete, or a value put back).
 */
export function mergeChanges(first: EntityChange, second: EntityChange): EntityChange | null {
  const merged: EntityChange = { ...second, before: first.before };
  return deepEqual(merged.before, merged.after) ? null : merged;
}

export interface CoalesceHint {
  /** Consecutive undoable calls by the same actor with the same key merge into one entry. */
  key: string;
  /** Maximum gap between two calls (ms) for them to merge. */
  windowMs: number;
}

/**
 * Collects the entity changes one command call makes. Handlers do not use it directly: write
 * through an `EntityWriter`, which records. They may set `summary` (shown in undo history) and
 * `coalesce`.
 */
export class ChangeRecorder {
  readonly #changes = new Map<string, EntityChange>();
  /** Human summary of what the call did, e.g. "Moved 3 fixtures". Default: the command title. */
  summary: string | undefined;
  coalesce: CoalesceHint | undefined;

  record(change: EntityChange): void {
    const key = changeKey(change);
    const previous = this.#changes.get(key);
    if (!previous) {
      if (!deepEqual(change.before, change.after)) this.#changes.set(key, change);
      return;
    }
    const merged = mergeChanges(previous, change);
    if (merged) this.#changes.set(key, merged);
    else this.#changes.delete(key);
  }

  /** Net changes in the order each entity was first touched. */
  get changes(): EntityChange[] {
    return [...this.#changes.values()];
  }

  get isEmpty(): boolean {
    return this.#changes.size === 0;
  }

  /** Capture the current state so a failed sub-step can be discarded with {@link restore}. */
  snapshot(): Map<string, EntityChange> {
    return new Map(this.#changes);
  }

  restore(snapshot: Map<string, EntityChange>): void {
    this.#changes.clear();
    for (const [key, change] of snapshot) this.#changes.set(key, change);
  }
}
