import { artnetAliasSchema } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

/** The names Admins gave Art-Net nodes in Beacon (SPEC §8.1.1), by device id. */
export class ArtnetAliasStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Device id to alias. Rows that no longer parse are ignored. */
  map(): Map<string, string> {
    const rows = this.#db.prepare('SELECT data FROM artnet_aliases').all() as { data: string }[];
    const aliases = new Map<string, string>();
    for (const row of rows) {
      const parsed = artnetAliasSchema.safeParse(JSON.parse(row.data));
      if (parsed.success) aliases.set(parsed.data.id, parsed.data.alias);
    }
    return aliases;
  }

  get(id: string): string | undefined {
    return this.map().get(id);
  }
}
