import { artnetMappedNodeSchema } from '@beacon/core';
import type { ArtnetMappedNode } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

/**
 * The Art-Net nodes an Admin has mapped (SPEC §8.1.1). Mapping and unmapping go through the
 * `artnet.*` commands; the service only refreshes the `snapshot` it last heard from a node.
 */
export class ArtnetMappedStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Every mapped node, in a stable order. Rows that no longer parse are ignored. */
  list(): ArtnetMappedNode[] {
    const rows = this.#db.prepare('SELECT data FROM artnet_mapped_nodes ORDER BY id').all() as {
      data: string;
    }[];
    return rows.flatMap((row) => {
      const parsed = artnetMappedNodeSchema.safeParse(JSON.parse(row.data));
      return parsed.success ? [parsed.data] : [];
    });
  }

  get(id: string): ArtnetMappedNode | undefined {
    return this.list().find((node) => node.id === id);
  }

  /** Remember what a mapped node last reported. Not a change an Admin made: no undo step. */
  refresh(node: ArtnetMappedNode): void {
    this.#db
      .prepare('UPDATE artnet_mapped_nodes SET data = ? WHERE id = ?')
      .run(JSON.stringify(node), node.id);
  }

  /** Drop a node (forgotten). */
  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM artnet_mapped_nodes WHERE id = ?').run(id).changes > 0;
  }
}
