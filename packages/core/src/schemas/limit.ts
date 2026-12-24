import { z } from 'zod';
import { attributeNameSchema } from '../attributes.js';
import { cuelistIdSchema, fixtureIdSchema, groupIdSchema, limitRuleIdSchema } from '../ids.js';
import { nameSchema, normalizedSchema } from './common.js';
import { attributeFamily } from './preset-family.js';
import { presetCategoryIdSchema } from './preset.js';
import { CAPABILITY_KINDS } from './profile.js';

/**
 * Limits (docs/design/limits.md): what an admin allows on some fixtures, for every show in the
 * venue. `report` lists what goes past the limit, `restrict` also keeps it inside.
 */
export const LIMIT_MODES = ['report', 'restrict'] as const;
export const limitModeSchema = z.enum(LIMIT_MODES);
export type LimitMode = z.infer<typeof limitModeSchema>;

/** What a rule can cover as a whole. A range covers one of the first three. */
export const LIMIT_FAMILIES = ['Intensity', 'Position', 'Beam', 'Color', 'All'] as const;
export const limitFamilySchema = z.enum(LIMIT_FAMILIES);
export type LimitFamily = z.infer<typeof limitFamilySchema>;

/** The allowed range, normalized 0..1 like every value. An end left out is not limited. */
const limitRangeSchema = z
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

export const COLOR_TOLERANCES = ['exact', 'close', 'loose'] as const;
export const colorToleranceSchema = z.enum(COLOR_TOLERANCES);
export type ColorTolerance = z.infer<typeof colorToleranceSchema>;

export const limitColorSchema = z.object({
  name: nameSchema,
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a color is written #rrggbb'),
});
export type LimitColor = z.infer<typeof limitColorSchema>;

/** Only these colors, at any brightness. */
const limitColorsSchema = z.object({
  kind: z.literal('colors'),
  allowed: z.array(limitColorSchema).min(1).max(50),
  tolerance: colorToleranceSchema.default('close'),
});

/** None of these colors, at any brightness. */
const limitNotColorsSchema = z.object({
  kind: z.literal('notColors'),
  forbidden: z.array(limitColorSchema).min(1).max(50),
  tolerance: colorToleranceSchema.default('close'),
});

/** A function of a channel: every one of a kind (any strobe), or one by its name. */
export const limitFunctionSchema = z.union([
  z.object({ kind: z.enum(CAPABILITY_KINDS) }),
  z.object({ attribute: attributeNameSchema, name: nameSchema }),
]);
export type LimitFunction = z.infer<typeof limitFunctionSchema>;

/** None of these functions. */
const limitCapabilitiesSchema = z.object({
  kind: z.literal('capabilities'),
  forbidden: z.array(limitFunctionSchema).min(1).max(100),
});

/** Only values that a preset gives (of these categories, when named). */
const limitPresetsOnlySchema = z.object({
  kind: z.literal('presetsOnly'),
  categories: z.array(presetCategoryIdSchema).min(1).max(100).optional(),
});

export const limitConstraintSchema = z.discriminatedUnion('kind', [
  limitRangeSchema,
  limitColorsSchema,
  limitNotColorsSchema,
  limitCapabilitiesSchema,
  limitPresetsOnlySchema,
]);
export type LimitConstraint = z.infer<typeof limitConstraintSchema>;
export type LimitKind = LimitConstraint['kind'];
/** A rule about colors: only these, or none of these. */
export type LimitColorConstraint = Extract<LimitConstraint, { kind: 'colors' | 'notColors' }>;
/** What a value past a rule is about, when the rule is not a range. */
const pastKindSchema = z.enum(['colors', 'notColors', 'capabilities', 'presetsOnly']);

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
  constraint: limitConstraintSchema,
  /** A preset an admin approved may give values past this rule. */
  approvedPresetsMayExceed: z.boolean().default(false),
  /** Highlight stays inside the range too. */
  highlightObeys: z.boolean().default(true),
  /** Why the rule exists; shown when it stops someone. */
  notes: z.string().max(1000).optional(),
};

/** What a rule covers has to suit what it says. */
const suits = (rule: { attributes: unknown; constraint: { kind: string } }): boolean => {
  switch (rule.constraint.kind) {
    case 'range':
      return rule.attributes !== 'Color' && rule.attributes !== 'All';
    case 'colors':
    case 'notColors':
      return rule.attributes === 'Color';
    case 'capabilities':
      return rule.attributes === 'All';
    default:
      return true;
  }
};
const UNSUITED = {
  path: ['attributes'],
  message:
    'a range covers Intensity, Position, Beam or named attributes, colors cover Color and ' +
    'capabilities cover All',
};

export const limitRuleSchema = z
  .object({
    id: limitRuleIdSchema,
    ...limitRuleShape,
    order: z.number().int().min(0),
  })
  .refine(suits, UNSUITED);
export type LimitRule = z.infer<typeof limitRuleSchema>;

/** A rule as an admin writes it (the server gives it an id and a place). */
export const limitRuleDraftSchema = z.object(limitRuleShape).refine(suits, UNSUITED);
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

export const LIMIT_OUTCOMES = ['clamped', 'kept', 'refused', 'reported', 'override'] as const;

/**
 * One value that met a limit: kept inside it (`clamped`), left as it was while the rest of the
 * change was done (`kept`: a color or function has no nearest allowed value), the whole change not
 * done (`refused`), let through and listed (`reported`), or let through because an admin did it
 * (`override`).
 */
export const limitHitSchema = z.object({
  ruleId: z.string(),
  ruleName: z.string(),
  notes: z.string().optional(),
  outcome: z.enum(LIMIT_OUTCOMES),
  /** Empty for a master. */
  fixtureId: z.string(),
  attribute: z.string(),
  /** The level asked for and the nearest allowed one (ranges and masters). */
  asked: z.number().optional(),
  allowed: z.number().optional(),
  /** What the rule is about, when it is not a range. */
  constraint: pastKindSchema.optional(),
  /** The color (`#rrggbb`, or the name of one that is not allowed) or function asked for. */
  found: z.string().optional(),
  /** The names of the only colors allowed. */
  only: z.array(z.string()).optional(),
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
  /** What the rule is about, when it is not a range. */
  constraint: pastKindSchema.optional(),
  /** The colors (`#rrggbb`, or the names of ones that are not allowed) or functions found. */
  found: z.array(z.string()).optional(),
  /** The names of the only colors allowed. */
  only: z.array(z.string()).optional(),
  /** Approving this preset would make it fine. */
  approvable: z.string().optional(),
  /** Set when an admin accepted it as it is now. */
  accepted: z.object({ note: z.string(), by: z.string(), at: z.string() }).optional(),
  /** `compliance.fix` can set it right. */
  fixable: z.boolean(),
});
export type ComplianceItem = z.infer<typeof complianceItemSchema>;

/** `GET /compliance`. */
export const complianceSchema = z.object({
  items: z.array(complianceItemSchema),
  /** Presets that lost their approval because someone else changed them. */
  approvalsLost: z.array(
    z.object({ presetId: z.string(), name: z.string(), by: z.string(), at: z.string() }),
  ),
});

/**
 * What a limit did to one kind of value of some lights: the hits that differ only by light, with
 * the furthest value asked for.
 */
export const limitAuditHitSchema = limitHitSchema.omit({ fixtureId: true, notes: true }).extend({
  /** The first lights (not always all of them); none for a master. */
  fixtureIds: z.array(z.string()),
  /** How many lights there were. */
  lights: z.number().int().min(0),
});
export type LimitAuditHit = z.infer<typeof limitAuditHitSchema>;

/** The input of a `limit.hit` audit entry. */
export const limitAuditSchema = z.object({
  /** The command that met the limits. */
  command: z.string(),
  /** How many values met a limit. */
  count: z.number().int().min(0),
  hits: z.array(limitAuditHitSchema),
});
export type LimitAudit = z.infer<typeof limitAuditSchema>;

/** `GET /compliance/activity`: one change an admin made past a limit. */
export const limitActivitySchema = z.object({
  id: z.string(),
  at: z.string(),
  by: z.string(),
  via: z.string(),
  /** The command that was run. */
  command: z.string(),
  hits: z.array(limitAuditHitSchema),
});
export type LimitActivity = z.infer<typeof limitActivitySchema>;

/** `GET /compliance/activity`, newest first. */
export const limitActivityPageSchema = z.object({
  entries: z.array(limitActivitySchema),
  /** Pass as `before` for older entries; `null` when there are none. */
  nextCursor: z.string().nullable(),
});
export type LimitActivityPage = z.infer<typeof limitActivityPageSchema>;

/**
 * A known exception (show table `compliance_accepted`): one line of the Compliance page an admin
 * accepted. It holds for what was found then; a value that goes further is listed again.
 */
export const complianceAcceptedSchema = z.object({
  /** The line's id. */
  id: z.string().min(1).max(500),
  note: z.string().max(1000),
  by: z.string(),
  at: z.string(),
  low: z.number().optional(),
  high: z.number().optional(),
  found: z.array(z.string()).optional(),
  fixtureIds: z.array(z.string()),
});
export type ComplianceAccepted = z.infer<typeof complianceAcceptedSchema>;
export type Compliance = z.infer<typeof complianceSchema>;
