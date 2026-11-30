import { artnetOverrideSchema } from '@beacon/core';
import type { ArtnetOverride } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

/** The stored Art-Net port overrides. Changes go through the `artnet.*` commands. */
export class ArtnetOverrideStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Every override, in a stable order. Rows that no longer parse are ignored. */
  list(): ArtnetOverride[] {
    const rows = this.#db.prepare('SELECT data FROM artnet_overrides ORDER BY id').all() as {
      data: string;
    }[];
    return rows.flatMap((row) => {
      const parsed = artnetOverrideSchema.safeParse(JSON.parse(row.data));
      return parsed.success ? [parsed.data] : [];
    });
  }

  get(id: string): ArtnetOverride | undefined {
    return this.list().find((override) => override.id === id);
  }
}
