import { fixtureProfileSchema, fixtureSchema } from '@beacon/core';
import type { Fixture, FixtureMode, FixtureProfile } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

interface DataRow {
  data: string;
}

/**
 * Read access to a venue's rig: the embedded profiles and the fixtures (SPEC §4.1-4.3). Rows are
 * `(id, data JSON)` documents validated with the `@beacon/core` schemas on the way out. Writes go
 * through an `EntityWriter` (see `undo/doc-tables.ts`) so they are recorded for undo and events.
 *
 * The `fixtures` table has generated, indexed columns (`number` UNIQUE, `universe`, `profile_id`;
 * venue migration 2) so the database itself enforces unique fixture numbers.
 */
export class RigReader {
  constructor(readonly db: Db) {}

  profiles(): FixtureProfile[] {
    return (this.db.prepare('SELECT data FROM profiles').all() as DataRow[]).map((row) =>
      fixtureProfileSchema.parse(JSON.parse(row.data)),
    );
  }

  profile(id: string): FixtureProfile | undefined {
    const row = this.db.prepare('SELECT data FROM profiles WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? fixtureProfileSchema.parse(JSON.parse(row.data)) : undefined;
  }

  /** All fixtures sorted by number, or those patched on one universe. */
  fixtures(universe?: number): Fixture[] {
    const rows = (
      universe === undefined
        ? this.db.prepare('SELECT data FROM fixtures ORDER BY number')
        : this.db.prepare('SELECT data FROM fixtures WHERE universe = ? ORDER BY number')
    ).all(...(universe === undefined ? [] : [universe])) as DataRow[];
    return rows.map((row) => fixtureSchema.parse(JSON.parse(row.data)));
  }

  fixture(id: string): Fixture | undefined {
    const row = this.db.prepare('SELECT data FROM fixtures WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? fixtureSchema.parse(JSON.parse(row.data)) : undefined;
  }

  fixturesByIds(ids: readonly string[]): Map<string, Fixture> {
    const found = new Map<string, Fixture>();
    const stmt = this.db.prepare('SELECT data FROM fixtures WHERE id = ?');
    for (const id of ids) {
      const row = stmt.get(id) as DataRow | undefined;
      if (row) found.set(id, fixtureSchema.parse(JSON.parse(row.data)));
    }
    return found;
  }

  /** Fixtures that use a profile, sorted by number. */
  fixturesUsingProfile(profileId: string): Fixture[] {
    return (
      this.db
        .prepare('SELECT data FROM fixtures WHERE profile_id = ? ORDER BY number')
        .all(profileId) as DataRow[]
    ).map((row) => fixtureSchema.parse(JSON.parse(row.data)));
  }

  maxFixtureNumber(): number {
    const row = this.db.prepare('SELECT MAX(number) AS max FROM fixtures').get() as {
      max: number | null;
    };
    return row.max ?? 0;
  }
}

/** The mode of a profile, if it has one with that id. */
export function findMode(profile: FixtureProfile, modeId: string): FixtureMode | undefined {
  return profile.modes.find((mode) => mode.id === modeId);
}
