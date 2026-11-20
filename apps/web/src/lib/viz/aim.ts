import type { Fixture, FixtureProfile } from '@beacon/core';
import { DEFAULT_PAN_RANGE_DEG, DEFAULT_TILT_RANGE_DEG } from '../plan/visual.js';
import { mulMat3Vec } from './coords.js';
import type { Mat3 } from './coords.js';

/**
 * Where a moving head physically points (SPEC §4.3). The resolved pan/tilt the server reports
 * are the *attribute* values (before the output stage), while the hardware sees the DMX the
 * engine writes. This module applies the same output-stage rules the engine applies
 * (`program/layout.ts`), so the 3D head moves like the real one:
 *
 * - **offset**: `panOffsetDeg` / `tiltOffsetDeg` converted to a fraction of the range of the
 *   DMX channel the attribute drives and added before clamping (ignored when the profile does
 *   not state that range, as the engine does);
 * - **invert**: `invertPan` / `invertTilt` mirror the attribute's value (`1 - v`) after the offset;
 * - **swap**: with both Pan and Tilt present, the Pan attribute drives the *tilt* channel and
 *   the Tilt attribute the pan channel (invert and offset stay with the attribute).
 *
 * The result is `panDeg` / `tiltDeg`: the travel of the two physical axes from their centre
 * (value 0.5 = 0 degrees), `(value - 0.5) * range`.
 *
 * Direction (fixture-local venue axes, before the fixture's rotation, hanging fixture):
 * at pan 0 / tilt 0 the beam points straight down. Positive tilt leans it toward the fixture's
 * front; pan turns that lean counter-clockwise seen from above (the plan's convention).
 * `dir = (sin t sin p, -sin t cos p, -cos t)`.
 */

export interface AimConfig {
  invertPan: boolean;
  invertTilt: boolean;
  swapPanTilt: boolean;
  panOffsetDeg: number;
  tiltOffsetDeg: number;
}

export interface AimRanges {
  panRangeDeg: number;
  tiltRangeDeg: number;
  /** The profile states the range (offsets are ignored without it). */
  panKnown: boolean;
  tiltKnown: boolean;
}

export interface Aim {
  panDeg: number;
  tiltDeg: number;
}

const positive = (v: number | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;

export function aimConfigOf(
  fixture: Pick<
    Fixture,
    'invertPan' | 'invertTilt' | 'swapPanTilt' | 'panOffsetDeg' | 'tiltOffsetDeg'
  >,
): AimConfig {
  return {
    invertPan: fixture.invertPan,
    invertTilt: fixture.invertTilt,
    swapPanTilt: fixture.swapPanTilt,
    panOffsetDeg: fixture.panOffsetDeg,
    tiltOffsetDeg: fixture.tiltOffsetDeg,
  };
}

/** Travel of the physical axes: the profile's `physical` ranges, else 540 / 270 degrees. */
export function aimRangesOf(profile: FixtureProfile | undefined): AimRanges {
  const pan = profile?.physical?.panRangeDeg;
  const tilt = profile?.physical?.tiltRangeDeg;
  return {
    panRangeDeg: positive(pan) ? pan : DEFAULT_PAN_RANGE_DEG,
    tiltRangeDeg: positive(tilt) ? tilt : DEFAULT_TILT_RANGE_DEG,
    panKnown: positive(pan),
    tiltKnown: positive(tilt),
  };
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** One attribute through offset, clamp and invert (what the engine does before the DMX). */
function output(
  value: number,
  offsetDeg: number,
  rangeDeg: number,
  rangeKnown: boolean,
  invert: boolean,
): number {
  const offset = rangeKnown && offsetDeg !== 0 ? offsetDeg / rangeDeg : 0;
  const v = clamp01(value + offset);
  return invert ? 1 - v : v;
}

/**
 * The physical pan and tilt (degrees from centre) for the normalized Pan / Tilt attribute
 * values of a look (`null` = the fixture has none: centre). Writes into `out`.
 */
export function resolveAim(
  out: Aim,
  config: AimConfig,
  ranges: AimRanges,
  pan: number | null,
  tilt: number | null,
): Aim {
  const swap = config.swapPanTilt && pan !== null && tilt !== null;
  // The channel each attribute drives decides which range scales its offset.
  const panAttribute = output(
    pan ?? 0.5,
    config.panOffsetDeg,
    swap ? ranges.tiltRangeDeg : ranges.panRangeDeg,
    swap ? ranges.tiltKnown : ranges.panKnown,
    config.invertPan,
  );
  const tiltAttribute = output(
    tilt ?? 0.5,
    config.tiltOffsetDeg,
    swap ? ranges.panRangeDeg : ranges.tiltRangeDeg,
    swap ? ranges.panKnown : ranges.tiltKnown,
    config.invertTilt,
  );
  const panChannel = swap ? tiltAttribute : panAttribute;
  const tiltChannel = swap ? panAttribute : tiltAttribute;
  out.panDeg = (panChannel - 0.5) * ranges.panRangeDeg;
  out.tiltDeg = (tiltChannel - 0.5) * ranges.tiltRangeDeg;
  return out;
}

const RAD = Math.PI / 180;

/**
 * The beam direction in venue axes for a physical pan/tilt, rotated by the fixture rotation
 * matrix (`fixtureRotation`). Unit length. Writes into `out`.
 */
export function beamDirection(
  out: { [index: number]: number },
  rotation: Mat3,
  panDeg: number,
  tiltDeg: number,
): void {
  const t = tiltDeg * RAD;
  const p = panDeg * RAD;
  const lean = Math.sin(t);
  mulMat3Vec(rotation, lean * Math.sin(p), -lean * Math.cos(p), -Math.cos(t), out);
}
