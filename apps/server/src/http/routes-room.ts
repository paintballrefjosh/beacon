import { roomObjectSchema } from '@beacon/core';
import { z } from 'zod';
import { readRoomObjects } from '../catalog/room.js';
import { openRigReader } from '../commands/rig-support.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** The room objects (set pieces) of the open show's venue (SPEC §4.1, §10.2). */
export function roomRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  return [
    defineRoute({
      method: 'GET',
      path: '/room-objects',
      summary: 'List the room objects',
      description:
        "The set pieces drawn on the plan and shown in 3D for the open show's venue: shapes, " +
        'trusses, battens, pipes, people, chairs, instruments and labels, in drawing order ' +
        '(back to front). Plan coordinates: meters, origin at downstage centre, +x ' +
        'audience-right, +y upstage; `x`/`y` is the centre and `rotationDeg` is ' +
        'counter-clockwise seen from above. Edit them with the `room.*` commands.',
      tags: ['Plan'],
      auth: { permission: 'show.view' },
      response: z.array(roomObjectSchema),
      handler: () => readRoomObjects(openRigReader(services).rig.db),
    }),
  ];
}
