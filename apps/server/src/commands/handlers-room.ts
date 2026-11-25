import {
  BeaconError,
  newId,
  normalizeRoomObject,
  roomCreate,
  roomDelete,
  roomMove,
  roomObjectSchema,
  roomUpdate,
} from '@beacon/core';
import type { CommandRegistry, RoomObject, RoomObjectId } from '@beacon/core';
import { readRoomObjectsByIds, roomOrderRange } from '../catalog/room.js';
import type { ServerContext } from '../services.js';
import { openRigSession } from './rig-support.js';

/** How long consecutive `room.move` calls on the same objects merge into one undo step. */
export const ROOM_MOVE_COALESCE_MS = 1000;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The fields a locked object still accepts. */
const LOCKED_OK = new Set(['id', 'locked', 'name']);

function validated(doc: unknown): RoomObject {
  const parsed = roomObjectSchema.safeParse(doc);
  if (!parsed.success) {
    throw BeaconError.validation(
      'Not a valid room object',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String),
        message: issue.message,
      })),
    );
  }
  return normalizeRoomObject(parsed.data);
}

function requireObjects(
  found: ReadonlyMap<string, RoomObject>,
  ids: readonly string[],
): Map<string, RoomObject> {
  if (new Set(ids).size !== ids.length) {
    throw BeaconError.validation('The same room object is listed twice');
  }
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw BeaconError.notFound(
      `Unknown room object${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`,
      { ids: missing },
    );
  }
  return new Map(found);
}

function lockedMessage(object: Pick<RoomObject, 'name' | 'type'>): string {
  return `The ${object.type}${object.name ? ` "${object.name}"` : ''} is locked. Unlock it first.`;
}

/** Bind the room object commands (SPEC §4.1, §10.2). */
export function registerRoomHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(roomCreate, (input, ctx) => {
    const s = openRigSession(ctx);
    // New objects go on top, in the order given, unless the caller says otherwise.
    let next = roomOrderRange(s.db).max;
    const created = input.objects.map((object) => {
      next += 1;
      return validated({ ...object, order: object.order ?? next, id: newId<RoomObjectId>() });
    });
    s.db.transaction(() =>
      s.writer.putMany(
        'room_objects',
        created.map((after) => ({ after, before: null })),
      ),
    )();
    ctx.recorder.summary = `Added ${plural(created.length, 'room object')}`;
    return { objects: created };
  });

  registry.register(roomUpdate, (input, ctx) => {
    const s = openRigSession(ctx);
    const ids = input.updates.map((update) => update.id);
    const found = requireObjects(readRoomObjectsByIds(s.db, ids), ids);
    const next = input.updates.map((update) => {
      const current = found.get(update.id) as RoomObject;
      const touched = Object.entries(update)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      if (current.locked && update.locked !== false) {
        if (touched.some((key) => !LOCKED_OK.has(key))) {
          throw BeaconError.conflict(lockedMessage(current), { id: current.id });
        }
      }
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(update)) {
        if (value === undefined) continue;
        if (value === null) delete merged[key];
        else merged[key] = value;
      }
      return validated(merged);
    });
    s.db.transaction(() =>
      s.writer.putMany(
        'room_objects',
        next.map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Updated ${plural(next.length, 'room object')}`;
    return { objects: next };
  });

  registry.register(roomMove, (input, ctx) => {
    const s = openRigSession(ctx);
    const ids = input.moves.map((move) => move.id);
    const found = requireObjects(readRoomObjectsByIds(s.db, ids), ids);
    const next = input.moves.map((move) => {
      const current = found.get(move.id) as RoomObject;
      if (current.locked) throw BeaconError.conflict(lockedMessage(current), { id: current.id });
      return validated({
        ...current,
        x: move.x ?? current.x,
        y: move.y ?? current.y,
        rotationDeg: move.rotationDeg ?? current.rotationDeg,
      });
    });
    s.db.transaction(() =>
      s.writer.putMany(
        'room_objects',
        next.map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Moved ${plural(ids.length, 'room object')}`;
    ctx.recorder.coalesce = {
      key: `room.move:${[...ids].sort().join(',')}`,
      windowMs: ROOM_MOVE_COALESCE_MS,
    };
    return { ids };
  });

  registry.register(roomDelete, (input, ctx) => {
    const s = openRigSession(ctx);
    const found = requireObjects(readRoomObjectsByIds(s.db, input.ids), input.ids);
    for (const object of found.values()) {
      if (object.locked) throw BeaconError.conflict(lockedMessage(object), { id: object.id });
    }
    s.db.transaction(() =>
      s.writer.remove(
        'room_objects',
        input.ids.map((id) => ({ id, before: found.get(id) })),
      ),
    )();
    ctx.recorder.summary = `Deleted ${plural(input.ids.length, 'room object')}`;
    return { ids: input.ids };
  });
}
