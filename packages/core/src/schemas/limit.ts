import { z } from 'zod';
import { attributeNameSchema } from '../attributes.js';
import { cuelistIdSchema, fixtureIdSchema, groupIdSchema, limitRuleIdSchema } from '../ids.js';
import { nameSchema, normalizedSchema } from './common.js';
import { attributeFamily } from './preset-family.js';

/**
 * Limits (docs/design/limits.md): what an admin allows on some fixtures, for every show in the
 * venue. `report` lists what goes past the limit, `restrict` also keeps it inside.
 */
export const LIMIT_MODES = ['report', 'restrict'] as const;
export const limitModeSchema = z.enum(LIMIT_MODES);
export type LimitMode = z.infer<typeof limitModeSchema>;

/** The families a range can cover as a whole. Color is not a number and gets its own rules. */
export const LIMIT_FAMILIES = ['Intensity', 'Position', 'Beam'] as const;
export const limitFamilySchema = z.enum(LIMIT_FAMILIES);
export type LimitFamily = z.infer<typeof limitFamilySchema>;

/** The allowed range, normalized 0..1 like every value. An end left out is not limited. */
export const limitRangeSchema = z
  .object({
    kind: z.literal('range'),
    min: normalizedSchema.optional(),
    max: normalizedSchema.optional(),
  })
  .refine((range) => range.min !== undefined || range.max !== undefined, {
    message: 'give a lowest or a highest allowed value',
  })
  .refine((range) => (range.min ?? 0) <= (range.max ?? 1), {
    message: 'the lowest allowed value is above the highest',
  });

const limitRuleShape = {
  name: nameSchema,
  enabled: z.boolean().default(true),
  mode: limitModeSchema,
  /** The fixtures it covers: all of these together. A group is followed as it changes. */
  applyTo: z
    .object({
      fixtureIds: z.array(fixtureIdSchema).max(5000).default([]),
      groupIds: z.array(groupIdSchema).max(500).default([]),
      tags: z.array(z.string().min(1).max(50)).max(100).default([]),
    })
    .refine((to) => to.fixtureIds.length + to.groupIds.length + to.tags.length > 0, {
      message: 'choose at least one fixture, group or tag',
    }),
  /** A whole family, or named attributes (every cell of a fixture). */
  attributes: z.union([
    limitFamilySchema,
    z
      .array(
        attributeNameSchema.refine((name) => attributeFamily(name) !== 'Color', {
          message: 'color attributes cannot have a range',
        }),
      )
      .min(1)
      .max(50),
  ]),
  constraint: limitRangeSchema,
  /** Highlight stays inside the range too. */
  highlightObeys: z.boolean().default(true),
  /** Why the rule exists; shown when it stops someone. */
  notes: z.string().max(1000).optional(),
};

export const limitRuleSchema = z.object({
  id: limitRuleIdSchema,
  ...limitRuleShape,
  order: z.number().int().min(0),
});
export type LimitRule = z.infer<typeof limitRuleSchema>;

/** A rule as an admin writes it (the server gives it an id and a place). */
export const limitRuleDraftSchema = z.object(limitRuleShape);
export type LimitRuleDraft = z.infer<typeof limitRuleDraftSchema>;

const masterLimitShape = {
  mode: limitModeSchema,
  min: normalizedSchema.optional(),
  max: normalizedSchema.optional(),
  /** Grand master only: may Blackout be switched on? */
  blackout: z.enum(['allow', 'deny']).default('allow'),
};
const upright = (limit: { min?: number | undefined; max?: number | undefined }): boolean =>
  (limit.min ?? 0) <= (limit.max ?? 1);
const UPSIDE_DOWN = { message: 'the lowest allowed value is above the highest' };

/** The limits of the grand master (`grand`) or of one cuelist's master. */
export const masterLimitSchema = z
  .object({ id: z.union([z.literal('grand'), cuelistIdSchema]), ...masterLimitShape })
  .refine(upright, UPSIDE_DOWN);
export const masterLimitDraftSchema = z.object(masterLimitShape).refine(upright, UPSIDE_DOWN);
export type MasterLimit = z.infer<typeof masterLimitSchema>;

/** `GET /limits`. */
export const limitsSchema = z.object({
  rules: z.array(limitRuleSchema),
  masters: z.array(masterLimitSchema),
});
export type Limits = z.infer<typeof limitsSchema>;

export const LIMIT_OUTCOMES = ['clamped', 'refused', 'reported', 'override'] as const;

/**
 * One value that met a limit: kept inside it (`clamped`), not done (`refused`), let through and
 * listed (`reported`), or let through because an admin did it (`override`).
 */
export const limitHitSchema = z.object({
  ruleId: z.string(),
  ruleName: z.string(),
  notes: z.string().optional(),
  outcome: z.enum(LIMIT_OUTCOMES),
  /** Empty for a master. */
  fixtureId: z.string(),
  attribute: z.string(),
  asked: z.number(),
  allowed: z.number(),
  /** The preset the fixture was unlinked from to keep it inside the limit. */
  presetId: z.string().optional(),
});
export type LimitHit = z.infer<typeof limitHitSchema>;

/** What a command did because of limits: sent to who ran it on the `limits` topic. */
export const limitNoticeSchema = z.object({
  command: z.string(),
  /** Set when it was a console, whose messages go to everyone who runs playback. */
  by: z.string().optional(),
  hits: z.array(limitHitSchema),
});
export type LimitNotice = z.infer<typeof limitNoticeSchema>;

/** Where a value past a limit is. */
export const complianceWhereSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('live'), who: z.string() }),
  z.object({
    kind: z.literal('cue'),
    cueId: z.string(),
    number: z.string(),
    name: z.string(),
    cuelistId: z.string(),
    cuelistName: z.string(),
  }),
  z.object({
    kind: z.literal('preset'),
    presetId: z.string(),
    name: z.string(),
    category: z.string(),
  }),
  z.object({ kind: z.literal('master'), master: z.string(), name: z.string() }),
]);
export type ComplianceWhere = z.infer<typeof complianceWhereSchema>;

/** One line of the Compliance page: a rule, a place, an attribute and the fixtures past it. */
export const complianceItemSchema = z.object({
  id: z.string(),
  where: complianceWhereSchema,
  ruleId: z.string(),
  ruleName: z.string(),
  mode: limitModeSchema,
  fixtureIds: z.array(z.string()),
  attribute: z.string(),
  /** The lowest and highest value found, and the nearest allowed value; absent when unchecked. */
  low: z.number().optional(),
  high: z.number().optional(),
  allowed: z.number().optional(),
  /** The effect that goes past it, or that could not be worked out (`unchecked`). */
  effectName: z.string().optional(),
  unchecked: z.boolean().default(false),
  /** `compliance.fix` can set it right. */
  fixable: z.boolean(),
});
export type ComplianceItem = z.infer<typeof complianceItemSchema>;

/** `GET /compliance`. */
export const complianceSchema = z.object({ items: z.array(complianceItemSchema) });
export type Compliance = z.infer<typeof complianceSchema>;
