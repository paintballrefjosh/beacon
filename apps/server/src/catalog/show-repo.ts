import { BeaconError, newId, showSchema, showSettingsSchema } from '@beacon/core';
import type { MacroUse, Show, ShowId, VenueId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { SHOW_MIGRATIONS } from '../db/migrations.js';
import { nowIso } from '../system/util.js';
import { FileRepo } from './file-repo.js';
import type { FileRepoOptions } from './file-repo.js';

interface ShowRow {
  id: string;
  name: string;
  description: string | null;
  venue_id: string;
  settings: string;
  created_at: string;
  updated_at: string;
}

function readShow(db: Db): Show {
  const row = db.prepare('SELECT * FROM show LIMIT 1').get() as ShowRow | undefined;
  if (!row) throw new Error('show file has no show row');
  return showSchema.parse({
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    venueId: row.venue_id,
    settings: showSettingsSchema.parse(JSON.parse(row.settings)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export interface NewShow {
  name: string;
  venueId: VenueId;
  description?: string | undefined;
}

/** `<dataDir>/shows/<id>.sqlite`, one file per show. */
export class ShowRepo extends FileRepo {
  constructor(options: Omit<FileRepoOptions, 'kind' | 'migrations'>) {
    super({ ...options, kind: 'show', migrations: SHOW_MIGRATIONS });
  }

  list(): Show[] {
    return this.tryOpenAll((db) => readShow(db)).sort(
      (a, b) => a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt),
    );
  }

  /** Shows that use a venue (a venue cannot be deleted while this is non-empty). */
  listForVenue(venueId: string): Show[] {
    return this.list().filter((show) => show.venueId === venueId);
  }

  /** The macros on the cues of every show, with the app each belongs to. */
  cueMacros(): (MacroUse & { app: string })[] {
    return this.tryOpenAll((db, showId) => {
      // Few cues have macros, so the others are passed over without reading their JSON.
      const rows = db
        .prepare(
          `SELECT json_extract(m.value, '$.id') AS id, json_extract(m.value, '$.app') AS app,
                  c.cuelist_id AS cuelistId, c.id AS cueId
           FROM cues c, json_each(c.data, '$.macros') m
           WHERE instr(c.data, '"macros"') > 0`,
        )
        .all() as { id: string; app: string; cuelistId: string; cueId: string }[];
      return rows.map((row) => ({ ...row, showId }));
    }).flat();
  }

  get(id: string): Show | undefined {
    return this.exists(id) ? readShow(this.open(id)) : undefined;
  }

  require(id: string): Show {
    const show = this.get(id);
    if (!show) throw BeaconError.notFound('Show not found', { showId: id });
    return show;
  }

  create(input: NewShow): Show {
    const id = newId<ShowId>();
    const at = nowIso(this.options.now);
    const db = this.open(id, true);
    db.prepare(
      `INSERT INTO show (id, name, description, venue_id, settings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.description ?? null,
      input.venueId,
      JSON.stringify(showSettingsSchema.parse({})),
      at,
      at,
    );
    return this.require(id);
  }

  rename(id: string, name: string): Show {
    this.require(id);
    this.open(id)
      .prepare('UPDATE show SET name = ?, updated_at = ? WHERE id = ?')
      .run(name, nowIso(this.options.now), id);
    return this.require(id);
  }

  /** Save the show's tempo (BPM). Does not touch `updatedAt`: it is a live setting. */
  setTempo(id: string, bpm: number): void {
    const show = this.require(id);
    const settings = showSettingsSchema.parse({ ...show.settings, tempoBpm: bpm });
    this.open(id).prepare('UPDATE show SET settings = ?').run(JSON.stringify(settings));
  }

  /** Copy a show's whole file (all of its data) into a new show. */
  async duplicate(id: string, name: string): Promise<Show> {
    this.require(id);
    const newShowId = newId<ShowId>();
    await this.open(id).backup(this.path(newShowId));
    const at = nowIso(this.options.now);
    this.open(newShowId)
      .prepare('UPDATE show SET id = ?, name = ?, created_at = ?, updated_at = ?')
      .run(newShowId, name, at, at);
    return this.require(newShowId);
  }

  /**
   * Replace a show's file with `source` (a snapshot's copy). Handles obtained earlier from
   * {@link handle} are closed; ask for a new one.
   */
  restore(id: string, source: string): Show {
    this.require(id);
    this.replaceFile(id, source, 'show');
    return this.require(id);
  }

  delete(id: string): void {
    this.require(id);
    this.removeFile(id);
  }
}
