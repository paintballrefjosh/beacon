import { venueIdSchema, venueSceneSchema } from '@beacon/core';
import type { VenueId, VenueScene } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import type { z } from 'zod';

/** The stored scene document: the scene plus the venue id (every entity document has an `id`). */
export const sceneDocSchema = venueSceneSchema.extend({ id: venueIdSchema });
export type SceneDoc = z.infer<typeof sceneDocSchema>;

/** Unreferenced room models are kept this long so undo can bring a replaced model back. */
export const SCENE_MODEL_RETENTION_MS = 24 * 60 * 60 * 1000;

interface DataRow {
  data: string;
}

/** The scene of a venue, or the defaults when it was never changed. */
export function readScene(db: Db, venueId: VenueId): VenueScene {
  const row = db.prepare('SELECT data FROM scene WHERE id = ?').get(venueId) as DataRow | undefined;
  if (!row) return venueSceneSchema.parse({});
  const { id: _id, ...scene } = sceneDocSchema.parse(JSON.parse(row.data));
  return scene;
}

export function hasScene(db: Db, venueId: string): boolean {
  return db.prepare('SELECT 1 FROM scene WHERE id = ?').get(venueId) !== undefined;
}

export type ModelFormat = 'glb' | 'gltf';

export interface StoredModelFile {
  id: string;
  name: string;
  format: ModelFormat;
  bytes: Buffer;
}

/** Room model storage in the venue database (`scene_models`). */
export class SceneModels {
  constructor(readonly db: Db) {}

  put(model: StoredModelFile, createdAt: string): void {
    this.db
      .prepare(
        'INSERT INTO scene_models (id, name, format, bytes, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(model.id, model.name, model.format, model.bytes, createdAt);
  }

  get(id: string): StoredModelFile | undefined {
    return this.db
      .prepare('SELECT id, name, format, bytes FROM scene_models WHERE id = ?')
      .get(id) as StoredModelFile | undefined;
  }

  has(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM scene_models WHERE id = ?').get(id) !== undefined;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM scene_models WHERE id = ?').run(id);
  }

  /** Delete every model except `keep` that is older than `olderThanIso`. */
  prune(keep: string | undefined, olderThanIso: string): number {
    return this.db
      .prepare('DELETE FROM scene_models WHERE id IS NOT ? AND created_at < ?')
      .run(keep ?? null, olderThanIso).changes;
  }
}

export interface ProfileResource {
  name: string;
  mime: string;
  bytes: Buffer;
}

/** Pictures that belong to a profile (gobo images), in `profile_resources`. */
export class ProfileResources {
  constructor(readonly db: Db) {}

  put(profileId: string, resource: ProfileResource): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO profile_resources (profile_id, name, mime, bytes) VALUES (?, ?, ?, ?)',
      )
      .run(profileId, resource.name, resource.mime, resource.bytes);
  }

  get(profileId: string, name: string): ProfileResource | undefined {
    return this.db
      .prepare('SELECT name, mime, bytes FROM profile_resources WHERE profile_id = ? AND name = ?')
      .get(profileId, name) as ProfileResource | undefined;
  }

  names(profileId: string): string[] {
    return (
      this.db
        .prepare('SELECT name FROM profile_resources WHERE profile_id = ? ORDER BY name')
        .all(profileId) as { name: string }[]
    ).map((row) => row.name);
  }

  deleteFor(profileId: string): void {
    this.db.prepare('DELETE FROM profile_resources WHERE profile_id = ?').run(profileId);
  }
}
