import { venueIdSchema, venuePlanSchema } from '@beacon/core';
import type { VenueId, VenuePlan } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import type { z } from 'zod';

/** The stored plan document: the plan plus the venue id (every entity document has an `id`). */
export const planDocSchema = venuePlanSchema.extend({ id: venueIdSchema });
export type PlanDoc = z.infer<typeof planDocSchema>;

export const PLAN_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const;
export type PlanImageMime = (typeof PLAN_IMAGE_MIMES)[number];

/** Unreferenced images are kept this long so undo can bring a replaced background back. */
export const PLAN_IMAGE_RETENTION_MS = 24 * 60 * 60 * 1000;

interface DataRow {
  data: string;
}

/** The plan of a venue, or the defaults when it was never changed. */
export function readPlan(db: Db, venueId: VenueId): VenuePlan {
  const row = db.prepare('SELECT data FROM plan WHERE id = ?').get(venueId) as DataRow | undefined;
  if (!row) return venuePlanSchema.parse({});
  const { id: _id, ...plan } = planDocSchema.parse(JSON.parse(row.data));
  return plan;
}

export interface StoredImage {
  id: string;
  mime: PlanImageMime;
  bytes: Buffer;
}

/** Image storage in the venue database (`plan_images`). */
export class PlanImages {
  constructor(readonly db: Db) {}

  put(image: StoredImage, createdAt: string): void {
    this.db
      .prepare('INSERT INTO plan_images (id, mime, bytes, created_at) VALUES (?, ?, ?, ?)')
      .run(image.id, image.mime, image.bytes, createdAt);
  }

  get(id: string): StoredImage | undefined {
    const row = this.db.prepare('SELECT id, mime, bytes FROM plan_images WHERE id = ?').get(id) as
      { id: string; mime: PlanImageMime; bytes: Buffer } | undefined;
    return row;
  }

  has(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM plan_images WHERE id = ?').get(id) !== undefined;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM plan_images WHERE id = ?').run(id);
  }

  /** Delete every image except `keep` that is older than `olderThanIso`. */
  prune(keep: string | undefined, olderThanIso: string): number {
    return this.db
      .prepare('DELETE FROM plan_images WHERE id IS NOT ? AND created_at < ?')
      .run(keep ?? null, olderThanIso).changes;
  }
}
