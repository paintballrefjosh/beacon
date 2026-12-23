import { z } from 'zod';
import { attributeCategorySchema, attributeNameSchema } from '../attributes.js';
import { effectIdSchema, fixtureIdSchema, groupIdSchema, presetIdSchema } from '../ids.js';
import { colorIntentSchema } from './color.js';
import { nameSchema } from './common.js';

export const EFFECT_KINDS = ['waveform', 'position-shape', 'color-chase', 'spatial'] as const;
export const WAVEFORMS = [
  'sine',
  'triangle',
  'square',
  'sawUp',
  'sawDown',
  'ramp',
  'random',
  'step',
] as const;
export const POSITION_SHAPES = ['circle', 'figure8', 'panWave', 'tiltWave', 'square'] as const;
export const GROUPING_DIRECTIONS = ['forward', 'reverse', 'bounce', 'center-out'] as const;

export const effectRateSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('hz'), hz: z.number().positive().max(100) }),
  /** Locked to the global tempo; e.g. 0.5 = half speed, 2 = double speed. */
  z.object({ mode: z.literal('tempo'), multiplier: z.number().positive().max(64) }),
]);
export type EffectRate = z.infer<typeof effectRateSchema>;

/** What one cycle of the rate is while Overlap is on: a pass over all fixtures, or one turn. */
export const EFFECT_OVERLAP_RATES = ['cycle', 'fixture'] as const;

/**
 * Overlap (SPEC §6): the fixtures take turns. `amount` 0 = one at a time, the next starts when the
 * one before it has finished; 1 = all start and run together.
 */
export const effectOverlapSchema = z.object({
  amount: z.number().min(0).max(1),
  per: z.enum(EFFECT_OVERLAP_RATES).default('cycle'),
});
export type EffectOverlapSetting = z.infer<typeof effectOverlapSchema>;

/** The fields of an effect (SPEC §6), before the cross-field checks. */
const effectShape = {
  id: effectIdSchema,
  name: nameSchema,
  targets: z.object({
    groupId: groupIdSchema.optional(),
    fixtureIds: z.array(fixtureIdSchema).optional(),
  }),
  kind: z.enum(EFFECT_KINDS),
  /** Attributes the effect drives: an explicit list or a whole category. */
  attributes: z.union([z.array(attributeNameSchema).min(1), attributeCategorySchema]),
  waveform: z.enum(WAVEFORMS).optional(),
  shape: z.enum(POSITION_SHAPES).optional(),
  colors: z.array(colorIntentSchema).min(1).optional(),
  rate: effectRateSchema,
  /** Amplitude. */
  size: z.number().min(0),
  /** Base value (relative effects add to the underlying value). */
  offset: z.number().default(0),
  mode: z.enum(['relative', 'absolute']).default('relative'),
  phase: z
    .object({
      start: z.number().min(0).max(360).default(0),
      spreadDeg: z.number().min(0).max(360).default(0),
    })
    .default({ start: 0, spreadDeg: 0 }),
  grouping: z
    .object({
      blocks: z.number().int().min(1).default(1),
      wings: z.number().int().min(1).default(1),
      direction: z.enum(GROUPING_DIRECTIONS).default('forward'),
    })
    .default({ blocks: 1, wings: 1, direction: 'forward' }),
  /** The fixtures take turns; replaces `phase.spreadDeg` while set. Ignored by spatial effects. */
  overlap: effectOverlapSchema.optional(),
  duty: z.number().min(0).max(1).optional(),
  fadeInSec: z.number().min(0).optional(),
  fadeOutSec: z.number().min(0).optional(),
  /**
   * The preset this effect was copied from when it was changed (SPEC §6). The copy gives way
   * where the preset is applied again.
   */
  unlinkedFrom: presetIdSchema.optional(),
  spatial: z
    .object({
      axis: z.enum(['x', 'y', 'radial']),
      widthM: z.number().positive(),
    })
    .optional(),
};

/** The kind-specific fields are required for their kind. */
function checkKind(
  fx: { kind: (typeof EFFECT_KINDS)[number] } & Partial<
    Record<'waveform' | 'shape' | 'colors' | 'spatial', unknown>
  >,
  ctx: z.RefinementCtx,
): void {
  const need = (ok: boolean, field: string, kind: string) => {
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: `${field} is required for ${kind} effects`,
      });
    }
  };
  if (fx.kind === 'waveform') need(fx.waveform !== undefined, 'waveform', 'waveform');
  if (fx.kind === 'position-shape') need(fx.shape !== undefined, 'shape', 'position-shape');
  if (fx.kind === 'color-chase') need(fx.colors !== undefined, 'colors', 'color-chase');
  if (fx.kind === 'spatial') need(fx.spatial !== undefined, 'spatial', 'spatial');
}

/** An effect (SPEC §6). The kind-specific fields are required for their kind. */
export const effectInstanceSchema = z.object(effectShape).superRefine((fx, ctx) => {
  if (!fx.targets.groupId && !(fx.targets.fixtureIds && fx.targets.fixtureIds.length > 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['targets'],
      message: 'an effect needs a groupId or at least one fixtureId',
    });
  }
  checkKind(fx, ctx);
});
export type EffectInstance = z.infer<typeof effectInstanceSchema>;

/**
 * An effect template (the effect library, SPEC §9.2): an {@link EffectInstance} whose `targets`
 * may be empty. Applying a template to the programmer fills the targets from the selection.
 */
export const effectTemplateSchema = z
  .object(effectShape)
  .superRefine((fx, ctx) => checkKind(fx, ctx));
export type EffectTemplate = z.infer<typeof effectTemplateSchema>;

/** An effect template as clients send it to create one: like {@link effectTemplateSchema} but the `id` is optional (the server assigns it). */
export const effectTemplateDraftSchema = z
  .object({ ...effectShape, id: effectIdSchema.optional() })
  .superRefine((fx, ctx) => checkKind(fx, ctx));
export type EffectTemplateDraft = z.input<typeof effectTemplateDraftSchema>;

/** An effect that plays somewhere: its own id, or `presetId:effectId` for one a preset gives. */
export const playingEffectIdSchema = z.string().min(1).max(200);
