import { z } from 'zod';
import { attributeCategory } from '../attributes.js';
import { presetIdSchema } from '../ids.js';
import { fixtureValuesSchema, profileValuesSchema } from './attribute-value.js';
import { nameSchema } from './common.js';
import { effectTemplateSchema } from './effect.js';

/**
 * Attribute families: the kinds of values a preset can hold (SPEC §4.6). The first four are the
 * attribute categories of the same name; `Other` is everything else (the `Control` category:
 * resets, macros, lamp control, unknown channels). `Effects` is not an attribute family: it
 * stands for the effects a preset holds (an FX preset), so no attribute belongs to it.
 */
export const PRESET_FAMILIES = [
  'Intensity',
  'Color',
  'Position',
  'Beam',
  'Other',
  'Effects',
] as const;
export const presetFamilySchema = z.enum(PRESET_FAMILIES);
export type PresetFamily = z.infer<typeof presetFamilySchema>;

/** The families that hold attribute values (every family but `Effects`). */
export const VALUE_FAMILIES = PRESET_FAMILIES.filter((f) => f !== 'Effects');

/** The family an attribute (name or key without cell suffix) belongs to. */
export function attributeFamily(attribute: string): Exclude<PresetFamily, 'Effects'> {
  const category = attributeCategory(attribute);
  return category === 'Control' ? 'Other' : category;
}

/**
 * The id of a preset category (pool). The built-in ones keep the names the fixed categories had
 * (`Intensity`, `Position`, `Color`, `Beam`, `All`); custom ones get a generated id. It is
 * attribute-key safe because a programmer/cue value `Preset_<id>` holds the reference.
 */
export const presetCategoryIdSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, 'category ids are letters, digits and underscores');
export type PresetCategoryId = z.infer<typeof presetCategoryIdSchema>;

const uniqueFamilies = z
  .array(presetFamilySchema)
  .min(1)
  .refine((families) => new Set(families).size === families.length, {
    message: 'families must be unique',
  });

/** A preset category: a named pool of presets plus the value types it records by default. */
export const presetCategorySchema = z.object({
  id: presetCategoryIdSchema,
  name: nameSchema,
  /** Position among the categories (ascending; ties by name). */
  order: z.number().int().min(0),
  /** Which attribute families a record into this category captures by default. */
  families: uniqueFamilies,
});
export type PresetCategory = z.infer<typeof presetCategorySchema>;

/** Families in their canonical order (for display and storage). */
export function sortFamilies(families: Iterable<PresetFamily>): PresetFamily[] {
  const set = new Set(families);
  return PRESET_FAMILIES.filter((f) => set.has(f));
}

/** The categories every show starts with (and existing shows are migrated to). */
export const DEFAULT_PRESET_CATEGORIES: readonly PresetCategory[] = [
  { id: 'Intensity', name: 'Intensity', order: 0, families: ['Intensity'] },
  { id: 'Position', name: 'Position', order: 1, families: ['Position'] },
  { id: 'Color', name: 'Color', order: 2, families: ['Color'] },
  { id: 'Beam', name: 'Beam', order: 3, families: ['Beam'] },
  { id: 'All', name: 'All', order: 4, families: [...VALUE_FAMILIES] },
  { id: 'Effects', name: 'Effects', order: 5, families: ['Effects'] },
];

/** Ids of the built-in categories: the only ones whose presets may live in the venue. */
export const BUILTIN_PRESET_CATEGORY_IDS: readonly string[] = DEFAULT_PRESET_CATEGORIES.map(
  (c) => c.id,
);

export const PRESET_SCOPES = ['venue', 'show'] as const;
export const presetScopeSchema = z.enum(PRESET_SCOPES);

/**
 * A reusable named value set (SPEC §4.6). `category` is the id of the pool it belongs to; it
 * only organizes presets. What a preset applies is what it holds.
 */
export const presetSchema = z.object({
  id: presetIdSchema,
  number: z.number().int().min(1),
  name: nameSchema,
  category: presetCategoryIdSchema,
  /** Venue presets live with the rig (focus, house); show presets live with the show. */
  scope: presetScopeSchema,
  values: z.object({
    byFixture: fixtureValuesSchema.default({}),
    /** Fallback applied to every fixture of a profile that has no `byFixture` entry. */
    byProfile: profileValuesSchema.default({}),
  }),
  /**
   * The effects of an FX preset. An effect with targets runs on them whoever references the
   * preset; one without targets runs on the fixtures that reference the preset, in the order
   * they reference it (how an FX preset is applied to a selection, like a color preset).
   */
  effects: z.array(effectTemplateSchema).optional(),
});
export type Preset = z.infer<typeof presetSchema>;
