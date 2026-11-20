import { timecodeSourceStatusSchema } from '@beacon/core';
import { z } from 'zod';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/**
 * `GET /timecode` (M8-A1): the timecode sources, i.e. the internal generator and every enabled
 * MIDI surface with `mtcIn`, with their live position. Statuses are also pushed on the
 * `timecode` WebSocket topic. The generator is driven with the `timecode.internal.*` commands.
 */
export function timecodeRoutes(deps: RouteDeps): RouteDef[] {
  const { timecode } = deps.services;
  return [
    defineRoute({
      method: 'GET',
      path: '/timecode',
      summary: 'Timecode sources',
      description:
        'Every timecode source `{ id, kind: "mtc" | "internal", name, running, timecode, frames, ' +
        'rate, direction, lastAt }`: the internal generator (id `internal`) and the MIDI ' +
        'surfaces with `mtcIn` (id = the surface id). Cuelists follow a source through ' +
        '`cuelist.update { timecode: { source } }`.',
      tags: ['Timecode'],
      auth: { permission: 'show.view' },
      response: z.array(timecodeSourceStatusSchema),
      handler: () => timecode.sources(),
    }),
  ];
}
