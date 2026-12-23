import {
  complianceSchema,
  limitRuleDraftSchema,
  limitRuleIdSchema,
  limitRuleSchema,
  limitsSchema,
  newId,
} from '@beacon/core';
import type { ComplianceItem, LimitRule, LimitRuleId } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { findCompliance } from '../limits/compliance.js';
import { limitSetOf } from '../limits/limits-service.js';
import type { Services } from '../services.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** What is past a limit in the open show; `rules` checks other rules than the venue's. */
function compliance(services: Services, rules?: readonly LimitRule[]): ComplianceItem[] {
  const { program, rig, venueId } = openProgramReader(services);
  services.program.ensureFresh();
  const { limits } = services;
  return findCompliance({
    limits: rules ? { rules: [...rules], masters: [] } : limits.limits,
    set: rules ? limitSetOf(services.catalog.venues.handle(venueId), rules) : limits.set,
    program,
    fixtures: rig.fixtures(),
    levelOf: limits.levelOf,
    live: services.programmer.liveContents(),
    masters: {
      grand: services.live.grandMaster,
      cuelists: new Map(
        services.playback.snapshot().cuelists.map((list) => [list.cuelistId, list.master]),
      ),
    },
  });
}

/** Limits and what is past them (docs/design/limits.md). Editing goes through the commands. */
export function limitRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  return [
    defineRoute({
      method: 'GET',
      path: '/limits',
      summary: 'List the limits',
      description:
        "The limits on fixtures and masters of the open show's venue. Everyone may read them, so " +
        'every screen can show what is allowed.',
      tags: ['Limits'],
      auth: { permission: 'show.view' },
      response: limitsSchema,
      handler: () => {
        openProgramReader(services);
        return services.limits.limits;
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/compliance',
      summary: 'List what is past a limit',
      description:
        'Every value in Live, the cues, the presets and the masters of the open show that is past ' +
        'a limit, and the effects on limited fixtures that cannot be checked (`unchecked`).',
      tags: ['Limits'],
      auth: { permission: 'limits.manage' },
      response: complianceSchema,
      handler: () => ({ items: compliance(services) }),
    }),
    defineRoute({
      method: 'POST',
      path: '/limits/preview',
      summary: 'Try a limit without saving it',
      description:
        'How many values in cues and presets a limit would find, and how many in Live. Nothing ' +
        'is saved.',
      tags: ['Limits'],
      auth: { permission: 'limits.manage' },
      body: z.object({ rule: limitRuleDraftSchema, ruleId: limitRuleIdSchema.optional() }),
      response: z.object({
        stored: z.number().int().min(0),
        live: z.number().int().min(0),
        unchecked: z.number().int().min(0),
      }),
      handler: ({ body }) => {
        const rule = limitRuleSchema.parse({
          ...body.rule,
          id: body.ruleId ?? newId<LimitRuleId>(),
          order: 0,
        });
        const out = { stored: 0, live: 0, unchecked: 0 };
        for (const item of compliance(services, [rule])) {
          if (item.unchecked) out.unchecked++;
          else if (item.where.kind === 'live') out.live += item.fixtureIds.length;
          else out.stored += item.fixtureIds.length;
        }
        return out;
      },
    }),
  ];
}
