import { BeaconError, proPresenterConnectionSchema, proPresenterTriggerSchema } from '@beacon/core';
import type { ProPresenterConnection, ProPresenterTrigger } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

interface DocRow {
  data: string;
}

function parseRows<T>(rows: DocRow[], schema: { parse(data: unknown): T }): T[] {
  const out: T[] = [];
  for (const row of rows) {
    try {
      out.push(schema.parse(JSON.parse(row.data)));
    } catch {
      // A row that no longer parses (schema change, hand-edited file) must not break start-up.
    }
  }
  return out;
}

/** Read side of `propresenter_connections` (system database). Writes use an `EntityWriter`. */
export class ConnectionStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  list(): ProPresenterConnection[] {
    return parseRows(
      this.#db
        .prepare('SELECT data FROM propresenter_connections ORDER BY rowid')
        .all() as DocRow[],
      proPresenterConnectionSchema,
    );
  }

  get(id: string): ProPresenterConnection | undefined {
    const row = this.#db
      .prepare('SELECT data FROM propresenter_connections WHERE id = ?')
      .get(id) as DocRow | undefined;
    return row ? parseRows([row], proPresenterConnectionSchema)[0] : undefined;
  }

  require(id: string): ProPresenterConnection {
    const connection = this.get(id);
    if (!connection) {
      throw BeaconError.notFound('ProPresenter connection not found', { connectionId: id });
    }
    return connection;
  }
}

/** Triggers of one show, ascending by `order` (ties by creation). */
export function listTriggers(showDb: Db): ProPresenterTrigger[] {
  const rows = showDb
    .prepare('SELECT data FROM propresenter_triggers ORDER BY rowid')
    .all() as DocRow[];
  return parseRows(rows, proPresenterTriggerSchema).sort((a, b) => a.order - b.order);
}

export function getTrigger(showDb: Db, id: string): ProPresenterTrigger | undefined {
  const row = showDb.prepare('SELECT data FROM propresenter_triggers WHERE id = ?').get(id) as
    DocRow | undefined;
  return row ? parseRows([row], proPresenterTriggerSchema)[0] : undefined;
}
