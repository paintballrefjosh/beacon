import type { FixtureValues } from '@beacon/core';
import { swatchFromValues } from './program-colors.js';

/** How many swatches the Service panel shows for the next cue. */
export const NEXT_LOOK_SWATCHES = 6;

/**
 * The distinct colors a cue records, in fixture order, as `#rrggbb`. A cheap preview of the
 * look: a cue that records no color (a tracked cue that only moves intensity) has none.
 */
export function cueSwatches(
  values: FixtureValues | undefined,
  max: number = NEXT_LOOK_SWATCHES,
): string[] {
  const seen = new Set<string>();
  for (const fixture of Object.values(values ?? {})) {
    const swatch = swatchFromValues(fixture);
    if (swatch) seen.add(swatch);
    if (seen.size >= max) break;
  }
  return [...seen];
}
