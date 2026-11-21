import { DARK_BELOW } from '../plan/visual.js';

/**
 * How a fixture's resolved look becomes light in the 3D view. Everything here is pure.
 *
 * - **Beam angle**: `physical.beamAngleDeg` is `[narrowest, widest]`; the Zoom attribute (0..1)
 *   interpolates between them (0 = narrow, 1 = wide). A fixture without Zoom shows the middle
 *   of its range, one without the range 25 degrees.
 * - **Intensity**: the server's intensity (already through the virtual dimmer) drives the
 *   opacity with a gentle gamma, so 10 % is visible and 100 % does not blow out. Wide beams
 *   are thinner (the same light spread over more air), so opacity falls with the angle.
 * - **Shutter**: closed = no light; strobe = a square wave at the strobe rate.
 * - **Iris** (closed fraction 0..1) narrows the angle, down to 15 % of it ({@link irisAngle}).
 * - **Prism**: three beams in a fan, the outer two {@link prismSpreadDeg} away from the axis.
 * - **Haze**: {@link hazeLevel} is 0 in clear air (a very faint cone, the floor spot and the
 *   lens glow do the work) and the venue's density when haze is on (a volumetric cone).
 */

export const DEFAULT_BEAM_ANGLE_DEG = 25;
export const MIN_BEAM_ANGLE_DEG = 1;
export const MAX_BEAM_ANGLE_DEG = 120;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export function beamAngleDeg(
  range: readonly [number, number] | null | undefined,
  zoom: number | null,
): number {
  let angle = DEFAULT_BEAM_ANGLE_DEG;
  if (range) {
    const lo = Math.min(range[0], range[1]);
    const hi = Math.max(range[0], range[1]);
    angle = lo + (hi - lo) * (zoom === null ? 0.5 : clamp01(zoom));
  }
  return Math.min(MAX_BEAM_ANGLE_DEG, Math.max(MIN_BEAM_ANGLE_DEG, angle));
}

/** Does the fixture emit at all: not dark, not black, shutter open. */
export function emits(look: { intensity: number; alpha: number; shutterClosed: boolean }): boolean {
  return look.alpha > 0 && look.intensity >= DARK_BELOW && !look.shutterClosed;
}

/** Strobe gain 0/1 at `timeSec`: a 50 % duty square wave (1 for a steady fixture). */
export function strobeGain(strobeHz: number, timeSec: number): number {
  if (!(strobeHz > 0)) return 1;
  const phase = (timeSec * strobeHz) % 1;
  return phase < 0.5 ? 1 : 0;
}

/** Opacity of the beam body (0..~0.6). */
export function beamOpacity(intensity: number, angleDeg: number): number {
  const i = clamp01(intensity);
  if (i <= 0) return 0;
  const spread = Math.min(1.5, Math.max(0.45, Math.sqrt(DEFAULT_BEAM_ANGLE_DEG / angleDeg)));
  return 0.42 * Math.pow(i, 0.75) * spread;
}

/** Opacity of the lit spot on the floor (0..1); a wide spot spreads the same light thinner. */
export function spotOpacity(intensity: number, angleDeg = DEFAULT_BEAM_ANGLE_DEG): number {
  const i = clamp01(intensity);
  if (i <= 0) return 0;
  const spread = Math.min(1.2, Math.max(0.5, Math.sqrt(DEFAULT_BEAM_ANGLE_DEG / angleDeg)));
  return 0.85 * Math.pow(i, 0.8) * spread;
}

/** Strength 0..1 of the lens glow. */
export function glowStrength(intensity: number): number {
  const i = clamp01(intensity);
  return i <= 0 ? 0 : Math.pow(i, 0.6);
}

export const MAX_BEAM_LENGTH_M = 40;

/**
 * Distance along a beam from `originZ` (height, venue z) with direction z `dirZ` to the floor
 * plane z = `floorZ`, or `null` when it never reaches it (horizontal or upward).
 */
export function floorDistance(originZ: number, dirZ: number, floorZ = 0): number | null {
  if (dirZ >= -1e-4) return null;
  const distance = (floorZ - originZ) / dirZ;
  return distance > 0 ? distance : null;
}

/**
 * The floor spot of a beam: the horizontal footprint as an ellipse. `minor` is the beam
 * radius at the hit distance; leaning stretches the spot along the beam's azimuth by
 * `1 / cos(lean)` (capped), the perpendicular axis stays.
 */
export function spotEllipse(
  distance: number,
  angleDeg: number,
  dirZ: number,
): { minor: number; major: number } {
  const radius = distance * Math.tan((angleDeg * Math.PI) / 360);
  const cosLean = Math.min(1, Math.max(0.2, -dirZ));
  return { minor: radius, major: radius / cosLean };
}

/** The beam angle with the iris closed by `iris` (0 open .. 1 closed). */
export function irisAngle(angleDeg: number, iris: number): number {
  return Math.min(
    MAX_BEAM_ANGLE_DEG,
    Math.max(MIN_BEAM_ANGLE_DEG, angleDeg * (1 - 0.85 * clamp01(iris))),
  );
}

/** Number of beams a prism makes (a 3-facet prism: the axis and one each side). */
export const PRISM_BEAMS = 3;

/** Angle in degrees between the axis and each outer beam of a prism. */
export function prismSpreadDeg(angleDeg: number): number {
  return Math.min(24, Math.max(7, angleDeg * 1.15));
}

/** Haze strength 0..1 the beams are drawn with: 0 unless haze is on, then the density. */
export function hazeLevel(enabled: boolean, density: number): number {
  return enabled ? clamp01(Number.isFinite(density) ? density : 0) : 0;
}
