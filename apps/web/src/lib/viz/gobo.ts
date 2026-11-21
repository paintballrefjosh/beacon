import type { GoboLook } from '../plan/visual.js';
import type { VizFixture } from './fixture-model.js';

/** Built-in patterns for gobo slots that have no picture, chosen by the slot's name. */
export type GoboPattern = 'dots' | 'lines' | 'breakup';

const PATTERN_NAMES: readonly [GoboPattern, RegExp][] = [
  ['breakup', /break|leaf|leaves|foliage|cloud|water|rain|texture|noise|gobo\s*break|organic/i],
  ['dots', /\bdots?\b|spots?\b|circles?|points?|holes?|pinhole|polka|bubbles?/i],
  ['lines', /lines?\b|stripes?|bars?\b|slits?|beams?\b|louver|blinds|slats?/i],
];

/** The built-in pattern a gobo slot's name asks for, `null` for none (plain open beam). */
export function goboPatternOf(name: string): GoboPattern | null {
  for (const [pattern, regexp] of PATTERN_NAMES) if (regexp.test(name)) return pattern;
  return null;
}

/** Prefix of a texture key that is drawn in code instead of loaded. */
export const PROCEDURAL_PREFIX = 'proc:';

/**
 * The texture key of a fixture's gobo: the URL of the slot's picture, else `proc:<pattern>`
 * for a slot whose name asks for a built-in pattern, else `null` (open beam).
 */
export function goboKeyOf(
  fixture: Pick<VizFixture, 'profileId' | 'wheels'>,
  gobo: Pick<GoboLook, 'wheelId' | 'slotIndex'> | null,
  resourceUrl: (profileId: string, name: string) => string,
): string | null {
  if (!gobo) return null;
  const slot = fixture.wheels.get(gobo.wheelId)?.[gobo.slotIndex];
  if (!slot) return null;
  if (slot.image) return resourceUrl(fixture.profileId, slot.image);
  const pattern = goboPatternOf(slot.name);
  return pattern ? `${PROCEDURAL_PREFIX}${pattern}` : null;
}
