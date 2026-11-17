import { z } from 'zod';
import { attributeKeySchema } from '../attributes.js';
import { fixtureIdSchema, fixtureProfileIdSchema } from '../ids.js';
import { fixtureValuesSchema, profileValuesSchema } from '../schemas/attribute-value.js';
import type { AttributeValues } from '../schemas/attribute-value.js';

/**
 * Partial edits of a value set keyed by fixture id (cues, presets' `byFixture`) or profile id
 * (presets' `byProfile`): `remove` first (a whole entry, or one attribute of it), then `set`
 * (merged per attribute into the entry, creating it when needed). So "clear fixture 3, then set
 * Dimmer on it" is one patch. An entry left with no attributes is dropped.
 */
export const fixtureValuesPatchSchema = z.object({
  /** Attribute values to set: fixture id -> attribute key -> value. Merged per attribute. */
  set: fixtureValuesSchema.optional(),
  /** Entries to remove: a fixture's whole entry, or only one attribute of it. */
  remove: z
    .array(z.object({ fixtureId: fixtureIdSchema, attribute: attributeKeySchema.optional() }))
    .max(5000)
    .optional(),
});
export type FixtureValuesPatch = z.infer<typeof fixtureValuesPatchSchema>;

export const profileValuesPatchSchema = z.object({
  set: profileValuesSchema.optional(),
  remove: z
    .array(
      z.object({ profileId: fixtureProfileIdSchema, attribute: attributeKeySchema.optional() }),
    )
    .max(5000)
    .optional(),
});
export type ProfileValuesPatch = z.infer<typeof profileValuesPatchSchema>;

export interface KeyedPatch {
  set?: Readonly<Record<string, AttributeValues>> | undefined;
  remove?: readonly { key: string; attribute?: string | undefined }[] | undefined;
}

/** `base` with a patch applied. Never mutates its arguments. */
export function patchKeyedValues(
  base: Readonly<Record<string, AttributeValues>>,
  patch: KeyedPatch,
): Record<string, AttributeValues> {
  const result: Record<string, AttributeValues> = {};
  for (const [key, attrs] of Object.entries(base)) result[key] = { ...attrs };
  for (const { key, attribute } of patch.remove ?? []) {
    const entry = result[key];
    if (!entry) continue;
    if (attribute === undefined) delete result[key];
    else {
      delete entry[attribute];
      if (Object.keys(entry).length === 0) delete result[key];
    }
  }
  for (const [key, attrs] of Object.entries(patch.set ?? {})) {
    if (Object.keys(attrs).length === 0) continue;
    result[key] = { ...result[key], ...attrs };
  }
  return result;
}

export function patchFixtureValues(
  base: Readonly<Record<string, AttributeValues>>,
  patch: FixtureValuesPatch,
): Record<string, AttributeValues> {
  return patchKeyedValues(base, {
    set: patch.set,
    remove: patch.remove?.map((r) => ({ key: r.fixtureId, attribute: r.attribute })),
  });
}

export function patchProfileValues(
  base: Readonly<Record<string, AttributeValues>>,
  patch: ProfileValuesPatch,
): Record<string, AttributeValues> {
  return patchKeyedValues(base, {
    set: patch.set,
    remove: patch.remove?.map((r) => ({ key: r.profileId, attribute: r.attribute })),
  });
}

/** Merge `incoming` into `base`: attributes in `incoming` replace, others are kept. */
export function mergeKeyedValues(
  base: Readonly<Record<string, AttributeValues>>,
  incoming: Readonly<Record<string, AttributeValues>>,
): Record<string, AttributeValues> {
  return patchKeyedValues(base, { set: incoming });
}
