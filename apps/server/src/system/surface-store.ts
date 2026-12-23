import { BeaconError, bindingSchema, surfaceSchema } from '@beacon/core';
import type { Binding, Surface } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

interface DocRow {
  data: string;
}

/**
 * Bindings stored before 0.31 may light an LED from `programmer.blind`, which no longer exists.
 * Drop only the light, so the button keeps working.
 */
function withoutRetiredFeedback(data: unknown): unknown {
  const binding = data as { feedback?: { source?: { kind?: unknown } } } | null;
  if (binding?.feedback?.source?.kind !== 'programmer.blind') return data;
  const { feedback: _retired, ...rest } = binding;
  return rest;
}

/**
 * Read side of the control surface tables (`surfaces`, `bindings`; SPEC §12.1). Writes go
 * through an `EntityWriter` (scope `system`) so they are undoable and produce change events.
 * Rows that no longer parse (a schema change, a hand-edited file) are skipped, not fatal:
 * a broken binding must never keep the server from starting.
 */
export class SurfaceStore {
  readonly #db: Db;
  /** Called for each stored row that fails validation. */
  readonly #onInvalid: (table: string, error: unknown) => void;

  constructor(db: Db, onInvalid: (table: string, error: unknown) => void = () => undefined) {
    this.#db = db;
    this.#onInvalid = onInvalid;
  }

  #parse<T>(table: string, schema: { parse(data: unknown): T }, row: DocRow): T | undefined {
    try {
      return schema.parse(withoutRetiredFeedback(JSON.parse(row.data)));
    } catch (error) {
      this.#onInvalid(table, error);
      return undefined;
    }
  }

  /** Every surface, in the order they were created. */
  list(): Surface[] {
    const rows = this.#db.prepare('SELECT data FROM surfaces ORDER BY rowid').all() as DocRow[];
    return rows.flatMap((row) => this.#parse('surfaces', surfaceSchema, row) ?? []);
  }

  get(id: string): Surface | undefined {
    const row = this.#db.prepare('SELECT data FROM surfaces WHERE id = ?').get(id) as
      DocRow | undefined;
    return row ? this.#parse('surfaces', surfaceSchema, row) : undefined;
  }

  require(id: string): Surface {
    const surface = this.get(id);
    if (!surface) throw BeaconError.notFound('Surface not found', { surfaceId: id });
    return surface;
  }

  /** Every binding of every surface, in creation order. */
  listBindings(): Binding[] {
    const rows = this.#db.prepare('SELECT data FROM bindings ORDER BY rowid').all() as DocRow[];
    return rows.flatMap((row) => this.#parse('bindings', bindingSchema, row) ?? []);
  }

  bindingsOf(surfaceId: string): Binding[] {
    const rows = this.#db
      .prepare('SELECT data FROM bindings WHERE surface_id = ? ORDER BY rowid')
      .all(surfaceId) as DocRow[];
    return rows.flatMap((row) => this.#parse('bindings', bindingSchema, row) ?? []);
  }

  getBinding(id: string): Binding | undefined {
    const row = this.#db.prepare('SELECT data FROM bindings WHERE id = ?').get(id) as
      DocRow | undefined;
    return row ? this.#parse('bindings', bindingSchema, row) : undefined;
  }

  requireBinding(id: string): Binding {
    const binding = this.getBinding(id);
    if (!binding) throw BeaconError.notFound('Binding not found', { bindingId: id });
    return binding;
  }
}
