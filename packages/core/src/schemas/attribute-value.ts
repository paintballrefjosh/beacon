import { z } from 'zod';
import { attributeKeySchema } from '../attributes.js';
import { fixtureIdSchema, fixtureProfileIdSchema, presetIdSchema } from '../ids.js';
import { colorIntentSchema } from './color.js';
import { normalizedSchema } from './common.js';
import { PRESET_FAMILIES, presetFamilySchema } from './preset-family.js';

export const attributeValueSchema = z.discriminatedUnion('kind', [
  /** Normalized 0..1 channel value. */
  z.object({ kind: z.literal('raw'), value: normalizedSchema }),
  /** A discrete capability on a channel (e.g. "Gobo 3"), optionally with a position within it. */
  z.object({
    kind: z.literal('capability'),
    id: z.string().min(1).max(100),
    value: normalizedSchema.optional(),
  }),
  /** A color resolved per fixture by the color engine. */
  z.object({ kind: z.literal('color'), color: colorIntentSchema }),
  /** A reference to a preset, resolved at playback time. */
  z.object({
    kind: z.literal('preset'),
    presetId: presetIdSchema,
    /** Kinds of value the reference no longer gives: they were changed here (SPEC §4.6). */
    except: z.array(presetFamilySchema).min(1).max(PRESET_FAMILIES.length).optional(),
  }),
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
