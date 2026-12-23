import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cueIdSchema, cuelistIdSchema, limitRuleIdSchema, presetIdSchema } from '../../ids.js';
import {
  limitRuleDraftSchema,
  limitRuleSchema,
  masterLimitDraftSchema,
  masterLimitSchema,
} from '../../schemas/limit.js';

// Limits (docs/design/limits.md) live in the venue: every show in it follows them. Only holders
// of `limits.manage` edit them, and an AI client never does (`mcp: false`).

const managing = {
  category: 'venue',
  permission: 'limits.manage',
  undoable: true,
  mcp: false,
} as const;

export const limitCreate = defineCommand({
  ...managing,
  name: 'limit.create',
  title: 'Add a limit',
  description:
    'Add a rule on what values some fixtures may have, for every show in the venue. `report` ' +
    'lists what goes past it, `restrict` also keeps new changes inside. Values that are already ' +
    'past it are not changed (see `compliance.fix`). CONFLICT when it cannot be met together ' +
    'with another `restrict` rule on the same fixture.',
  input: z.object({ rule: limitRuleDraftSchema }),
  output: limitRuleSchema,
});

export const limitUpdate = defineCommand({
  ...managing,
  name: 'limit.update',
  idempotent: true,
  title: 'Change a limit',
  description: 'Replace everything a limit says, keeping its id and place. See `limit.create`.',
  input: z.object({ ruleId: limitRuleIdSchema, rule: limitRuleDraftSchema }),
  output: limitRuleSchema,
});

export const limitDelete = defineCommand({
  ...managing,
  name: 'limit.delete',
  title: 'Delete a limit',
  description: 'Delete a limit. Values it kept inside its range stay as they are.',
  input: z.object({ ruleId: limitRuleIdSchema }),
  output: z.object({ ruleId: limitRuleIdSchema, deleted: z.literal(true) }),
});

export const limitReorder = defineCommand({
  ...managing,
  name: 'limit.reorder',
  idempotent: true,
  title: 'Order the limits',
  description: 'Put the limits in this order (every id once). The order is only for the lists.',
  input: z.object({ ruleIds: z.array(limitRuleIdSchema).min(1).max(1000) }),
  output: z.array(limitRuleSchema),
});

export const masterLimitSet = defineCommand({
  ...managing,
  name: 'masterLimit.set',
  idempotent: true,
  title: 'Limit a master',
  description:
    'Set the range of the grand master (`grand`) or of a cuelist master, and whether Blackout is ' +
    'allowed. `limit: null` removes it. The level the master has now does not change.',
  input: z.object({
    master: z.union([z.literal('grand'), cuelistIdSchema]),
    limit: masterLimitDraftSchema.nullable(),
  }),
  output: z.object({ limit: masterLimitSchema.nullable() }),
});

export const complianceFix = defineCommand({
  ...managing,
  name: 'compliance.fix',
  title: 'Fix values past a limit',
  description:
    'Set the values in cues and presets of the open show that are past a limit to the nearest ' +
    'allowed value, in one undo step. Fixtures that got the value from a preset are unlinked ' +
    'from it for that kind of value. Without `cueIds` and `presetIds` it covers all of them; ' +
    '`ruleId` fixes for one limit only. Live values and effects that cannot be worked out are ' +
    'left alone.',
  input: z.object({
    ruleId: limitRuleIdSchema.optional(),
    cueIds: z.array(cueIdSchema).max(10_000).optional(),
    presetIds: z.array(presetIdSchema).max(10_000).optional(),
  }),
  output: z.object({
    cues: z.number().int().min(0),
    presets: z.number().int().min(0),
    values: z.number().int().min(0),
  }),
});

export const limitCommands = [
  limitCreate,
  limitUpdate,
  limitDelete,
  limitReorder,
  masterLimitSet,
  complianceFix,
] as const;
