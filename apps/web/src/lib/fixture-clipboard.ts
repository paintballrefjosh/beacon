import { newId } from '@beacon/core';
import type { AttributeValues, EffectInstance, FixtureValues } from '@beacon/core';
import { PASTE_FAMILIES, familyOf } from './cue-clipboard.js';
import type { PasteFamily } from './cue-clipboard.js';

/**
 * Copy and paste of fixture settings (Ctrl+C / Ctrl+V): the values the edit target (Live, or the
 * one selected cue) holds for the selected fixtures, carried to another cue or to Live. The pure
 * parts live here; the server merges them per attribute (`cue.pasteValues`,
 * `programmer.setValues`) and skips attributes a fixture does not have.
 */

/** What was copied, and where from (for the toast and the menus). */
export interface FixtureClip {
  /** Per fixture, per attribute, as the source holds them (preset references stay references). */
  values: FixtureValues;
  /** The effects copied along. */
  effects: EffectInstance[];
  /** The copied fixtures in selection order, and each one's profile. */
  fixtureIds: string[];
  profiles: Record<string, string | undefined>;
  /**
   * Paste onto exactly the fixtures copied. Else a clip from a single fixture follows the
   * selection (see {@link pasteTargets}). A copy of all of Live is exact.
   */
  exact: boolean;
  /**
   * The one fixture the clip came from, when it came from one (a clip of one fixture follows
   * the selection, see {@link pasteTargets}). Unset: worked out from the values.
   */
  single?: string;
  source: { kind: 'live' } | { kind: 'cue'; number: string };
}

/** How many attribute values `values` holds. */
export function countValues(values: Readonly<FixtureValues>): number {
  let n = 0;
  for (const own of Object.values(values as Record<string, AttributeValues>)) {
    n += Object.keys(own).length;
  }
  return n;
}

/** The effect's fixtures when it targets fixtures only (a group target has no fixed set). */
function effectFixtures(effect: EffectInstance): readonly string[] | null {
  if (effect.targets.groupId) return null;
  const ids = effect.targets.fixtureIds;
  return ids && ids.length > 0 ? ids : null;
}

export interface CopyInput {
  /** What the edit target shows. */
  values: Readonly<FixtureValues> | undefined;
  /** The effects the edit target holds itself. */
  effects: readonly EffectInstance[];
  /** The selected fixtures, in selection order. */
  selection: readonly string[];
  profileOf: (fixtureId: string) => string | undefined;
  source: FixtureClip['source'];
}

/**
 * The clip for a selection: the values the target holds for those fixtures, and the effects
 * that touch only them (effects aimed at a group are left out). `null` when the selected
 * fixtures hold nothing there.
 */
export function copyFixtures(input: CopyInput): FixtureClip | null {
  const held = (input.values ?? {}) as Record<string, AttributeValues | undefined>;
  const values: Record<string, AttributeValues> = {};
  const fixtureIds: string[] = [];
  for (const id of input.selection) {
    const own = held[id];
    if (!own || Object.keys(own).length === 0) continue;
    values[id] = structuredClone(own);
    fixtureIds.push(id);
  }
  const chosen = new Set(input.selection);
  const effects = input.effects
    .filter((effect) => {
      const ids = effectFixtures(effect);
      return ids !== null && ids.every((id) => chosen.has(id));
    })
    .map((effect) => structuredClone(effect));
  if (fixtureIds.length === 0 && effects.length === 0) return null;
  for (const effect of effects) {
    for (const id of effectFixtures(effect) ?? []) {
      if (!fixtureIds.includes(id)) fixtureIds.push(id);
    }
  }
  return {
    values: values,
    effects,
    fixtureIds,
    profiles: Object.fromEntries(fixtureIds.map((id) => [id, input.profileOf(id)])),
    exact: false,
    source: input.source,
  };
}

/** A clip of everything Live holds (every value and effect), pasted onto the same fixtures. */
export function copyAllLive(
  values: Readonly<FixtureValues> | undefined,
  effects: readonly EffectInstance[],
  profileOf: (fixtureId: string) => string | undefined,
): FixtureClip | null {
  const held = (values ?? {}) as Record<string, AttributeValues>;
  const fixtureIds = Object.keys(held).filter((id) => Object.keys(held[id] ?? {}).length > 0);
  if (fixtureIds.length === 0 && effects.length === 0) return null;
  for (const effect of effects) {
    for (const id of effectFixtures(effect) ?? []) {
      if (!fixtureIds.includes(id)) fixtureIds.push(id);
    }
  }
  return {
    values: structuredClone(values ?? {}),
    effects: structuredClone([...effects]),
    fixtureIds,
    profiles: Object.fromEntries(fixtureIds.map((id) => [id, profileOf(id)])),
    exact: true,
    source: { kind: 'live' },
  };
}

/** The fixture a clip of one fixture came from (it follows the selection on paste), if any. */
export function singleSourceOf(clip: FixtureClip): string | undefined {
  if (clip.exact) return undefined;
  if (clip.single !== undefined) return clip.single;
  const source = clip.values as Record<string, AttributeValues | undefined>;
  const valueIds = Object.keys(source).filter((id) => Object.keys(source[id] ?? {}).length > 0);
  return valueIds.length === 1 ? valueIds[0] : undefined;
}

/** What a paste writes: values and effects for the fixtures it lands on. */
export interface FixturePaste {
  values: FixtureValues;
  effects: EffectInstance[];
  /** The fixtures written to. */
  fixtureIds: string[];
}

/**
 * Where a clip lands. A clip from exactly one fixture goes onto every selected fixture of the
 * same profile (copy one, select several of the same kind, paste); with none of those selected,
 * and for a clip of several fixtures, it goes back onto the fixtures it came from. The copy's
 * effects get new ids so they are not the same effect as the original.
 */
export function pasteTargets(
  clip: FixtureClip,
  selection: readonly string[],
  profileOf: (fixtureId: string) => string | undefined,
): FixturePaste {
  const source = clip.values as Record<string, AttributeValues | undefined>;
  const only = singleSourceOf(clip);
  let ids = clip.fixtureIds;
  if (only !== undefined) {
    const profile = clip.profiles[only];
    const same = selection.filter(
      (id) => profile === undefined || profileOf(id) === undefined || profileOf(id) === profile,
    );
    if (same.length > 0) ids = same;
  }
  const values: Record<string, AttributeValues> = {};
  if (only !== undefined) {
    const own = source[only];
    if (own) for (const id of ids) values[id] = structuredClone(own);
  } else {
    for (const id of ids) {
      const own = source[id];
      if (own) values[id] = structuredClone(own);
    }
  }
  const retarget = only !== undefined && ids !== clip.fixtureIds;
  const effects = clip.effects.map((effect) => ({
    ...structuredClone(effect),
    id: newId(),
    ...(retarget ? { targets: { fixtureIds: [...ids] } } : {}),
  })) as EffectInstance[];
  return { values: values, effects, fixtureIds: ids };
}

/** Which value types a Paste special brings along. */
export interface PasteFilter {
  families: Record<PasteFamily, boolean>;
  effects: boolean;
}

/**
 * The family of a stored attribute key. A preset reference is keyed `Preset_<category>`: a
 * built-in category is its family; a reference of another category (All, or one an admin made)
 * holds several families and cannot be split, so it has none (`null`).
 */
export function clipFamily(key: string): PasteFamily | null {
  const preset = /^Preset_(.+)$/.exec(key)?.[1];
  if (preset === undefined) return familyOf(key);
  const family = preset.toLowerCase();
  return (PASTE_FAMILIES as readonly string[]).includes(family) ? (family as PasteFamily) : null;
}

/**
 * The part of a clip that Paste special was asked for: only the ticked value types (a reference
 * that cannot be split is kept when any type is ticked) and the effects when asked. Fixtures
 * left with nothing drop out.
 */
export function restrictClip(clip: FixtureClip, filter: PasteFilter): FixtureClip {
  const any = PASTE_FAMILIES.some((family) => filter.families[family]);
  const values: Record<string, AttributeValues> = {};
  const source = clip.values as Record<string, AttributeValues | undefined>;
  for (const [fixtureId, own] of Object.entries(source)) {
    const kept = Object.entries(own ?? {}).filter(([key, _value]) => {
      const family = clipFamily(key);
      return family === null ? any : filter.families[family];
    });
    if (kept.length > 0) values[fixtureId] = structuredClone(Object.fromEntries(kept));
  }
  const effects = filter.effects ? structuredClone(clip.effects) : [];
  const touched = new Set<string>(Object.keys(values));
  for (const effect of effects) for (const id of effectFixtures(effect) ?? []) touched.add(id);
  const fixtureIds = clip.fixtureIds.filter((id) => touched.has(id));
  const single = singleSourceOf(clip);
  return {
    ...clip,
    ...(single !== undefined ? { single } : {}),
    values,
    effects,
    fixtureIds,
  };
}
