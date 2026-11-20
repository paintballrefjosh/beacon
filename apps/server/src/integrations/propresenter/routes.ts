import {
  proPresenterConnectionIdSchema,
  proPresenterConnectionViewSchema,
  proPresenterPresentationViewSchema,
  proPresenterTriggerSchema,
} from '@beacon/core';
import { z } from 'zod';
import type { RouteDeps } from '../../http/deps.js';
import { defineRoute } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';

const idParams = z.object({ id: proPresenterConnectionIdSchema });

/**
 * `GET /integrations/propresenter...` (SPEC §12.2): the ProPresenter connections with their
 * live status, the open show's trigger rules and the slides of a connection's current
 * presentation (to build rules by picking). Writes are the `propresenter.*` and
 * `propresenterTrigger.*` commands (`POST /commands/{name}`).
 */
export function propresenterRoutes(deps: RouteDeps): RouteDef[] {
  const { propresenter } = deps.services;
  return [
    defineRoute({
      method: 'GET',
      path: '/integrations/propresenter',
      summary: 'List ProPresenter connections',
      description:
        'Every ProPresenter connection with its live status `{ state: connected | connecting | ' +
        'error | disabled, mode?: stream | poll, error?, version?, presentation?: { uuid, name ' +
        '}, slideIndex?, lastEventAt }`. Edit them with the `propresenter.*` commands.',
      tags: ['Integrations'],
      auth: { permission: 'show.view' },
      response: z.array(proPresenterConnectionViewSchema),
      handler: () => propresenter.views(),
    }),

    defineRoute({
      method: 'GET',
      path: '/integrations/propresenter/triggers',
      summary: 'ProPresenter triggers of the open show',
      description:
        "The open show's ProPresenter trigger rules in evaluation order (empty when no show is " +
        'open). Edit them with the `propresenterTrigger.*` commands.',
      tags: ['Integrations'],
      auth: { permission: 'show.view' },
      response: z.array(proPresenterTriggerSchema),
      handler: () => propresenter.triggers(),
    }),

    defineRoute({
      method: 'GET',
      path: '/integrations/propresenter/:id/presentation',
      summary: "A connection's current presentation and its slides",
      description:
        'Reads the presentation that is active on that ProPresenter machine right now: its ' +
        'slides with 0-based index, label, group and text, and the current slide index. ' +
        'CONFLICT if the connection is disabled or not connected, or nothing is active.',
      tags: ['Integrations'],
      auth: { permission: 'show.view' },
      params: idParams,
      response: proPresenterPresentationViewSchema,
      handler: ({ params }) => propresenter.presentationOf(params.id),
    }),
  ];
}
