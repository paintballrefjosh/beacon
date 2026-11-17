import { z } from 'zod';
import { attributeKeySchema } from '../attributes.js';
import { fixtureIdSchema, fixtureProfileIdSchema, presetIdSchema } from '../ids.js';
import { colorIntentSchema } from './color.js';
import { normalizedSchema } from './common.js';

export const attributeValueSchema = z.discriminatedUnion('kind', [
  /** Normalized 0..1 channel value. */
  z.object({ kind: z.literal('raw'), value: normalizedSchema }),
  /** A discrete capability on a channel (e.g. "Gobo 3"), optionally with a position within it. */
  z.object({
    kind: z.literal('capability'),
    id: z.string().min(1).max(100),
    value: normalizedSchema.optional(),
  }),
  /** A colour resolved per fixture by the colour engine. */
  z.object({ kind: z.literal('color'), color: colorIntentSchema }),
  /** A reference to a preset, resolved at playback time. */
  z.object({ kind: z.literal('preset'), presetId: presetIdSchema }),
]);
export type AttributeValue = z.infer<typeof attributeValueSchema>;

/** Attribute key (name, optionally `.cell`) → value for a single fixture. */
export const attributeValuesSchema = z.record(attributeKeySchema, attributeValueSchema);
export type AttributeValues = z.infer<typeof attributeValuesSchema>;

/** Fixture id → attribute values (the shape of `Cue.values`). */
export const fixtureValuesSchema = z.record(fixtureIdSchema, attributeValuesSchema);
export type FixtureValues = z.infer<typeof fixtureValuesSchema>;

/** Profile id → attribute values (fallback "global" values in a preset). */
export const profileValuesSchema = z.record(fixtureProfileIdSchema, attributeValuesSchema);
export type ProfileValues = z.infer<typeof profileValuesSchema>;
