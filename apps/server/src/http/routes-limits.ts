import {
  complianceSchema,
  limitRuleDraftSchema,
  limitRuleIdSchema,
  limitRuleSchema,
  limitsSchema,
  newId,
} from '@beacon/core';
import type { LimitRuleId } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { currentCompliance } from '../limits/compliance.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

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
      handler: () => ({
        items: currentCompliance(services),
        approvalsLost: openProgramReader(services)
          .program.presets()
          .flatMap(({ id, name, approvalLost }) =>
            approvalLost ? [{ presetId: id, name, ...approvalLost }] : [],
          ),
      }),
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
        /** How many of `stored` the Fix button can set right. */
        fixable: z.number().int().min(0),
      }),
      handler: ({ body }) => {
        const rule = limitRuleSchema.parse({
          ...body.rule,
          id: body.ruleId ?? newId<LimitRuleId>(),
          order: 0,
        });
        const out = { stored: 0, live: 0, unchecked: 0, fixable: 0 };
        for (const item of currentCompliance(services, [rule])) {
          if (item.unchecked) out.unchecked++;
          else if (item.where.kind === 'live') out.live += item.fixtureIds.length;
          else {
            out.stored += item.fixtureIds.length;
            if (item.fixable) out.fixable += item.fixtureIds.length;
          }
        }
        return out;
      },
    }),
  ];
}
