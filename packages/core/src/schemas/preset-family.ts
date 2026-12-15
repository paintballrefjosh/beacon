import { z } from 'zod';
import { attributeCategory } from '../attributes.js';
import { presetIdSchema } from '../ids.js';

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

/** How much a changed value unlinks from a preset: its own kind of value, or the whole preset. */
export const presetUnlinkModeSchema = z.enum(['type', 'preset']);
export type PresetUnlinkMode = z.infer<typeof presetUnlinkModeSchema>;

/** What an edit unlinked from one preset (command outputs). */
export const presetUnlinkedSchema = z.object({
  presetId: presetIdSchema,
  name: z.string(),
  /** The kinds of value that no longer follow the preset. */
  families: z.array(presetFamilySchema),
  /** How many fixtures (times cues) were unlinked. */
  fixtures: z.number().int().min(1),
});
export type PresetUnlinked = z.infer<typeof presetUnlinkedSchema>;
