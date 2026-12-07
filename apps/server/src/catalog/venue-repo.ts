import {
  BeaconError,
  STAGE_CAPTION_SIZE_M,
  newId,
  roomLabelWidth,
  venueSchema,
  venueSettingsSchema,
} from '@beacon/core';
import type { FixtureValues, HouseLookTarget, Venue, VenueId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { VENUE_MIGRATIONS } from '../db/migrations.js';
import { HOUSE_LOOK_DEFAULT, createHouseLightsPreset } from './house-look.js';
import { readPlan } from './plan.js';
import { hasScene, readScene } from './scene.js';
import { nowIso } from '../system/util.js';
import { FileRepo } from './file-repo.js';
import type { FileRepoOptions } from './file-repo.js';

interface VenueRow {
  id: string;
  name: string;
  notes: string | null;
  settings: string;
  plan: string | null;
  created_at: string;
  updated_at: string;
}

function hasPlan(db: Db, id: string): boolean {
  return db.prepare('SELECT 1 FROM plan WHERE id = ?').get(id) !== undefined;
}

function readVenue(db: Db): Venue {
  const row = db.prepare('SELECT * FROM venue LIMIT 1').get() as VenueRow | undefined;
  if (!row) throw new Error('venue file has no venue row');
  return venueSchema.parse({
    id: row.id,
    name: row.name,
    ...(row.notes ? { notes: row.notes } : {}),
    settings: venueSettingsSchema.parse(JSON.parse(row.settings)),
    ...(hasPlan(db, row.id) ? { plan: readPlan(db, row.id as VenueId) } : {}),
    ...(hasScene(db, row.id) ? { scene: readScene(db, row.id as VenueId) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export interface NewVenue {
  name: string;
  notes?: string | undefined;
  createHouseLook: boolean;
  /**
   * The seeded stage captions in the creator's language (the migration that seeds them only
   * knows the English UPSTAGE / AUDIENCE).
   */
  captions?: { upstage: string; audience: string } | undefined;
}

/** `<dataDir>/venues/<id>.sqlite`, one file per venue. */
export class VenueRepo extends FileRepo {
  constructor(options: Omit<FileRepoOptions, 'kind' | 'migrations'>) {
    super({ ...options, kind: 'venue', migrations: VENUE_MIGRATIONS });
  }

  list(): Venue[] {
    return this.tryOpenAll((db) => readVenue(db)).sort(
      (a, b) => a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt),
    );
  }

  get(id: string): Venue | undefined {
    return this.exists(id) ? readVenue(this.open(id)) : undefined;
  }

  require(id: string): Venue {
    const venue = this.get(id);
    if (!venue) throw BeaconError.notFound('Venue not found', { venueId: id });
    return venue;
  }

  create(input: NewVenue): Venue {
    const id = newId<VenueId>();
    const at = nowIso(this.options.now);
    const db = this.open(id, true);
    // With the house look on: the "House Lights" preset now, the "House" cuelist in every show
    // created later (see house-look.ts).
    const settings = venueSettingsSchema.parse({
      createHouseLook: input.createHouseLook,
      houseLook: input.createHouseLook ? HOUSE_LOOK_DEFAULT : null,
    });
    db.prepare(
      `INSERT INTO venue (id, name, notes, settings, plan, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    ).run(id, input.name, input.notes ?? null, JSON.stringify(settings), at, at);
    if (input.createHouseLook) createHouseLightsPreset(db);
    if (input.captions) translateCaptions(db, input.captions);
    return this.require(id);
  }

  rename(id: string, name: string): Venue {
    this.require(id);
    this.open(id)
      .prepare('UPDATE venue SET name = ?, updated_at = ? WHERE id = ?')
      .run(name, nowIso(this.options.now), id);
    return this.require(id);
  }

  /** Point the venue's house look at a cuelist/cue number, or clear it with `null`. */
  setHouseLook(id: string, houseLook: HouseLookTarget | null): Venue {
    const venue = this.require(id);
    const settings = venueSettingsSchema.parse({ ...venue.settings, houseLook });
    this.open(id)
      .prepare('UPDATE venue SET settings = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(settings), nowIso(this.options.now), id);
    return this.require(id);
  }

  /** Replace the venue's parked values (`fixture.park`, SPEC §5.1). */
  setParked(id: string, parked: FixtureValues): Venue {
    const venue = this.require(id);
    const settings = venueSettingsSchema.parse({ ...venue.settings, parked });
    this.open(id)
      .prepare('UPDATE venue SET settings = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(settings), nowIso(this.options.now), id);
    return this.require(id);
  }

  delete(id: string): void {
    this.require(id);
    this.removeFile(id);
  }
}

/** Rename the freshly seeded UPSTAGE / AUDIENCE captions (their width follows the text). */
function translateCaptions(db: Db, captions: { upstage: string; audience: string }): void {
  const names: Record<string, string> = { UPSTAGE: captions.upstage, AUDIENCE: captions.audience };
  const rows = db.prepare('SELECT id, data FROM room_objects').all() as {
    id: string;
    data: string;
  }[];
  const update = db.prepare('UPDATE room_objects SET data = ? WHERE id = ?');
  for (const row of rows) {
    const object = JSON.parse(row.data) as { type?: string; name?: string };
    const name = object.type === 'label' && object.name ? names[object.name] : undefined;
    if (!name || name === object.name) continue;
    const next = { ...object, name, widthM: roomLabelWidth(name, STAGE_CAPTION_SIZE_M) };
    update.run(JSON.stringify(next), row.id);
  }
}
