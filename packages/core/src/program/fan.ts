import type { ColorIntent } from '../schemas/color.js';

/**
 * Fan (SPEC §10.2): spread a value across an ordered selection. Pure maths only; the UI turns
 * the results into attribute values and writes them in one command.
 *
 * A fan gives each fixture a **weight** between 0 and 1: 0 means "From", 1 means "To", and
 * everything between is interpolated. The shape decides the weights:
 *
 *  - `linear`: first fixture From, last fixture To, even steps between.
 *  - `fromCenter`: the middle gets From and both ends get To, mirrored. With an even count there
 *    is no fixture exactly in the middle, so the two middle fixtures share the lowest weight
 *    (a little above From) and the fan stays symmetric.
 *  - `toCenter`: the same, reversed: both ends get From and the middle gets To.
 */

export const FAN_SHAPES = ['linear', 'fromCenter', 'toCenter'] as const;
export type FanShape = (typeof FAN_SHAPES)[number];

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

/** How far each of `count` fixtures is from "From" (0) to "To" (1), in selection order. */
export function fanWeights(count: number, shape: FanShape): number[] {
  const n = Math.max(0, Math.floor(count));
  if (n === 0) return [];
  if (n === 1) return [shape === 'toCenter' ? 1 : 0];
  const last = n - 1;
  const middle = last / 2;
  return Array.from({ length: n }, (_, index) => {
    if (shape === 'linear') return index / last;
    // Distance from the middle, 0 at the middle and 1 at the two ends.
    const fromMiddle = Math.abs(index - middle) / middle;
    return shape === 'fromCenter' ? fromMiddle : 1 - fromMiddle;
  });
}

/** `from` to `to` across `count` fixtures. The numbers can be any unit (percent, degrees, 0..1). */
export function fanValues(from: number, to: number, count: number, shape: FanShape): number[] {
  return fanWeights(count, shape).map((weight) => from + (to - from) * weight);
}

/**
 * The raw value (0..1) of an angle that is measured **from the center** of travel: 0 degrees is
 * the middle (raw 0.5), negative is toward the start. `rangeDeg` is the whole travel of the
 * axis (the profile's `physical.panRangeDeg` / `tiltRangeDeg`). Clamped to the travel.
 */
export function rawFromDegrees(degrees: number, rangeDeg: number): number {
  return clamp01(0.5 + degrees / rangeDeg);
}

/** The angle from the center of travel of a raw value, the inverse of {@link rawFromDegrees}. */
export function degreesFromRaw(raw: number, rangeDeg: number): number {
  return (raw - 0.5) * rangeDeg;
}

/**
 * A fan of angles for fixtures whose axis may travel different distances. Every fixture gets the
 * same angle (so a 540 degree head and a 270 degree head point the same way) as a raw value;
 * an angle outside a fixture's travel stops at its end. `rangesDeg` has one entry per fixture.
 */
export function fanAngles(
  fromDeg: number,
  toDeg: number,
  rangesDeg: readonly number[],
  shape: FanShape,
): { degrees: number; raw: number }[] {
  const degrees = fanValues(fromDeg, toDeg, rangesDeg.length, shape);
  return degrees.map((angle, index) => ({
    degrees: angle,
    raw: rawFromDegrees(angle, rangesDeg[index] ?? 1),
  }));
}

/**
 * A fan of colors. The colors are linear RGB (what a color intent holds, SPEC §4.5) and are
 * interpolated component by component in linear light, which is how light really mixes: the
 * middle of red to blue is the magenta two lamps would make together, not a darker, muddier
 * blend. White boost cannot be blended: a fixture takes the boost of the end it is nearer to.
 */
export function fanColors(
  from: ColorIntent,
  to: ColorIntent,
  count: number,
  shape: FanShape,
): ColorIntent[] {
  return fanWeights(count, shape).map((weight) => ({
    r: clamp01(from.r + (to.r - from.r) * weight),
    g: clamp01(from.g + (to.g - from.g) * weight),
    b: clamp01(from.b + (to.b - from.b) * weight),
    whiteBoost: weight < 0.5 ? from.whiteBoost : to.whiteBoost,
  }));
}
