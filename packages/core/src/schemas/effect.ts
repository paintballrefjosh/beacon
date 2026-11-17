import { z } from 'zod';
import { attributeCategorySchema, attributeNameSchema } from '../attributes.js';
import { effectIdSchema, fixtureIdSchema, groupIdSchema } from '../ids.js';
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

/** An effect (SPEC §6). The kind-specific fields are required for their kind. */
export const effectInstanceSchema = z
  .object({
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
    duty: z.number().min(0).max(1).optional(),
    fadeInSec: z.number().min(0).optional(),
    fadeOutSec: z.number().min(0).optional(),
    spatial: z
      .object({
        axis: z.enum(['x', 'y', 'radial']),
        widthM: z.number().positive(),
      })
      .optional(),
  })
  .superRefine((fx, ctx) => {
    const need = (ok: boolean, field: string, kind: string) => {
      if (!ok) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is required for ${kind} effects`,
        });
      }
    };
    if (!fx.targets.groupId && !(fx.targets.fixtureIds && fx.targets.fixtureIds.length > 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'an effect needs a groupId or at least one fixtureId',
      });
    }
    if (fx.kind === 'waveform') need(fx.waveform !== undefined, 'waveform', 'waveform');
    if (fx.kind === 'position-shape') need(fx.shape !== undefined, 'shape', 'position-shape');
    if (fx.kind === 'color-chase') need(fx.colors !== undefined, 'colors', 'color-chase');
    if (fx.kind === 'spatial') need(fx.spatial !== undefined, 'spatial', 'spatial');
  });
export type EffectInstance = z.infer<typeof effectInstanceSchema>;
