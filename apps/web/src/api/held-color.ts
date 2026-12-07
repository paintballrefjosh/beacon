import type { AttributeValues, FixtureValues } from '@beacon/core';
import { useMemo } from 'react';
import { parseHex, srgbOfIntent } from '../lib/color-math.js';
import type { Rgb } from '../lib/color-math.js';
import { heldColor } from '../lib/preset-preview.js';
import { programmedValues } from '../lib/programmer-model.js';
import { usePresets } from './program.js';
import { profileMap, useFixtures, useProfiles } from './rig-queries.js';

export interface HeldColor {
  /** sRGB bytes of the color, or `null` when the fixtures hold none. */
  rgb: Rgb | null;
  /** White boost: an older color value's flag, else whether a white emitter is lit. */
  boost: boolean;
  /** Changes when the held color does (for effects that follow it). */
  key: string | null;
}

/**
 * The color the fixtures hold in the edit target, for the color pickers (SPEC §4.5): colors are
 * stored as channel values, so the first fixture with color values shows the color they make
 * (with a referenced preset's color values under its own).
 */
export function useHeldColor(
  values: FixtureValues | undefined,
  fixtureIds: readonly string[],
): HeldColor {
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  return useMemo(() => {
    const fixtureById = new Map((fixtures.data ?? []).map((f) => [f.id as string, f]));
    const profileById = profileMap(profiles.data);
    const presetById = new Map((presets.data ?? []).map((p) => [p.id as string, p]));
    const own = values as Record<string, AttributeValues | undefined> | undefined;
    let hex: string | null = null;
    for (const id of fixtureIds) {
      hex = heldColor(own?.[id], fixtureById.get(id), profileById, presetById);
      if (hex) break;
    }
    const whites = programmedValues(values, fixtureIds, [
      'Color',
      'ColorAdd_W',
      'ColorAdd_WW',
      'ColorAdd_CW',
    ]);
    const intent = whites.find((v) => v.kind === 'color');
    const boost =
      intent?.kind === 'color'
        ? intent.color.whiteBoost
        : whites.some((v) => v.kind === 'raw' && v.value > 0);
    const rgb = intent?.kind === 'color' ? srgbOfIntent(intent.color) : hex ? parseHex(hex) : null;
    return { rgb, boost, key: rgb ? `${rgb.join(',')}:${boost}` : null };
  }, [values, fixtureIds, fixtures.data, profiles.data, presets.data]);
}
