import { roomObjectSchema } from '@beacon/core';
import type { RoomObject } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

interface DataRow {
  data: string;
}

/** The venue's room objects (set pieces), in drawing order (back to front). */
export function readRoomObjects(db: Db): RoomObject[] {
  const rows = db
    .prepare('SELECT data FROM room_objects ORDER BY z_order, id')
    .all() as DataRow[];
  return rows.map((row) => roomObjectSchema.parse(JSON.parse(row.data)));
}

/** Room objects by id; unknown ids are left out. */
export function readRoomObjectsByIds(db: Db, ids: readonly string[]): Map<string, RoomObject> {
  const found = new Map<string, RoomObject>();
  const stmt = db.prepare('SELECT data FROM room_objects WHERE id = ?');
  for (const id of ids) {
    const row = stmt.get(id) as DataRow | undefined;
    if (row) found.set(id, roomObjectSchema.parse(JSON.parse(row.data)));
  }
  return found;
}

/** The highest and lowest drawing order in use (0 when there are no objects). */
export function roomOrderRange(db: Db): { min: number; max: number } {
  const row = db
    .prepare('SELECT MIN(z_order) AS min, MAX(z_order) AS max FROM room_objects')
    .get() as { min: number | null; max: number | null };
  return { min: row.min ?? 0, max: row.max ?? 0 };
}
