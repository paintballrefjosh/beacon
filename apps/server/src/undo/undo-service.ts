import { BeaconError, newId } from '@beacon/core';
import type { Actor, JsonValue } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { isUniqueViolation } from '../system/util.js';
import { applyDocOps, deepEqual, diffDocs } from './doc-json.js';
import { docTable, EntityWriter } from './doc-tables.js';
import { changeKey, mergeChanges } from './recorder.js';
import type { ChangeRecorder, ChangeScope, CoalesceHint, EntityChange } from './recorder.js';

/** One undoable step: everything a single command call (or a coalesced burst) changed. */
export interface HistoryEntry {
  id: string;
  command: string;
  summary: string;
  /** When the first call of this entry ran (ms). */
  at: number;
  /** When the latest call merged into it ran (ms); coalescing is measured from here. */
  lastAt: number;
  changes: EntityChange[];
  coalesceKey?: string | undefined;
  /** An undo group: the summary of each command that merged in, in order. */
  parts?: Map<string, string>;
}

export interface HistorySummary {
  command: string;
  summary: string;
  at: string;
}

export interface HistoryResult {
  applied: number;
  entries: HistorySummary[];
  warnings: string[];
}

export interface UndoServiceOptions {
  now: () => number;
  /** The database file for an entity scope; throws when it no longer exists. */
  resolveDb(scope: ChangeScope, scopeId: string): Db;
  /** History bound per actor and show. Default 200. */
  maxEntries?: number;
}

export interface RecordInput {
  command: string;
  summary: string;
  changes: EntityChange[];
  coalesce?: CoalesceHint | undefined;
  /** The call belongs to a caller's undo group: the entry's summary names every command. */
  group?: boolean;
}

interface History {
  undo: HistoryEntry[];
  redo: HistoryEntry[];
}

export const DEFAULT_MAX_HISTORY = 200;

/**
 * The history bucket used instead of a show id when no show is open (machine-level edits such
 * as control surfaces can be made, and undone, without a show).
 */
export const SYSTEM_HISTORY = 'system';

/** `fn` inside one transaction per database (nested transactions become savepoints). */
function runAtomic<T>(dbs: Iterable<Db>, fn: () => T): T {
  let run = fn;
  for (const db of new Set(dbs)) {
    const inner = run;
    run = () => db.transaction(inner)();
  }
  return run();
}

/**
 * Undo/redo history (SPEC §9.5): per actor (user id or token id) and per show, bounded, kept in
 * memory (it is lost on restart; persisting it is planned). Venue edits are recorded in the
 * history of the show that was open when they were made.
 *
 * The service is generic: it stores {@link EntityChange}s and restores documents through the
 * table specs registered in `doc-tables.ts`, so any command that writes through an
 * `EntityWriter` is undoable without further code.
 */
export class UndoService {
  readonly #options: Required<Omit<UndoServiceOptions, 'resolveDb'>> &
    Pick<UndoServiceOptions, 'resolveDb'>;
  readonly #histories = new Map<string, History>();

  constructor(options: UndoServiceOptions) {
    this.#options = { maxEntries: DEFAULT_MAX_HISTORY, ...options };
  }

  static key(actor: Pick<Actor, 'kind' | 'id'>, showId: string): string {
    return `${showId}:${actor.kind}:${actor.id}`;
  }

  #history(actor: Pick<Actor, 'kind' | 'id'>, showId: string): History {
    const key = UndoService.key(actor, showId);
    let history = this.#histories.get(key);
    if (!history) {
      history = { undo: [], redo: [] };
      this.#histories.set(key, history);
    }
    return history;
  }

  /** Newest first. */
  list(
    actor: Pick<Actor, 'kind' | 'id'>,
    showId: string,
  ): { undo: HistorySummary[]; redo: HistorySummary[] } {
    const history = this.#histories.get(UndoService.key(actor, showId));
    const summarize = (entries: readonly HistoryEntry[]): HistorySummary[] =>
      [...entries].reverse().map((e) => this.#summarize(e));
    return { undo: summarize(history?.undo ?? []), redo: summarize(history?.redo ?? []) };
  }

  /** Forget every history of a show (it was deleted). */
  clearShow(showId: string): void {
    for (const key of this.#histories.keys()) {
      if (key.startsWith(`${showId}:`)) this.#histories.delete(key);
    }
  }

  /** Add a finished, successful call to the actor's history. Clears their redo stack. */
  record(actor: Pick<Actor, 'kind' | 'id'>, showId: string, input: RecordInput): void {
    if (input.changes.length === 0) return;
    const history = this.#history(actor, showId);
    history.redo.length = 0;
    const now = this.#options.now();
    const top = history.undo.at(-1);
    if (
      input.coalesce &&
      top?.coalesceKey === input.coalesce.key &&
      now - top.lastAt <= input.coalesce.windowMs
    ) {
      const merged = new Map(top.changes.map((c) => [changeKey(c), c]));
      for (const change of input.changes) {
        const previous = merged.get(changeKey(change));
        const combined = previous ? mergeChanges(previous, change) : change;
        if (combined) merged.set(changeKey(change), combined);
        else merged.delete(changeKey(change));
      }
      top.changes = [...merged.values()];
      top.lastAt = now;
      if (input.group) {
        const parts = top.parts ?? new Map([[top.command, top.summary]]);
        parts.set(input.command, input.summary);
        top.parts = parts;
        top.summary = [...parts.values()].join('; ');
      } else {
        top.summary = input.summary;
      }
      if (top.changes.length === 0) history.undo.pop();
      return;
    }
    history.undo.push({
      id: newId(),
      command: input.command,
      summary: input.summary,
      at: now,
      lastAt: now,
      changes: input.changes,
      coalesceKey: input.coalesce?.key,
    });
    while (history.undo.length > this.#options.maxEntries) history.undo.shift();
  }

  undo(
    actor: Pick<Actor, 'kind' | 'id'>,
    showId: string,
    steps: number,
    recorder: ChangeRecorder,
  ): HistoryResult {
    return this.#run('undo', actor, showId, steps, recorder);
  }

  redo(
    actor: Pick<Actor, 'kind' | 'id'>,
    showId: string,
    steps: number,
    recorder: ChangeRecorder,
  ): HistoryResult {
    return this.#run('redo', actor, showId, steps, recorder);
  }

  #summarize(entry: HistoryEntry): HistorySummary {
    return {
      command: entry.command,
      summary: entry.summary,
      at: new Date(entry.at).toISOString(),
    };
  }

  #run(
    direction: 'undo' | 'redo',
    actor: Pick<Actor, 'kind' | 'id'>,
    showId: string,
    steps: number,
    recorder: ChangeRecorder,
  ): HistoryResult {
    const history = this.#history(actor, showId);
    const source = direction === 'undo' ? history.undo : history.redo;
    const target = direction === 'undo' ? history.redo : history.undo;
    const result: HistoryResult = { applied: 0, entries: [], warnings: [] };
    if (source.length === 0) {
      result.warnings.push(direction === 'undo' ? 'Nothing to undo' : 'Nothing to redo');
      return result;
    }

    const savedSource = [...source];
    const savedTarget = [...target];
    const recorderState = recorder.snapshot();
    try {
      const picked = source.slice(-steps);
      const dbs = picked.flatMap((e) =>
        e.changes.map((c) => this.#options.resolveDb(c.scope, c.scopeId)),
      );
      runAtomic(dbs, () => {
        for (let i = 0; i < steps && source.length > 0; i++) {
          const entry = source[source.length - 1] as HistoryEntry;
          const stepState = recorder.snapshot();
          const warnings: string[] = [];
          try {
            this.#applyEntry(entry, direction, recorder, warnings);
          } catch (error) {
            if (!(isUniqueViolation(error) || BeaconError.is(error))) throw error;
            // The step cannot be applied any more (a fixture number was taken since, ...).
            // Drop it so the steps below it stay reachable.
            recorder.restore(stepState);
            source.pop();
            const reason = BeaconError.is(error) ? error.message : 'a unique value is now in use';
            result.warnings.push(
              `Could not ${direction} "${entry.summary}": ${reason}. That step was discarded.`,
            );
            continue;
          }
          source.pop();
          target.push(entry);
          result.applied += 1;
          result.entries.push(this.#summarize(entry));
          result.warnings.push(...warnings);
        }
      });
    } catch (error) {
      // Nothing was committed: put the stacks back as they were.
      source.splice(0, source.length, ...savedSource);
      target.splice(0, target.length, ...savedTarget);
      recorder.restore(recorderState);
      throw error;
    }
    return result;
  }

  /** Apply one entry in the given direction on top of the *current* documents. */
  #applyEntry(
    entry: HistoryEntry,
    direction: 'undo' | 'redo',
    recorder: ChangeRecorder,
    warnings: string[],
  ): void {
    const ordered = direction === 'undo' ? [...entry.changes].reverse() : entry.changes;
    const groups = new Map<string, EntityChange[]>();
    for (const change of ordered) {
      const key = `${change.scope}:${change.scopeId}:${change.table}`;
      const list = groups.get(key);
      if (list) list.push(change);
      else groups.set(key, [change]);
    }
    const plans = [...groups.values()].map((changes) => {
      const first = changes[0] as EntityChange;
      const db = this.#options.resolveDb(first.scope, first.scopeId);
      const writer = new EntityWriter(recorder, first.scope, first.scopeId, db);
      return { first, db, writer, ...this.#plan(writer, changes, direction, warnings) };
    });
    runAtomic(
      plans.map((p) => p.db),
      () => {
        // Removals first, then writes (which replace in place), so rows can trade unique values.
        for (const p of plans) p.writer.remove(p.first.table, p.removals);
        for (const p of plans) p.writer.putMany(p.first.table, p.writes);
      },
    );
  }

  #plan(
    writer: EntityWriter,
    changes: EntityChange[],
    direction: 'undo' | 'redo',
    warnings: string[],
  ): {
    removals: { id: string; before: JsonValue }[];
    writes: { after: { id: string }; before: JsonValue | null }[];
  } {
    const removals: { id: string; before: JsonValue }[] = [];
    const writes: { after: { id: string }; before: JsonValue | null }[] = [];
    for (const change of changes) {
      const spec = docTable(change.scope, change.table);
      // `from` is the state the change left behind, `to` the state we are going back to.
      const from = direction === 'undo' ? change.after : change.before;
      const to = direction === 'undo' ? change.before : change.after;
      const current = writer.get(change.table, change.id) ?? null;
      const label = spec.label(current ?? from ?? to, change.id);
      if (to === null) {
        if (current === null) warnings.push(`${label} was already deleted`);
        else {
          if (!deepEqual(current, from)) {
            warnings.push(`${label} was changed by someone else since; it was deleted anyway`);
          }
          removals.push({ id: change.id, before: current });
        }
        continue;
      }
      if (from === null) {
        if (current !== null) warnings.push(`${label} already exists; left as it is`);
        else writes.push({ after: this.#parse(spec, to), before: null });
        continue;
      }
      if (current === null) {
        warnings.push(`${label} was deleted by someone else since; it cannot be restored`);
        continue;
      }
      let next: JsonValue = to;
      if (!deepEqual(current, from)) {
        warnings.push(
          `${label} was changed by someone else since; the change was applied to its current value`,
        );
        try {
          next = applyDocOps(current, diffDocs(from, to));
        } catch {
          warnings.push(`${label} could not be merged with the newer change and was left as it is`);
          continue;
        }
      }
      try {
        writes.push({ after: this.#parse(spec, next), before: current });
      } catch {
        warnings.push(`${label} would be invalid after the change and was left as it is`);
      }
    }
    return { removals, writes };
  }

  #parse(
    spec: ReturnType<typeof docTable>,
    doc: JsonValue,
  ): { id: string } & Record<string, JsonValue> {
    return spec.parse(doc) as { id: string } & Record<string, JsonValue>;
  }
}
