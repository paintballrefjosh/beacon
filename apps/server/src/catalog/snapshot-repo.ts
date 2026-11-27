import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BeaconError, newId, snapshotSchema } from '@beacon/core';
import type { Snapshot, SnapshotId, SnapshotReason } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { nowIso } from '../system/util.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SnapshotSource {
  show: { id: string; name: string; venueId: string; db: Db };
  venue: { id: string; name: string; db: Db };
}

/** Snapshot metadata as stored in `meta.json`: the public snapshot plus what it was taken from. */
export interface SnapshotMeta extends Snapshot {
  venueId: string;
  showName: string;
  venueName: string;
}

/**
 * Named and automatic snapshots (SPEC §13): `<dataDir>/snapshots/<id>/` holds consistent copies of
 * the show and venue files (made with SQLite's online backup API, so they are safe to take while
 * the files are open and being written) and a `meta.json`.
 */
export class SnapshotRepo {
  readonly #dir: string;
  readonly #now: () => number;
  readonly #listeners = new Set<(snapshot: Snapshot) => void>();

  constructor(dir: string, now: () => number) {
    this.#dir = dir;
    this.#now = now;
    mkdirSync(dir, { recursive: true });
  }

  /** Called after every snapshot is written (Auto-save resets its counters on any snapshot). */
  onCreated(listener: (snapshot: Snapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async create(
    source: SnapshotSource,
    name: string | undefined,
    kind: Snapshot['kind'] = 'manual',
    reason?: SnapshotReason,
  ): Promise<Snapshot> {
    const id = newId<SnapshotId>();
    const createdAt = nowIso(this.#now);
    const dir = join(this.#dir, id);
    mkdirSync(dir, { recursive: true });
    await source.show.db.backup(join(dir, 'show.sqlite'));
    await source.venue.db.backup(join(dir, 'venue.sqlite'));
    const snapshot = snapshotSchema.parse({
      id,
      showId: source.show.id,
      name: name ?? `${source.show.name} ${createdAt}`,
      kind,
      ...(reason ? { reason } : {}),
      createdAt,
    });
    const meta: SnapshotMeta = {
      ...snapshot,
      venueId: source.venue.id,
      showName: source.show.name,
      venueName: source.venue.name,
    };
    // meta.json is written last: a snapshot without it is an incomplete copy and is ignored.
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    for (const listener of [...this.#listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A listener never fails the snapshot.
      }
    }
    return snapshot;
  }

  /** Newest first; optionally only for one show. */
  list(showId?: string): Snapshot[] {
    const result: Snapshot[] = [];
    for (const entry of readdirSync(this.#dir)) {
      if (!UUID.test(entry)) continue;
      const meta = this.#readMeta(entry);
      if (meta && (!showId || meta.showId === showId)) result.push(meta);
    }
    return result
      .map((meta) => snapshotSchema.parse(meta))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  get(id: string): Snapshot | undefined {
    if (!UUID.test(id)) return undefined;
    const meta = this.#readMeta(id);
    return meta ? snapshotSchema.parse(meta) : undefined;
  }

  require(id: string): Snapshot {
    const snapshot = this.get(id);
    if (!snapshot) throw BeaconError.notFound('Snapshot not found', { snapshotId: id });
    return snapshot;
  }

  /** Remove a snapshot and its copied files (retention of automatic restore points). */
  delete(id: string): void {
    if (!UUID.test(id)) return;
    rmSync(join(this.#dir, id), { recursive: true, force: true });
  }

  /** Directory holding the copied files (`show.sqlite`, `venue.sqlite`, `meta.json`). */
  directory(id: string): string {
    this.require(id);
    return join(this.#dir, id);
  }

  #readMeta(id: string): SnapshotMeta | undefined {
    const file = join(this.#dir, id, 'meta.json');
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SnapshotMeta;
    } catch {
      return undefined;
    }
  }
}
