import { z } from 'zod';
import { defineCommand } from '../define.js';
import { roomObjectIdSchema } from '../../ids.js';
import { roomFieldSchemas, roomObjectInputSchema, roomObjectSchema } from '../../schemas/room.js';

// Room objects (set pieces on the 2D plan and in 3D) belong to the venue, like fixture
// positions, so they use the same permission as positioning fixtures (`patch.edit`). Every bulk
// command is atomic: if any item is rejected nothing changes. A locked object (`locked: true`)
// cannot be moved, resized, recolored or deleted; unlock it with `room.update` first.

const MAX_BULK = 500;

const roomIds = z.array(roomObjectIdSchema).min(1).max(MAX_BULK);

const objectsResult = z.object({ objects: z.array(roomObjectSchema) });

export const roomCreate = defineCommand({
  name: 'room.create',
  title: 'Add room objects',
  description:
    "Add room objects (set pieces) to the open show's venue: a stage deck or riser (`stage`, `heightM` is " +
    'the deck height; the venue starts with one stage and the UPSTAGE and AUDIENCE text labels, all ' +
    'editable and deletable), shapes (rectangle, ellipse, line, polyline), ' +
    'a truss, batten or pipe that can hang fixtures (set `elevationM`), people with a name such as ' +
    '"Vocal 1", chairs and rows of chairs (`count`, `spacingM`), drum kit, piano, keyboard, podium, ' +
    'projection screen and text labels. Coordinates are plan meters (origin downstage centre, x ' +
    "audience-right, y upstage, z up); `x`/`y` is the object's centre, `widthM` is along its own " +
    'x axis, `depthM` along its own y axis, `heightM` upward from `elevationM` (default floor). ' +
    '`rotationDeg` turns it counter-clockwise seen from above; at 0 its front faces the audience. ' +
    'Lines and polylines give `points` relative to their centre. A new object is drawn above the ' +
    'others unless `order` is given.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ objects: z.array(roomObjectInputSchema).min(1).max(MAX_BULK) }),
  output: objectsResult,
});

/** Fields `room.update` can change (omitted means unchanged). */
export const roomChangesShape = {
  name: roomFieldSchemas.name.optional(),
  x: roomFieldSchemas.x.optional(),
  y: roomFieldSchemas.y.optional(),
  widthM: roomFieldSchemas.widthM.optional(),
  depthM: roomFieldSchemas.depthM.optional(),
  heightM: roomFieldSchemas.heightM.optional(),
  rotationDeg: roomFieldSchemas.rotationDeg.optional(),
  /** `null` clears the color (back to the type's default). */
  color: roomFieldSchemas.color.nullable().optional(),
  /** `null` clears the elevation (on the floor). */
  elevationM: roomFieldSchemas.elevationM.nullable().optional(),
  locked: roomFieldSchemas.locked.optional(),
  order: roomFieldSchemas.order.optional(),
  points: roomFieldSchemas.points.optional(),
  count: roomFieldSchemas.count.optional(),
  spacingM: roomFieldSchemas.spacingM.optional(),
};

export const roomUpdate = defineCommand({
  name: 'room.update',
  idempotent: true,
  title: 'Update room objects',
  description:
    'Bulk partial update: each entry names a room object and the fields to change (name, ' +
    'position, size, rotation, color, elevation, lock, drawing order, points, chair count and ' +
    'spacing). A locked object only accepts `locked` and `name`. Use `room.move` to move or ' +
    'rotate many objects at once.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({
    updates: z
      .array(z.object({ id: roomObjectIdSchema, ...roomChangesShape }))
      .min(1)
      .max(MAX_BULK),
  }),
  output: objectsResult,
});

export const roomMove = defineCommand({
  name: 'room.move',
  idempotent: true,
  title: 'Move room objects',
  description:
    'Set the position (`x`, `y`, plan meters) and/or rotation (`rotationDeg`, counter-clockwise ' +
    'seen from above) of room objects: the way to move or rotate a multi-selection. Built for ' +
    'dragging in the 2D plan; consecutive moves of the same objects by the same actor within ' +
    'about a second become one undo step.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({
    moves: z
      .array(
        z.object({
          id: roomObjectIdSchema,
          x: roomFieldSchemas.x.optional(),
          y: roomFieldSchemas.y.optional(),
          rotationDeg: roomFieldSchemas.rotationDeg.optional(),
        }),
      )
      .min(1)
      .max(MAX_BULK),
  }),
  output: z.object({ ids: z.array(roomObjectIdSchema) }),
});

export const roomDelete = defineCommand({
  name: 'room.delete',
  destructive: true,
  title: 'Delete room objects',
  description:
    'Delete room objects. Fails (NOT_FOUND) without deleting anything if any id is unknown, and ' +
    '(CONFLICT) if any is locked.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ ids: roomIds }),
  output: z.object({ ids: z.array(roomObjectIdSchema) }),
});

export const roomCommands = [roomCreate, roomUpdate, roomMove, roomDelete] as const;
