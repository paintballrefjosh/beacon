import {
  attributeCategory,
  attributeFamily,
  parseAttributeKey,
  resolveColorChannels,
} from '@beacon/core';
import type {
  AttributeValue,
  AttributeValues,
  FixtureColorModel,
  FixtureValues,
  Preset,
  PresetCategoryId,
  PresetFamily,
} from '@beacon/core';

/**
 * Pure helpers for programmer values: preset references, merging and resolving them. Used by
 * the programmer service (live edits) and by recording (cues and presets).
 *
 * A preset applied from the programmer is stored **by reference** under the key
 * `Preset_<category id>` (`Preset_Color`, `Preset_Position`, ...): one reference per category, so
 * applying another Color preset replaces the previous one. The compiler expands a reference
 * whatever its key is (SPEC §4.6); explicit attribute values beat color intents beat preset
 * references when they overlap, which is why merging has to drop the explicit values a newly
 * applied preset covers.
 */

export type PresetLookup = (presetId: string) => Preset | undefined;

/** The key a preset reference is stored under. */
export const presetRefKey = (category: PresetCategoryId): string => `Preset_${category}`;

const attributeOf = (key: string): string => parseAttributeKey(key).attribute;

/** Whether an attribute key belongs to one of the value families (color intents: Color). */
export function inFamilies(
  key: string,
  value: AttributeValue,
  families: ReadonlySet<PresetFamily>,
): boolean {
  return families.has(value.kind === 'color' ? 'Color' : attributeFamily(attributeOf(key)));
}

/**
 * What a preset gives one fixture: its `byFixture` entry, else the `byProfile` entry of the
 * fixture's profile. A preset applies everything it holds (its category only organizes it).
 */
export function presetValuesFor(
  preset: Preset,
  fixtureId: string,
  profileId: string | undefined,
): AttributeValues {
  const byFixture = preset.values.byFixture as Record<string, AttributeValues | undefined>;
  const byProfile = preset.values.byProfile as Record<string, AttributeValues | undefined>;
  const own = byFixture[fixtureId] ?? (profileId === undefined ? undefined : byProfile[profileId]);
  return own ? { ...own } : {};
}

/** Whether a stored value is overridden by a preset covering the attribute names `covered`. */
function isCovered(covered: ReadonlySet<string>, key: string, value: AttributeValue): boolean {
  if (value.kind === 'color') return [...covered].some((n) => attributeCategory(n) === 'Color');
  return covered.has(attributeOf(key));
}

const isColorAttribute = (key: string): boolean => attributeCategory(attributeOf(key)) === 'Color';

/**
 * `incoming` laid over `base` for one fixture. Attributes in `incoming` replace those of the
 * same key. In addition, so that the newer value actually wins when the compiler resolves
 * the result:
 * - an incoming preset reference drops the entries of `base` that preset covers for the
 *   fixture (explicit values and color intents of its attributes, older references that
 *   gave the same attributes);
 * - an incoming color intent drops explicit color-category values of `base`.
 *
 * With the fixture's `colorModel`, an incoming color intent is **stored as channel values**
 * (SPEC §4.5): it also drops older color intents, and in its place come the fixture's color
 * channels as resolved now (unused emitters 0). A cell-scoped intent (`Color.2`) only touches
 * that cell. Without a model (older callers, previews) the intent is kept as it is.
 */
export function mergeOver(
  base: AttributeValues,
  incoming: AttributeValues,
  fixtureId: string,
  profileId: string | undefined,
  lookup: PresetLookup,
  colorModel?: FixtureColorModel,
): AttributeValues {
  const out: AttributeValues = { ...base };
  for (const key in incoming) {
    const value = incoming[key] as AttributeValue;
    if (value.kind === 'preset') {
      const preset = lookup(value.presetId);
      if (preset) {
        const covered = new Set(
          Object.keys(presetValuesFor(preset, fixtureId, profileId)).map(attributeOf),
        );
        for (const k in out) {
          if (k !== key && isCovered(covered, k, out[k] as AttributeValue)) delete out[k];
        }
      }
    } else if (value.kind === 'color' && colorModel) {
      const cell = parseAttributeKey(key).cell;
      for (const k in out) {
        const existing = out[k] as AttributeValue;
        if (existing.kind === 'preset') continue;
        if (cell !== undefined && parseAttributeKey(k).cell !== cell) continue;
        if (existing.kind === 'color' || isColorAttribute(k)) delete out[k];
      }
      const channels = resolveColorChannels(value.color, colorModel, cell);
      for (const [k, v] of Object.entries(channels)) out[k] = { kind: 'raw', value: v };
      continue;
    } else if (value.kind === 'color') {
      for (const k in out) {
        const existing = out[k] as AttributeValue;
        if (k !== key && existing.kind !== 'preset' && existing.kind !== 'color') {
          if (isColorAttribute(k)) delete out[k];
        }
      }
    }
    out[key] = value;
  }
  return out;
}

/** Fixture values merged fixture by fixture with {@link mergeOver}. Never mutates its inputs. */
export function mergeFixtureValues(
  base: Readonly<FixtureValues>,
  incoming: Readonly<FixtureValues>,
  profileOf: (fixtureId: string) => string | undefined,
  lookup: PresetLookup,
): FixtureValues {
  const out: Record<string, AttributeValues> = { ...base };
  for (const fixtureId in incoming) {
    const values = (incoming as Record<string, AttributeValues>)[fixtureId];
    if (!values || Object.keys(values).length === 0) continue;
    out[fixtureId] = mergeOver(
      (base as Record<string, AttributeValues | undefined>)[fixtureId] ?? {},
      values,
      fixtureId,
      profileOf(fixtureId),
      lookup,
    );
  }
  return out;
}

/**
 * Resolve the preset references in one fixture's values to the preset's plain values
 * (`recordAs: 'values'`). Explicit values keep precedence over expanded ones, as in the
 * compiler. References to missing presets are dropped.
 */
export function expandPresetRefs(
  values: AttributeValues,
  fixtureId: string,
  profileId: string | undefined,
  lookup: PresetLookup,
): AttributeValues {
  const expanded: AttributeValues = {};
  const explicit: AttributeValues = {};
  for (const key in values) {
    const value = values[key] as AttributeValue;
    if (value.kind !== 'preset') {
      explicit[key] = value;
      continue;
    }
    const preset = lookup(value.presetId);
    if (preset) Object.assign(expanded, presetValuesFor(preset, fixtureId, profileId));
  }
  return { ...expanded, ...explicit };
}

/** {@link expandPresetRefs} for a whole `FixtureValues`. */
export function expandFixtureValues(
  values: Readonly<FixtureValues>,
  profileOf: (fixtureId: string) => string | undefined,
  lookup: PresetLookup,
): FixtureValues {
  const out: Record<string, AttributeValues> = {};
  for (const fixtureId in values) {
    const own = (values as Record<string, AttributeValues>)[fixtureId] as AttributeValues;
    const expanded = expandPresetRefs(own, fixtureId, profileOf(fixtureId), lookup);
    if (Object.keys(expanded).length > 0) out[fixtureId] = expanded;
  }
  return out;
}

/** Whether a fixture-values object holds no attribute at all. */
export function isEmptyValues(values: Readonly<FixtureValues>): boolean {
  for (const fixtureId in values) {
    const own = (values as Record<string, AttributeValues>)[fixtureId];
    if (own && Object.keys(own).length > 0) return false;
  }
  return true;
}

/**
 * Add `incoming` effects to `existing` by effect id: an effect with a known id replaces the old
 * one in place, new ones are appended.
 */
export function mergeEffectsById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const out = [...existing];
  for (const fx of incoming) {
    const at = out.findIndex((e) => e.id === fx.id);
    if (at >= 0) out[at] = fx;
    else out.push(fx);
  }
  return out;
}
