import { linkedFamilies } from '@beacon/core';
import type { AttributeValues, FixtureValues, PresetFamily, PresetSource } from '@beacon/core';
import { createContext, useMemo } from 'react';
import { usePresets } from './program.js';
import { useFixtures } from './rig-queries.js';

/** The show's presets and the fixtures' profiles, for the preset link helpers of `@beacon/core`. */
export function usePresetSource(): PresetSource | undefined {
  const presets = usePresets().data;
  const fixtures = useFixtures().data;
  return useMemo(() => {
    if (!Array.isArray(presets) || !Array.isArray(fixtures)) return undefined;
    const byId = new Map(presets.map((preset) => [preset.id as string, preset]));
    const profiles = new Map(fixtures.map((f) => [f.id as string, f.profileId as string]));
    return { preset: (id) => byId.get(id), profileOf: (id) => profiles.get(id) };
  }, [presets, fixtures]);
}

/** The names of the presets each kind of value of the selected fixtures follows. */
export type PresetLinks = ReadonlyMap<PresetFamily, readonly string[]>;

export function presetLinksOf(
  selection: readonly string[],
  values: FixtureValues | undefined,
  source: PresetSource | undefined,
): PresetLinks {
  const out = new Map<PresetFamily, string[]>();
  if (!source) return out;
  for (const fixtureId of selection) {
    const own = (values as Record<string, AttributeValues | undefined> | undefined)?.[fixtureId];
    for (const value of Object.values(own ?? {})) {
      if (value.kind !== 'preset' || !own) continue;
      const name = source.preset(value.presetId)?.name;
      if (name === undefined) continue;
      for (const family of linkedFamilies(value, own, fixtureId, source)) {
        const names = out.get(family) ?? [];
        if (!names.includes(name)) out.set(family, [...names, name]);
      }
    }
  }
  return out;
}

/** The links Fixture Controls shows in its section headings. */
export const PresetLinksContext = createContext<PresetLinks>(new Map());
