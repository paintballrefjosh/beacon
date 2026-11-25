import { newId } from '@beacon/core';
import type { AttributeValues, EffectInstance, FixtureValues } from '@beacon/core';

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
    values: values as FixtureValues,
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
    values: structuredClone(values ?? {}) as FixtureValues,
    effects: structuredClone([...effects]),
    fixtureIds,
    profiles: Object.fromEntries(fixtureIds.map((id) => [id, profileOf(id)])),
    exact: true,
    source: { kind: 'live' },
  };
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
  const valueIds = Object.keys(source).filter((id) => Object.keys(source[id] ?? {}).length > 0);
  const only = !clip.exact && valueIds.length === 1 ? valueIds[0] : undefined;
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
    for (const id of ids) values[id] = structuredClone(source[only] as AttributeValues);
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
  return { values: values as FixtureValues, effects, fixtureIds: ids };
}
