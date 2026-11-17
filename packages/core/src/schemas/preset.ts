import { z } from 'zod';
import { presetIdSchema } from '../ids.js';
import { fixtureValuesSchema, profileValuesSchema } from './attribute-value.js';
import { nameSchema } from './common.js';
import { effectInstanceSchema } from './effect.js';

export const PRESET_CATEGORIES = ['Intensity', 'Position', 'Color', 'Beam', 'All'] as const;
export const presetCategorySchema = z.enum(PRESET_CATEGORIES);
export type PresetCategory = z.infer<typeof presetCategorySchema>;

export const PRESET_SCOPES = ['venue', 'show'] as const;
export const presetScopeSchema = z.enum(PRESET_SCOPES);

/** A reusable named value set (SPEC §4.6). */
export const presetSchema = z.object({
  id: presetIdSchema,
  number: z.number().int().min(1),
  name: nameSchema,
  category: presetCategorySchema,
  /** Venue presets live with the rig (focus, house); show presets live with the show. */
  scope: presetScopeSchema,
  values: z.object({
    byFixture: fixtureValuesSchema.default({}),
    /** Fallback applied to every fixture of a profile that has no `byFixture` entry. */
    byProfile: profileValuesSchema.default({}),
  }),
  effects: z.array(effectInstanceSchema).optional(),
});
export type Preset = z.infer<typeof presetSchema>;
