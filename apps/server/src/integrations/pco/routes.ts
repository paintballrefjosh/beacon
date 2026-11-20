import {
  pcoIdSchema,
  pcoPlanItemSchema,
  pcoPlanSummarySchema,
  pcoServiceTypeSchema,
  pcoStatusSchema,
} from '@beacon/core';
import { z } from 'zod';
import type { RouteDeps } from '../../http/deps.js';
import { defineRoute } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';

const TAG = 'Planning Center';

/**
 * `GET /integrations/pco...` (SPEC §12.2): the connection status and a read-only view of
 * Planning Center Services for the import dialog. Connecting, testing, importing and re-syncing
 * are the `pco.*` commands (`POST /commands/{name}`). Reading needs `program.edit`: it exposes
 * the church's Planning Center data, which only someone who can import it needs.
 */
export function pcoRoutes(deps: RouteDeps): RouteDef[] {
  const { pco } = deps.services;
  return [
    defineRoute({
      method: 'GET',
      path: '/integrations/pco',
      summary: 'Planning Center connection status',
      description:
        '`{ configured, appId, lastTest }`. The secret is never returned. `lastTest` is the ' +
        'outcome of the last `pco.configure` / `pco.test`.',
      tags: [TAG],
      auth: { permission: 'program.edit' },
      response: pcoStatusSchema,
      handler: () => pco.status(),
    }),

    defineRoute({
      method: 'GET',
      path: '/integrations/pco/service-types',
      summary: 'Planning Center service types',
      description: 'The (non-archived) service types of the connected Planning Center account.',
      tags: [TAG],
      auth: { permission: 'program.edit' },
      response: z.array(pcoServiceTypeSchema),
      handler: () => pco.listServiceTypes(),
    }),

    defineRoute({
      method: 'GET',
      path: '/integrations/pco/service-types/:id/plans',
      summary: 'Plans of a service type',
      description:
        'Upcoming plans soonest first (`future=true`, the default), or the most recent plans ' +
        '(`future=false`). `limit` 1-100, default 25.',
      tags: [TAG],
      auth: { permission: 'program.edit' },
      params: z.object({ id: pcoIdSchema }),
      query: z.object({
        future: z.enum(['true', 'false']).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }),
      response: z.array(pcoPlanSummarySchema),
      handler: ({ params, query }) =>
        pco.listPlans(params.id, {
          future: query.future !== 'false',
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        }),
    }),

    defineRoute({
      method: 'GET',
      path: '/integrations/pco/plans/:planId/items',
      summary: 'Items of a plan',
      description:
        'The plan items in order, normalized: `{ id, sequence, title, type: song|header|media|item, ' +
        'length (s), description, servicePosition: pre|during|post, songKey?, notes: ' +
        '[{ category, text }] }`. Planning Center addresses plans under their service type, so ' +
        '`serviceTypeId` is required.',
      tags: [TAG],
      auth: { permission: 'program.edit' },
      params: z.object({ planId: pcoIdSchema }),
      query: z.object({ serviceTypeId: pcoIdSchema }),
      response: z.array(pcoPlanItemSchema),
      handler: ({ params, query }) => pco.listItems(query.serviceTypeId, params.planId),
    }),
  ];
}
