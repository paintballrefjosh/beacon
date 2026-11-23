import {
  BUILTIN_PRESET_CATEGORY_IDS,
  DEFAULT_PRESET_CATEGORIES,
  PRESET_FAMILIES,
} from '@beacon/core';
import type { Preset, PresetCategory, PresetFamily } from '@beacon/core';

/** The categories to show while the show's own have not loaded (the built-in ones). */
export const FALLBACK_CATEGORIES: readonly PresetCategory[] = DEFAULT_PRESET_CATEGORIES;

/** The id of the tab that collects presets whose category no longer exists. */
export const UNCATEGORIZED = '__uncategorized';

/** A category's display name (its id when the category is unknown). */
export function categoryName(
  categories: readonly PresetCategory[] | undefined,
  id: string,
): string {
  return (categories ?? FALLBACK_CATEGORIES).find((c) => c.id === id)?.name ?? id;
}

/** Custom categories hold show presets only; the built-in ones may also hold venue presets. */
export const allowsVenuePresets = (categoryId: string): boolean =>
  BUILTIN_PRESET_CATEGORY_IDS.includes(categoryId);

/** Presets grouped by category id, each list ordered by scope then number. */
export function groupPresets(presets: readonly Preset[]): Map<string, Preset[]> {
  const map = new Map<string, Preset[]>();
  for (const preset of presets) {
    const list = map.get(preset.category) ?? [];
    list.push(preset);
    map.set(preset.category, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.scope.localeCompare(b.scope) || a.number - b.number);
  }
  return map;
}

/** Every value family in display order. */
export const FAMILY_ORDER: readonly PresetFamily[] = PRESET_FAMILIES;
