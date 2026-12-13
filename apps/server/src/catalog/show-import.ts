import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconError, nameSchema, newId, showIdSchema, venueIdSchema } from '@beacon/core';
import type { Show, ShowId, Venue, VenueId } from '@beacon/core';
import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { SchemaTooNewError, latestVersion, openDatabase } from '../db/migrate.js';
import type { Migration } from '../db/migrate.js';
import { SHOW_MIGRATIONS, VENUE_MIGRATIONS } from '../db/migrations.js';
import { nowIso } from '../system/util.js';
import type { Catalog } from './catalog.js';
import { SHOW_EXPORT_FORMAT } from './show-export.js';
import { readPartsSource } from './show-parts.js';
import type { PartsSource } from './show-parts.js';

/** Largest database taken from an archive (unpacked). Venues carry room models and pictures. */
export const MAX_IMPORT_DB_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

const manifestSchema = z.object({ format: z.number().int().min(1) });

export interface ShowImportOptions {
  /**
   * `copy` (default) brings the venue in as a new one, so nothing on this computer changes.
   * `existing` uses the venue with the same id that is already here (moving a show back, or
   * restoring one that was deleted).
   */
  venue?: 'copy' | 'existing' | undefined;
  now?: () => number;
}

export interface ShowImportResult {
  show: Show;
  venue: Venue;
  venueImported: boolean;
}

/**
 * The reverse of `exportShow` (SPEC §4.1): add the show of a `.beaconshow` archive as a **new**
 * show. It never replaces anything: the show (and the venue, unless the existing one is used)
 * gets a new id, and a name that is taken gets "(imported)" added.
 *
 * The file comes from outside, so both databases are checked and brought to the current schema in
 * a temporary folder; only complete, usable files are copied into the data directory.
 */
export function importShow(
  catalog: Catalog,
  archive: Uint8Array,
  options: ShowImportOptions = {},
): ShowImportResult {
  const now = options.now ?? Date.now;
  const files = unpack(archive);
  const dir = mkdtempSync(join(tmpdir(), 'beacon-import-'));
  try {
    const showPath = join(dir, 'show.sqlite');
    const venuePath = join(dir, 'venue.sqlite');
    writeFileSync(showPath, files.show);
    writeFileSync(venuePath, files.venue);

    const at = nowIso(now);
    const useExisting = options.venue === 'existing';
    const showId = newId<ShowId>();
    let venueId = newId<VenueId>();
    let originalVenueId: VenueId | undefined;

    prepare(venuePath, 'venue', VENUE_MIGRATIONS, dir, (db) => {
      const row = firstRow(db, 'venue');
      originalVenueId = venueIdSchema.parse(row.id);
      const taken = catalog.venues.list().map((venue) => venue.name);
      db.prepare('UPDATE venue SET id = ?, name = ?, updated_at = ?').run(
        venueId,
        freeName(nameSchema.parse(row.name), taken),
        at,
      );
      // One-row documents keyed by the venue id.
      for (const table of ['plan', 'scene']) {
        db.prepare(`DELETE FROM ${table} WHERE id <> ?`).run(row.id);
        db.prepare(`UPDATE ${table} SET id = ?`).run(venueId);
        const doc = db.prepare(`SELECT data FROM ${table}`).get() as { data: string } | undefined;
        if (!doc) continue;
        const data = JSON.parse(doc.data) as Record<string, unknown>;
        if ('id' in data) {
          db.prepare(`UPDATE ${table} SET data = ?`).run(JSON.stringify({ ...data, id: venueId }));
        }
      }
    });
    if (useExisting) {
      if (!originalVenueId || !catalog.venues.exists(originalVenueId)) {
        throw BeaconError.conflict('The venue of this show is not on this computer');
      }
      venueId = originalVenueId;
    }

    prepare(showPath, 'show', SHOW_MIGRATIONS, dir, (db) => {
      const row = firstRow(db, 'show');
      showIdSchema.parse(row.id);
      const taken = catalog.shows.list().map((show) => show.name);
      db.prepare('UPDATE show SET id = ?, name = ?, venue_id = ?, updated_at = ?').run(
        showId,
        freeName(nameSchema.parse(row.name), taken),
        venueId,
        at,
      );
    });

    if (!useExisting) catalog.venues.adopt(venueId, venuePath);
    try {
      catalog.shows.adopt(showId, showPath);
    } catch (error) {
      if (!useExisting) catalog.venues.delete(venueId);
      throw error;
    }
    return {
      show: catalog.shows.require(showId),
      venue: catalog.venues.require(venueId),
      venueImported: !useExisting,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Read the parts of a `.beaconshow` archive (`show.importParts`) without adding anything. */
export function readArchiveParts(archive: Uint8Array): PartsSource {
  const files = unpack(archive);
  const dir = mkdtempSync(join(tmpdir(), 'beacon-import-'));
  try {
    const showPath = join(dir, 'show.sqlite');
    const venuePath = join(dir, 'venue.sqlite');
    writeFileSync(showPath, files.show);
    writeFileSync(venuePath, files.venue);
    let source: PartsSource | undefined;
    prepare(venuePath, 'venue', VENUE_MIGRATIONS, dir, (venueDb) => {
      const venue = firstRow(venueDb, 'venue');
      prepare(showPath, 'show', SHOW_MIGRATIONS, dir, (showDb) => {
        source = readPartsSource({
          show: nameSchema.parse(firstRow(showDb, 'show').name),
          venue: { id: venueIdSchema.parse(venue.id), name: nameSchema.parse(venue.name) },
          venueDb,
          showDb,
        });
      });
    });
    if (!source) throw notAnExport();
    return source;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function notAnExport(): BeaconError {
  return BeaconError.validation('This is not a Beacon show file, or it is damaged');
}

function unpack(archive: Uint8Array): { show: Uint8Array; venue: Uint8Array } {
  let files: Record<string, Uint8Array>;
  let tooLarge = false;
  const seen = new Set<string>();
  try {
    files = unzipSync(archive, {
      filter: (file) => {
        const limit =
          file.name === 'manifest.json'
            ? MAX_MANIFEST_BYTES
            : file.name === 'show.sqlite' || file.name === 'venue.sqlite'
              ? MAX_IMPORT_DB_BYTES
              : 0;
        // Unknown and repeated entries are not unpacked.
        if (limit === 0 || seen.has(file.name)) return false;
        seen.add(file.name);
        if (file.originalSize > limit) {
          tooLarge = true;
          return false;
        }
        return true;
      },
    });
  } catch {
    throw notAnExport();
  }
  if (tooLarge) throw BeaconError.validation('The show file is too large');
  const { 'manifest.json': manifest, 'show.sqlite': show, 'venue.sqlite': venue } = files;
  if (!manifest || !show || !venue) throw notAnExport();
  let format: number;
  try {
    format = manifestSchema.parse(JSON.parse(Buffer.from(manifest).toString('utf8'))).format;
  } catch {
    throw notAnExport();
  }
  if (format > SHOW_EXPORT_FORMAT) throw tooNew();
  return { show, venue };
}

function tooNew(): BeaconError {
  return BeaconError.validation(
    'This show was exported by a newer version of Beacon. Update Beacon on this computer first.',
  );
}

/** Check one database of the archive, migrate it and let `change` adapt it. */
function prepare(
  path: string,
  kind: 'show' | 'venue',
  migrations: readonly Migration[],
  backupDir: string,
  change: (db: Db) => void,
): void {
  try {
    const probe = new Database(path, { readonly: true, fileMustExist: true });
    try {
      probe.pragma('trusted_schema = OFF');
      const version = probe.pragma('user_version', { simple: true }) as number;
      if (version > latestVersion(migrations)) throw tooNew();
      // Beacon's own files have only tables and indexes. A trigger or view could change data
      // behind Beacon's back later.
      const foreign = probe
        .prepare("SELECT 1 FROM sqlite_master WHERE type NOT IN ('table', 'index')")
        .get();
      if (version < 1 || foreign || probe.pragma('quick_check', { simple: true }) !== 'ok') {
        throw notAnExport();
      }
    } finally {
      probe.close();
    }
    const { db } = openDatabase(path, { kind, migrations, backupDir });
    try {
      db.transaction(() => change(db))();
      // One self-contained file, without the -wal beside it.
      db.pragma('journal_mode = DELETE');
    } finally {
      db.close();
    }
  } catch (error) {
    if (BeaconError.is(error)) throw error;
    if (error instanceof SchemaTooNewError) throw tooNew();
    throw notAnExport();
  }
}

function firstRow(db: Db, table: 'show' | 'venue'): { id: string; name: string } {
  const rows = db.prepare(`SELECT id, name FROM ${table}`).all() as { id: string; name: string }[];
  const [row] = rows;
  if (!row || rows.length !== 1) throw notAnExport();
  return row;
}

/** `name`, or "name (imported)", "name (imported 2)", ... when it is taken. */
function freeName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((other) => other.toLowerCase()));
  let candidate = name;
  for (let n = 1; used.has(candidate.toLowerCase()); n++) {
    const suffix = n === 1 ? ' (imported)' : ` (imported ${n})`;
    candidate = `${name.slice(0, 200 - suffix.length)}${suffix}`;
  }
  return candidate;
}
